"""Regression and unit tests for backend music catalog fixes:
1. Playlist Entry.catalog_source_id mapping (including 20-vs-47 multi-page playlists) & no OMV promotion.
2. Album incomplete tracklist root causes (offset pagination, continuations, multi-disc, simpleText,
   missing videoId, OLAK5uy_ prefix, batch /next ATV resolution, and partial-album cache protection).
3. Home Trending alignment to regional fetch_innertube_charts without synthetic items or Explore regressions.
4. Preservation of 583c12d partial artist cache protection.
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from src.server.music_catalog_engine import (
    Ctx,
    MusicCatalogEngine,
    MusicCatalogRegistry,
    PageSpec,
)
from src.server.music_catalog_models import (
    Album,
    AlbumRef,
    Artist,
    ArtistDetail,
    ArtistRef,
    ChartMeta,
    Credit,
    Issue,
    Page,
    Result,
    Shelf,
    Song,
    SongRef,
)
from src.server.music_library import MusicLibrary
from src.server.music_sources import youtube_music_catalog, ytmusic_innertube
from src.server.music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider


def _artist_run(name: str, artist_id: str = "UC_synth_artist_01") -> dict[str, Any]:
    return {
        "text": name,
        "navigationEndpoint": {
            "browseEndpoint": {
                "browseId": artist_id,
                "browseEndpointContextSupportedConfigs": {
                    "browseEndpointContextMusicConfig": {
                        "pageType": "MUSIC_PAGE_TYPE_ARTIST"
                    }
                },
            }
        },
    }


def _make_album_track_renderer(
    title: str,
    vid: str | None,
    vtype: str | None,
    artist: str = "Synth Artist",
    duration: str = "3:45",
    watch_pl: str | None = "OLAK5uy_album_queue",
    *,
    use_simple_text: bool = False,
) -> dict[str, Any]:
    col0_text: dict[str, Any] = (
        {"simpleText": title}
        if use_simple_text
        else {"runs": [{"text": title}]}
    )
    rend: dict[str, Any] = {
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer": {"text": col0_text}},
            {
                "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {"runs": [_artist_run(artist)]}
                }
            },
        ],
        "fixedColumns": [
            {
                "musicResponsiveListItemFixedColumnRenderer": {
                    "text": {"runs": [{"text": duration}]}
                }
            }
        ],
    }
    if vid is not None:
        watch_ep: dict[str, Any] = {"videoId": vid}
        if watch_pl:
            watch_ep["playlistId"] = watch_pl
        if vtype:
            watch_ep["watchEndpointMusicSupportedConfigs"] = {
                "watchEndpointMusicConfig": {"musicVideoType": vtype}
            }
        rend["overlay"] = {
            "musicItemThumbnailOverlayRenderer": {
                "content": {
                    "musicPlayButtonRenderer": {
                        "playNavigationEndpoint": {"watchEndpoint": watch_ep}
                    }
                }
            }
        }
        rend["playlistItemData"] = {"videoId": vid}
    return {"musicResponsiveListItemRenderer": rend}


def _make_playlist_track_renderer(
    title: str,
    vid: str,
    vtype: str | None,
    artist: str = "80s Artist",
    duration: str = "4:00",
    set_vid: str | None = None,
) -> dict[str, Any]:
    watch_ep: dict[str, Any] = {"videoId": vid, "playlistId": "RDCLAK5uy_80s"}
    if vtype:
        watch_ep["watchEndpointMusicSupportedConfigs"] = {
            "watchEndpointMusicConfig": {"musicVideoType": vtype}
        }
    return {
        "musicResponsiveListItemRenderer": {
            "flexColumns": [
                {
                    "musicResponsiveListItemFlexColumnRenderer": {
                        "text": {"runs": [{"text": title}]}
                    }
                },
                {
                    "musicResponsiveListItemFlexColumnRenderer": {
                        "text": {"runs": [_artist_run(artist)]}
                    }
                },
            ],
            "fixedColumns": [
                {
                    "musicResponsiveListItemFixedColumnRenderer": {
                        "text": {"runs": [{"text": duration}]}
                    }
                }
            ],
            "overlay": {
                "musicItemThumbnailOverlayRenderer": {
                    "content": {
                        "musicPlayButtonRenderer": {
                            "playNavigationEndpoint": {"watchEndpoint": watch_ep}
                        }
                    }
                }
            },
            "playlistItemData": {
                "videoId": vid,
                **({"playlistSetVideoId": set_vid} if set_vid else {}),
            },
        }
    }


def _make_album_header(title: str, artist: str = "Synth Artist", year: str = "2024") -> dict[str, Any]:
    return {
        "musicResponsiveHeaderRenderer": {
            "title": {"runs": [{"text": title}]},
            "straplineTextOne": {"runs": [_artist_run(artist)]},
            "subtitle": {"runs": [{"text": "Album"}, {"text": " • "}, {"text": year}]},
        }
    }


# ---------------------------------------------------------------------------
# Item 1: Playlist catalog_source_id & 47-track pagination + no OMV promotion
# ---------------------------------------------------------------------------


def test_playlist_catalog_source_id_47_tracks_and_no_omv_promotion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Simulates a 47-track playlist (20+20+7) mixing ATV, OMV->ATV, and unresolved OMV rows."""
    raw_rows_page1: list[dict[str, Any]] = []
    raw_rows_page2: list[dict[str, Any]] = []
    next_panel_items: list[dict[str, Any]] = []

    expected_direct_atv = 0
    expected_substituted = 0
    expected_unresolved_omv = 0
    unresolved_omv_vids: set[str] = set()
    substituted_map: dict[str, str] = {}

    for i in range(1, 48):
        if i <= 30:
            vid = f"AtvTrack{i:03d}"
            row = _make_playlist_track_renderer(
                f"Direct Track {i}", vid, "MUSIC_VIDEO_TYPE_ATV", f"Artist {i}", set_vid=f"eid_{i}"
            )
            expected_direct_atv += 1
        elif i <= 40:
            omv_vid = f"OmvSubId{i:03d}"
            atv_vid = f"AtvSubId{i:03d}"
            row = _make_playlist_track_renderer(
                f"Substituted Track {i}", omv_vid, "MUSIC_VIDEO_TYPE_OMV", f"Artist {i}", set_vid=f"eid_{i}"
            )
            expected_substituted += 1
            substituted_map[omv_vid] = atv_vid
            next_panel_items.append(
                {
                    "playlistPanelVideoWrapperRenderer": {
                        "primaryRenderer": {
                            "playlistPanelVideoRenderer": {
                                "videoId": omv_vid,
                                "title": {"runs": [{"text": f"Substituted Track {i}"}]},
                                "longBylineText": {"runs": [_artist_run(f"Artist {i}", f"UC_artist_{i:03d}")]},
                                "lengthText": {"runs": [{"text": "4:05"}]},
                                "navigationEndpoint": {
                                    "watchEndpoint": {
                                        "videoId": omv_vid,
                                        "watchEndpointMusicSupportedConfigs": {
                                            "watchEndpointMusicConfig": {
                                                "musicVideoType": "MUSIC_VIDEO_TYPE_OMV"
                                            }
                                        },
                                    }
                                },
                            }
                        },
                        "counterpart": [
                            {
                                "counterpartRenderer": {
                                    "playlistPanelVideoRenderer": {
                                        "videoId": atv_vid,
                                        "title": {"runs": [{"text": f"Substituted Track {i}"}]},
                                        "longBylineText": {"runs": [_artist_run(f"Artist {i}", f"UC_artist_{i:03d}")]},
                                        "lengthText": {"runs": [{"text": "4:00"}]},
                                        "navigationEndpoint": {
                                            "watchEndpoint": {
                                                "videoId": atv_vid,
                                                "watchEndpointMusicSupportedConfigs": {
                                                    "watchEndpointMusicConfig": {
                                                        "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                                    }
                                                },
                                            }
                                        },
                                    }
                                }
                            }
                        ],
                    }
                }
            )
        else:
            omv_vid = f"OmvOnlyV{i:03d}"
            row = _make_playlist_track_renderer(
                f"Video Only Track {i}", omv_vid, "MUSIC_VIDEO_TYPE_OMV", f"Artist {i}", set_vid=f"eid_{i}"
            )
            expected_unresolved_omv += 1
            unresolved_omv_vids.add(omv_vid)

        if i <= 25:
            raw_rows_page1.append(row)
        else:
            raw_rows_page2.append(row)

    raw_rows_page1.append(
        {
            "continuationItemRenderer": {
                "continuationEndpoint": {"continuationCommand": {"token": "pl_page_2_tok"}}
            }
        }
    )

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        if endpoint == "browse":
            if body.get("continuation") == "pl_page_2_tok":
                return {
                    "onResponseReceivedActions": [
                        {"appendContinuationItemsAction": {"continuationItems": raw_rows_page2}}
                    ]
                }
            return {
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "tabs": [
                            {
                                "tabRenderer": {
                                    "content": {
                                        "sectionListRenderer": {
                                            "contents": [
                                                {
                                                    "musicResponsiveHeaderRenderer": {
                                                        "title": {"runs": [{"text": "80s Synth Pop"}]},
                                                        "subtitle": {"runs": [{"text": "Playlist"}]},
                                                    }
                                                }
                                            ]
                                        }
                                    }
                                }
                            }
                        ],
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {"musicPlaylistShelfRenderer": {"contents": raw_rows_page1}}
                                ]
                            }
                        },
                    }
                }
            }
        if endpoint == "next":
            return {
                "contents": {
                    "singleColumnMusicWatchNextResultsRenderer": {
                        "tabbedRenderer": {
                            "watchNextTabbedResultsRenderer": {
                                "tabs": [
                                    {
                                        "tabRenderer": {
                                            "content": {
                                                "musicQueueRenderer": {
                                                    "content": {
                                                        "playlistPanelRenderer": {
                                                            "contents": next_panel_items
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }
            }
        return {}

    async def fake_search(*_args: Any, **_kwargs: Any) -> list[Any]:
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    reg = MusicCatalogRegistry()
    reg.register(YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True))
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        all_entries = []
        cursor = None
        page_sizes = []
        while True:
            res = await engine.playlist(
                "youtube_music",
                ctx,
                "RDCLAK5uy_n1i-4KsL0HZ9pwtz4ANf8UgZerROiCH5Q",
                PageSpec(limit=20, cursor=cursor),
            )
            page_sizes.append(len(res.data.entries.items))
            all_entries.extend(res.data.entries.items)
            cursor = res.data.entries.next_cursor
            if not cursor:
                break

        assert page_sizes == [20, 20, 7]
        assert len(all_entries) == 47
        assert all(e.catalog_source_id is not None for e in all_entries)

        direct = [e for e in all_entries if e.song.available and e.catalog_source_id == e.song.ref.id]
        substituted = [e for e in all_entries if e.song.available and e.catalog_source_id != e.song.ref.id]
        unavailable = [e for e in all_entries if not e.song.available]

        assert len(direct) == expected_direct_atv == 30
        assert len(substituted) == expected_substituted == 10
        assert len(unavailable) == expected_unresolved_omv == 7

        # Every substituted entry maps raw OMV source ID -> verified ATV song.ref.id
        for e in substituted:
            assert e.catalog_source_id in substituted_map
            assert e.song.ref.id == substituted_map[e.catalog_source_id]
            assert e.song.can_stream is True

        # No unresolved OMV track is ever promoted as playable album audio
        for e in unavailable:
            assert e.catalog_source_id in unresolved_omv_vids
            assert e.song.ref.id.startswith("unavail_")
            assert e.song.ref.id not in unresolved_omv_vids
            assert e.song.available is False
            assert e.song.can_stream is False
            assert e.song.can_save_offline is False
            assert e.song.unavailable_reason == "album_audio_unavailable_only_music_video"

    asyncio.run(_run())


def test_fallback_playlist_preview_populates_catalog_source_id(tmp_path: Path) -> None:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    prov = YoutubeMusicCatalogProvider(
        lambda: lib,
        enable_live_remote=False,
        playlist_preview_fn=lambda _pid: {
            "title": "Fallback PL",
            "complete": True,
            "items": [
                {
                    "video_id": "AtvFb000001",
                    "video_title": "Song 1",
                    "channel_name": "Artist 1",
                    "video_type": "MUSIC_VIDEO_TYPE_ATV",
                }
            ],
        },
    )
    res = asyncio.run(prov.playlist(Ctx(), "PLfallback123", PageSpec(limit=20)))
    assert len(res.data.entries.items) == 1
    assert res.data.entries.items[0].catalog_source_id == "AtvFb000001"


# ---------------------------------------------------------------------------
# Item 2: Album incomplete tracklist root causes
# ---------------------------------------------------------------------------


def test_album_offset_pagination_no_silent_truncation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Albums with > limit tracks must return next_cursor='offset:N' instead of silently truncating."""
    track_renderers = [
        _make_album_track_renderer(f"Track {i}", f"AtvAlbTr{i:03d}", "MUSIC_VIDEO_TYPE_ATV")
        for i in range(1, 29)
    ]

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        assert endpoint == "browse"
        assert body["browseId"] == "MPREb_deluxe28"
        return {
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [
                        {"tabRenderer": {"content": {"sectionListRenderer": {"contents": [_make_album_header("Deluxe 28")]}}}}
                    ],
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [{"musicShelfRenderer": {"contents": track_renderers}}]
                        }
                    },
                }
            }
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    reg = MusicCatalogRegistry()
    reg.register(YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True))
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        p1 = await engine.album("youtube_music", ctx, "MPREb_deluxe28", PageSpec(limit=20))
        assert p1.data.album.track_count == 28
        assert len(p1.data.tracks.items) == 20
        assert p1.data.tracks.next_cursor == "offset:20"
        assert [r.track_number for r in p1.data.tracks.items] == list(range(1, 21))

        p2 = await engine.album(
            "youtube_music", ctx, "MPREb_deluxe28", PageSpec(limit=20, cursor=p1.data.tracks.next_cursor)
        )
        assert p2.data.album.track_count == 28
        assert len(p2.data.tracks.items) == 8
        assert p2.data.tracks.next_cursor is None
        assert [r.track_number for r in p2.data.tracks.items] == list(range(21, 29))

    asyncio.run(_run())


def test_playlist_unreadable_row_does_not_look_complete(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_post(_endpoint: str, _body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        return {"header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Playlist"}]}}}}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "_extract_playlist_browse_items_and_token", lambda *_args, **_kwargs: ([{}], None))
    session = asyncio.run(ytmusic_innertube.open_innertube_playlist_session(
        Ctx(locale="en-US", market="US"), "PLmissing", lambda *_args: None,
    ))
    assert session is not None
    assert session.browse_incomplete
    assert session.diagnostics.browse_missing_vid == 1


def test_album_audio_shelf_recovery_and_reopen(monkeypatch):
    from src.server.music_sources import collection_sessions as cs
    from src.server.music_catalog_models import VerificationRequest

    async def run():
        sessions = cs.CollectionSessions(lambda *_: None, None)
        args = Ctx(), "album", "MPREb_example"
        calls = []

        async def request(endpoint, body, ctx, **kwargs):
            assert endpoint == "browse"
            calls.append(body["browseId"])
            return body

        def parse(data, collection, *args):
            audio = isinstance(collection, cs.Playlist)
            if audio and len(calls) == 2:
                return [], None, {}
            rows = [cs.SourceRow(
                entry_id=f"entry{i}", position=i, source_occurrence_id=f"slot{i}",
                source_type=cs.ATV if audio else cs.OMV,
                source_id=("AudioTrack" if audio else "VideoTrack") + str(i),
                watch_list="OLAK5uy_album_queue" if audio or i == 1 else None,
                title=f"Song {i}", credits=[Credit(name="Singer")], duration_ms=240000,
                album=AlbumRef(provider="youtube_music", id="MPREb_example"),
                explicit=None, disc=None if audio else 1, track=None if audio else i,
                art=None, art_owner=None) for i in (1, 2)]
            return rows, None, {}

        monkeypatch.setattr(sessions, "request", request)
        monkeypatch.setattr(cs, "parse_page", parse)
        monkeypatch.setattr(cs, "parse_header", lambda *_: Album(
            ref=AlbumRef(provider="youtube_music", id=args[2]), title="Studio"))
        page = (await sessions.page(*args, PageSpec(limit=50))).data
        req = VerificationRequest(session_id=page.manifest.session_id, revision=page.manifest.revision,
                                  entry_ids=["entry2"])
        failure = (await sessions.verify(*args, req)).updates[0]
        assert failure.resolution.status == "retryable_error"
        assert not failure.song.available
        assert not sessions.editions
        result = (await sessions.verify(*args, req)).updates[0]
        assert result.resolution.seq > failure.resolution.seq
        assert result.resolution.audio.id == "AudioTrack2"
        reopened = (await sessions.page(*args, PageSpec(limit=50))).data
        assert [r.song.ref.id for r in reopened.tracks.items] == ["AudioTrack1", "AudioTrack2"]
        assert reopened.tracks.items[1].resolution.audio.binding_id != result.resolution.audio.binding_id
        assert calls == [args[2], "VLOLAK5uy_album_queue", "VLOLAK5uy_album_queue", args[2]]
        row = next(iter(sessions.sessions.values())).row("entry2")
        for wrong in ({"duration_ms": 830000}, {"title": "Song 2 (Live)"}, {"source_occurrence_id": "slot1"}):
            assert sessions.cached_edition_track(args[0], row.model_copy(update=wrong)) is None

    asyncio.run(run())


@pytest.mark.parametrize("size", [0, 1, 8, 9, 47, 50, 51, 54, 499, 500, 501, 1500, 2000, 2001])
def test_manifest_paging_independent_of_audio(monkeypatch, size):
    from src.server.music_sources.collection_sessions import CollectionSessions
    from src.server.music_catalog_engine import CatalogCursorExpiredError, PageSpec
    from src.server.music_catalog_models import VerificationRequest

    async def run():
        entered, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def fake_post(endpoint, body, _ctx):
            if endpoint == "next":
                entered.set()
                await release.wait()
                return {}
            start = int(body.get("continuation", 0))
            calls.append(start)
            end = min(start + 75, size)
            rows = [_make_playlist_track_renderer(
                f"Song {i}", f"Track{i:06d}", "MUSIC_VIDEO_TYPE_OMV" if i == 0 else "MUSIC_VIDEO_TYPE_ATV",
                set_vid=f"occ{i}") for i in range(start, end)]
            if end < size:
                rows.append({"continuationItemRenderer": {"continuationEndpoint": {
                    "continuationCommand": {"token": str(end)}}}})
            if start:
                return {"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": rows}}]}
            return {"contents": {"twoColumnBrowseResultsRenderer": {
                "tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
                    {"musicResponsiveHeaderRenderer": {"title": {"runs": [{"text": "Playlist"}]}}},
                ]}}}}],
                "secondaryContents": {"sectionListRenderer": {"contents": [
                    {"musicPlaylistShelfRenderer": {"contents": rows}}]}},
            }}}

        monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
        sessions = CollectionSessions(lambda *_: None, None)
        args = Ctx(), "playlist", "PLtest"
        result = await sessions.page(*args, PageSpec(limit=50))
        rows = list(result.data.entries.items)
        manifest = result.data.manifest
        assert [r.position for r in rows] == list(range(1, min(size, 50) + 1))
        if size < 2:
            assert manifest.origin_exhausted and manifest.total_exact == size
            assert result.data.entries.next_cursor is None
            assert calls == [0]
            if size:
                assert rows[0].resolution.status == "pending"
            for session in sessions.sessions.values():
                session.spool.close()
            return
        req = VerificationRequest(session_id=manifest.session_id, revision=manifest.revision,
                                  entry_ids=[rows[0].entry_id])
        task = asyncio.create_task(sessions.verify(*args, req))
        await asyncio.wait_for(entered.wait(), 2)
        try:
            clicked = VerificationRequest(session_id=manifest.session_id, revision=manifest.revision,
                                          entry_ids=[rows[1].entry_id])
            urgent = await asyncio.wait_for(sessions.verify(*args, clicked), 1)
            assert urgent.updates[0].song.available and not task.done()
            while result.data.entries.next_cursor:
                spec = PageSpec(limit=50, cursor=result.data.entries.next_cursor)
                result, replay = await asyncio.gather(sessions.page(*args, spec), sessions.page(*args, spec))
                assert result == replay
                rows.extend(result.data.entries.items)
            assert not task.done()
            assert result.data.manifest.origin_exhausted
            assert result.data.manifest.total_exact == size
            assert [r.position for r in rows] == list(range(1, size + 1))
            assert len({r.entry_id for r in rows}) == size
            assert [r.source_occurrence_id for r in rows] == [f"occ{i}" for i in range(size)]
            assert calls == list(range(0, size, 75))
        finally:
            release.set()
        assert (await task).updates[0].resolution.status == "retryable_error"
        req.entry_ids = [rows[1].entry_id]
        verified = (await sessions.verify(*args, req)).updates[0]
        assert verified.resolution.audio.id == "Track000001"
        assert verified.song.can_stream
        with pytest.raises(CatalogCursorExpiredError):
            await sessions.verify(Ctx(scope="different"), "playlist", "PLtest", req)
        for s in sessions.sessions.values():
            s.spool.close()

    asyncio.run(asyncio.wait_for(run(), 8))


def test_playlist_repeated_continuation_is_reported_incomplete(monkeypatch: pytest.MonkeyPatch) -> None:
    token = {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "repeat"}}}}
    calls = 0

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        nonlocal calls
        if endpoint != "browse":
            return {}
        calls += 1
        if body.get("continuation"):
            return {"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [token]}}]}
        row = _make_playlist_track_renderer("Track", "AtvCont0001", "MUSIC_VIDEO_TYPE_ATV", "Artist", set_vid="entry")
        return {"contents": {"twoColumnBrowseResultsRenderer": {
            "tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
                {"musicResponsiveHeaderRenderer": {"title": {"runs": [{"text": "Playlist"}]}}},
            ]}}}}],
            "secondaryContents": {"sectionListRenderer": {"contents": [{"musicPlaylistShelfRenderer": {"contents": [row, token]}}]}},
        }}}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    session = asyncio.run(ytmusic_innertube.open_innertube_playlist_session(
        Ctx(locale="en-US", market="US"), "PLrepeat", lambda *_args: None,
    ))
    assert calls == 2
    assert session is not None and session.origin_has_more and session.browse_incomplete


def test_album_repeated_continuation_is_reported_incomplete(monkeypatch: pytest.MonkeyPatch) -> None:
    token = {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "repeat"}}}}
    calls = 0

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        if body.get("continuation"):
            return {"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [token]}}]}
        return {"contents": {"twoColumnBrowseResultsRenderer": {
            "tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [_make_album_header("Album")]}}}}],
            "secondaryContents": {"sectionListRenderer": {"contents": [{"musicShelfRenderer": {"contents": [
                _make_album_track_renderer("Track", "AtvCont0001", "MUSIC_VIDEO_TYPE_ATV"), token,
            ]}}]}},
        }}}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    issues: list[Issue] = []
    detail = asyncio.run(ytmusic_innertube.fetch_innertube_album(
        Ctx(locale="en-US", market="US"), "MPREb_repeat", 50, lambda *_args: None, issues_out=issues,
    ))
    assert calls == 2
    assert detail is not None and detail.album.track_count is None
    assert any(issue.retryable for issue in issues)


def test_album_follows_continuation_tokens_across_pages(monkeypatch: pytest.MonkeyPatch) -> None:
    """fetch_innertube_album must follow continuationItemRenderer and musicShelfContinuation tokens."""
    p1_items = [
        _make_album_track_renderer(f"Track {i}", f"AtvCont{i:04d}", "MUSIC_VIDEO_TYPE_ATV")
        for i in range(1, 11)
    ] + [{"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "alb_tok_2"}}}}]
    p2_items = [
        _make_album_track_renderer(f"Track {i}", f"AtvCont{i:04d}", "MUSIC_VIDEO_TYPE_ATV")
        for i in range(11, 19)
    ] + [{"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "alb_tok_3"}}}}]
    p3_items = [
        _make_album_track_renderer(f"Track {i}", f"AtvCont{i:04d}", "MUSIC_VIDEO_TYPE_ATV")
        for i in range(19, 24)
    ]

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        assert endpoint == "browse"
        tok = body.get("continuation")
        if tok == "alb_tok_2":
            return {
                "onResponseReceivedActions": [
                    {"appendContinuationItemsAction": {"continuationItems": p2_items}}
                ]
            }
        if tok == "alb_tok_3":
            return {
                "continuationContents": {
                    "musicShelfContinuation": {"contents": p3_items}
                }
            }
        return {
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [
                        {"tabRenderer": {"content": {"sectionListRenderer": {"contents": [_make_album_header("Box Set")]}}}}
                    ],
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [{"musicShelfRenderer": {"contents": p1_items}}]
                        }
                    },
                }
            }
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    issues: list[Issue] = []
    detail = asyncio.run(
        ytmusic_innertube.fetch_innertube_album(
            Ctx(locale="en-US", market="US"),
            "MPREb_boxset",
            50,
            lambda *_args: None,
            issues_out=issues,
        )
    )
    assert detail is not None
    assert issues == []
    assert detail.album.track_count == 23
    assert len(detail.tracks.items) == 23
    assert detail.tracks.next_cursor is None
    assert [r.track_number for r in detail.tracks.items] == list(range(1, 24))


def test_album_multi_disc_simple_text_missing_vid_and_batch_next_omv_rules(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verifies multi-disc numbering, simpleText titles, missing videoId preservation,
    batch /next ATV resolution, and strict non-promotion of unresolved OMV tracks."""
    disc1_items = [
        _make_album_track_renderer(
            "Opening Theme", "AtvDisc1T01", "MUSIC_VIDEO_TYPE_ATV", use_simple_text=True
        ),
        _make_album_track_renderer("Region Locked Track", None, None),
    ]
    disc2_items = [
        _make_album_track_renderer("Untyped Track", "AtvDisc2T01", None),
        _make_album_track_renderer("Music Video Track", "OmvDisc2T02", "MUSIC_VIDEO_TYPE_OMV"),
        _make_album_track_renderer("Video Only Bonus", "OmvOnlyD203", "MUSIC_VIDEO_TYPE_OMV"),
    ]

    next_calls = 0

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        nonlocal next_calls
        if endpoint == "browse":
            return {
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "tabs": [
                            {
                                "tabRenderer": {
                                    "content": {
                                        "sectionListRenderer": {
                                            "contents": [_make_album_header("Double Album")]
                                        }
                                    }
                                }
                            }
                        ],
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {
                                        "musicShelfRenderer": {
                                            "title": {"runs": [{"text": "Disc 1"}]},
                                            "contents": disc1_items,
                                        }
                                    },
                                    {
                                        "musicShelfRenderer": {
                                            "title": {"runs": [{"text": "Disc 2"}]},
                                            "contents": disc2_items,
                                        }
                                    },
                                ]
                            }
                        },
                    }
                }
            }
        if endpoint == "next":
            next_calls += 1
            if body.get("enablePersistentPlaylistPanel"):
                # Batch /next returns ATV confirmation for AtvDisc2T01 and ATV counterpart for OmvDisc2T02
                return {
                    "contents": {
                        "singleColumnMusicWatchNextResultsRenderer": {
                            "tabbedRenderer": {
                                "watchNextTabbedResultsRenderer": {
                                    "tabs": [
                                        {
                                            "tabRenderer": {
                                                "content": {
                                                    "musicQueueRenderer": {
                                                        "content": {
                                                            "playlistPanelRenderer": {
                                                                "contents": [
                                                                    {
                                                                        "playlistPanelVideoRenderer": {
                                                                            "videoId": "AtvDisc2T01",
                                                                            "title": {"runs": [{"text": "Untyped Track"}]},
                                                                            "longBylineText": {"runs": [_artist_run("Synth Artist")]},
                                                                            "lengthText": {"runs": [{"text": "3:45"}]},
                                                                            "navigationEndpoint": {
                                                                                "watchEndpoint": {
                                                                                    "videoId": "AtvDisc2T01",
                                                                                    "watchEndpointMusicSupportedConfigs": {
                                                                                        "watchEndpointMusicConfig": {
                                                                                            "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                                                                        }
                                                                                    },
                                                                                }
                                                                            },
                                                                        }
                                                                    },
                                                                    {
                                                                        "playlistPanelVideoWrapperRenderer": {
                                                                            "primaryRenderer": {
                                                                                "playlistPanelVideoRenderer": {
                                                                                    "videoId": "OmvDisc2T02",
                                                                                    "title": {"runs": [{"text": "Music Video Track"}]},
                                                                                    "longBylineText": {"runs": [_artist_run("Synth Artist")]},
                                                                                    "lengthText": {"runs": [{"text": "4:20"}]},
                                                                                    "navigationEndpoint": {
                                                                                        "watchEndpoint": {
                                                                                            "videoId": "OmvDisc2T02",
                                                                                            "watchEndpointMusicSupportedConfigs": {
                                                                                                "watchEndpointMusicConfig": {
                                                                                                    "musicVideoType": "MUSIC_VIDEO_TYPE_OMV"
                                                                                                }
                                                                                            },
                                                                                        }
                                                                                    },
                                                                                }
                                                                            },
                                                                            "counterpart": [
                                                                                {
                                                                                    "counterpartRenderer": {
                                                                                        "playlistPanelVideoRenderer": {
                                                                                            "videoId": "AtvDisc2T02",
                                                                                            "title": {"runs": [{"text": "Music Video Track"}]},
                                                                                            "longBylineText": {
                                                                                                "runs": [
                                                                                                    _artist_run("Synth Artist"),
                                                                                                    {"text": " • "},
                                                                                                    {
                                                                                                        "text": "Double Album",
                                                                                                        "navigationEndpoint": {
                                                                                                            "browseEndpoint": {
                                                                                                                "browseId": "MPREb_double",
                                                                                                                "browseEndpointContextSupportedConfigs": {
                                                                                                                    "browseEndpointContextMusicConfig": {
                                                                                                                        "pageType": "MUSIC_PAGE_TYPE_ALBUM"
                                                                                                                    }
                                                                                                                },
                                                                                                            }
                                                                                                        },
                                                                                                    },
                                                                                                ]
                                                                                            },
                                                                                            "lengthText": {"runs": [{"text": "3:50"}]},
                                                                                            "navigationEndpoint": {
                                                                                                "watchEndpoint": {
                                                                                                    "videoId": "AtvDisc2T02",
                                                                                                    "watchEndpointMusicSupportedConfigs": {
                                                                                                        "watchEndpointMusicConfig": {
                                                                                                            "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                                                                                        }
                                                                                                    },
                                                                                                }
                                                                                            },
                                                                                        }
                                                                                    }
                                                                                }
                                                                            ],
                                                                        }
                                                                    },
                                                                ]
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            return {}
        return {}

    async def fake_search(*_args: Any, **_kwargs: Any) -> list[Any]:
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    detail = asyncio.run(
        ytmusic_innertube.fetch_innertube_album(
            Ctx(locale="en-US", market="US"),
            "MPREb_double",
            50,
            lambda *_args: None,
        )
    )
    assert detail is not None
    assert detail.total_discs == 2
    assert detail.album.track_count == 5
    assert [(r.disc_number, r.track_number, r.song.title) for r in detail.tracks.items] == [
        (1, 1, "Opening Theme"),
        (1, 2, "Region Locked Track"),
        (2, 1, "Untyped Track"),
        (2, 2, "Music Video Track"),
        (2, 3, "Video Only Bonus"),
    ]
    # Track 1 (simpleText ATV) playable
    assert detail.tracks.items[0].song.available is True
    assert detail.tracks.items[0].song.ref.id == "AtvDisc1T01"
    # Track 2 (missing videoId) preserved as unavailable
    assert detail.tracks.items[1].song.available is False
    assert detail.tracks.items[1].song.can_stream is False
    # Disc 2 Track 1 (untyped -> confirmed ATV via batch /next) playable
    assert detail.tracks.items[2].song.available is True
    assert detail.tracks.items[2].song.ref.id == "AtvDisc2T01"
    # Disc 2 Track 2 (OMV -> resolved ATV counterpart via batch /next) playable
    assert detail.tracks.items[3].song.available is True
    assert detail.tracks.items[3].song.ref.id == "AtvDisc2T02"
    # Disc 2 Track 3 (OMV without ATV counterpart) NEVER promoted as album audio
    assert detail.tracks.items[4].song.available is False
    assert detail.tracks.items[4].song.can_stream is False
    assert detail.tracks.items[4].song.ref.id.startswith("unavail_")
    assert detail.tracks.items[4].song.ref.id != "OmvOnlyD203"


def test_album_olak_browse_id_uses_vl_prefix_and_playlist_shelf(monkeypatch: pytest.MonkeyPatch) -> None:
    seen_browse_ids: list[str] = []

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        assert endpoint == "browse"
        seen_browse_ids.append(body["browseId"])
        return {
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [
                        {"tabRenderer": {"content": {"sectionListRenderer": {"contents": [_make_album_header("OLAK Album")]}}}}
                    ],
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "musicPlaylistShelfRenderer": {
                                        "contents": [
                                            _make_album_track_renderer("OLAK Track 1", "AtvOlak0001", "MUSIC_VIDEO_TYPE_ATV")
                                        ]
                                    }
                                }
                            ]
                        }
                    },
                }
            }
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    detail = asyncio.run(
        ytmusic_innertube.fetch_innertube_album(
            Ctx(), "OLAK5uy_testalbum123", 50, lambda *_args: None
        )
    )
    assert detail is not None
    assert seen_browse_ids == ["VLOLAK5uy_testalbum123"]
    assert detail.album.ref.id == "OLAK5uy_testalbum123"
    assert detail.album.track_count == 1
    assert len(detail.tracks.items) == 1


def test_album_partial_continuation_failure_does_not_poison_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If an album continuation page fails transiently, track_count is None, partial=True,
    and MusicCatalogEngine must not cache the incomplete album snapshot."""
    cont_attempts = 0

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        nonlocal cont_attempts
        assert endpoint == "browse"
        if body.get("continuation") == "tok_page2":
            cont_attempts += 1
            if cont_attempts == 1:
                raise RuntimeError("transient continuation timeout")
            return {
                "onResponseReceivedActions": [
                    {
                        "appendContinuationItemsAction": {
                            "continuationItems": [
                                _make_album_track_renderer("Track 2", "AtvRecov002", "MUSIC_VIDEO_TYPE_ATV")
                            ]
                        }
                    }
                ]
            }
        return {
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [
                        {"tabRenderer": {"content": {"sectionListRenderer": {"contents": [_make_album_header("Recoverable Album")]}}}}
                    ],
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "musicShelfRenderer": {
                                        "contents": [
                                            _make_album_track_renderer("Track 1", "AtvRecov001", "MUSIC_VIDEO_TYPE_ATV"),
                                            {
                                                "continuationItemRenderer": {
                                                    "continuationEndpoint": {
                                                        "continuationCommand": {"token": "tok_page2"}
                                                    }
                                                }
                                            },
                                        ]
                                    }
                                }
                            ]
                        }
                    },
                }
            }
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    reg = MusicCatalogRegistry()
    reg.register(YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True))
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        first = await engine.album("youtube_music", ctx, "MPREb_recover", PageSpec(limit=50))
        assert first.partial is True
        assert first.data.album.track_count is None
        assert len(first.data.tracks.items) == 1
        assert any(i.section == "album" and i.retryable for i in first.issues)

        # Second call must NOT receive the incomplete cached result; it fetches page 2 cleanly
        second = await engine.album("youtube_music", ctx, "MPREb_recover", PageSpec(limit=50))
        assert second.partial is False
        assert second.data.album.track_count == 2
        assert len(second.data.tracks.items) == 2
        assert cont_attempts == 2

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Item 3: Home Trending aligned to real regional ranking (fetch_innertube_charts)
# ---------------------------------------------------------------------------


def _make_chart_song(rank: int, vid: str, title: str, *, available: bool = True) -> Song:
    return Song(
        ref=SongRef(provider="youtube_music", id=vid if available else f"unavail_c{rank:02d}"),
        title=title,
        artists=[Credit(name=f"Chart Artist {rank}", artist=ArtistRef(provider="youtube_music", id=f"art_{rank}"))],
        chart_rank=rank,
        available=available,
        unavailable_reason=None if available else "album_audio_unavailable_only_music_video",
        can_stream=available,
        can_save_offline=available,
        can_export=False,
    )


def test_home_aligns_trending_shelf_to_regional_charts_preserving_order_and_ranks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen_markets: list[str] = []

    generic_shelves = [
        Shelf(
            id="ytm_escolhas_rapidas_11111111",
            title="Escolhas rápidas",
            items=[_make_chart_song(1, "AtvQuick001", "Quick Pick").model_copy(update={"chart_rank": None})],
        ),
        Shelf(
            id="ytm_em_alta_22222222",
            title="Em alta",
            items=[_make_chart_song(1, "AtvGeneric1", "Unranked Generic").model_copy(update={"chart_rank": None})],
        ),
        Shelf(
            id="ytm_novos_lancamentos_33333333",
            title="Novos lançamentos",
            items=[
                Album(
                    ref=AlbumRef(provider="youtube_music", id="MPREb_new1"),
                    title="New Album",
                    release_type="album",
                )
            ],
        ),
    ]
    br_chart_songs = [
        _make_chart_song(1, "AtvBrTop001", "Hit Brasil #1", available=True),
        _make_chart_song(2, "OmvBrTop002", "Clipe Brasil #2", available=False),
        _make_chart_song(3, "AtvBrTop003", "Hit Brasil #3", available=True),
    ]
    br_meta = ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id="VLPL4fGSI1pDJn6jXS_Tv_N9B8Z0HTRVJE0m",
        chart_title="Top 100 Brasil",
        market="BR",
        market_label="Brasil",
        cadence="weekly",
    )

    async def fake_home(_ctx: Ctx, *_args: Any, **_kwargs: Any) -> list[Shelf]:
        return list(generic_shelves)

    async def fake_charts(ctx: Ctx, _limit: int, *_args: Any, **_kwargs: Any) -> tuple[list[Song], ChartMeta]:
        seen_markets.append(ctx.market)
        return br_chart_songs, br_meta

    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_home", fake_home)
    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_charts", fake_charts)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True)
    ctx = Ctx(locale="pt-BR", market="BR")

    res = asyncio.run(prov.home(ctx, PageSpec()))
    assert seen_markets == ["BR"]
    assert res.partial is False
    assert [s.id for s in res.data.items] == [
        "ytm_escolhas_rapidas_11111111",
        "charts",
        "ytm_novos_lancamentos_33333333",
    ]
    charts_shelf = res.data.items[1]
    assert charts_shelf.title == "Em alta"
    assert charts_shelf.eyebrow == "Brasil"
    assert charts_shelf.has_more is True
    assert [(s.chart_rank, s.title, s.available, s.can_stream) for s in charts_shelf.items] == [
        (1, "Hit Brasil #1", True, True),
        (2, "Clipe Brasil #2", False, False),
        (3, "Hit Brasil #3", True, True),
    ]


def test_home_charts_failure_never_invents_items_and_does_not_poison_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    charts_calls = 0

    async def fake_home(_ctx: Ctx, *_args: Any, **_kwargs: Any) -> list[Shelf]:
        return [
            Shelf(
                id="ytm_em_alta_22222222",
                title="Em alta",
                items=[_make_chart_song(1, "AtvGeneric1", "Unranked Generic").model_copy(update={"chart_rank": None})],
            ),
            Shelf(
                id="ytm_novos_lancamentos_33333333",
                title="Novos lançamentos",
                items=[
                    Album(
                        ref=AlbumRef(provider="youtube_music", id="MPREb_new1"),
                        title="New Album",
                        release_type="album",
                    )
                ],
            ),
        ]

    async def fake_charts(ctx: Ctx, _limit: int, *_args: Any, **_kwargs: Any):
        nonlocal charts_calls
        charts_calls += 1
        if charts_calls == 1:
            return [], None
        return (
            [_make_chart_song(1, "AtvUsTop001", "US #1", available=True)],
            ChartMeta(
                source_id="youtube_music_charts",
                source_label="YouTube Charts",
                chart_id="VLPLus",
                chart_title="Top 100 United States",
                market=ctx.market,
                market_label="United States",
                cadence="weekly",
            ),
        )

    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_home", fake_home)
    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_charts", fake_charts)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    reg = MusicCatalogRegistry()
    reg.register(YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True))
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="en-US", market="US")

    async def _run() -> None:
        first = await engine.home("youtube_music", ctx, PageSpec())
        assert first.partial is True
        assert any(i.section == "charts" and i.retryable for i in first.issues)
        # Generic unranked Trending shelf stripped; zero synthetic chart items invented
        assert [s.id for s in first.data.items] == ["ytm_novos_lancamentos_33333333"]

        # Next call recovers because charts failure was not cached as fresh
        second = await engine.home("youtube_music", ctx, PageSpec())
        assert second.partial is False
        assert charts_calls == 2
        charts_shelf = next(s for s in second.data.items if s.id == "charts")
        assert charts_shelf.title == "Trending"
        assert charts_shelf.eyebrow == "United States"
        assert [s.chart_rank for s in charts_shelf.items] == [1]

    asyncio.run(_run())


def test_explore_and_collection_charts_remain_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    br_meta = ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id="VLPLbr",
        chart_title="Top 100 Brasil",
        market="BR",
        market_label="Brasil",
        cadence="weekly",
    )

    async def fake_explore(_ctx: Ctx, *_args: Any, **_kwargs: Any) -> list[Shelf]:
        return [
            Shelf(
                id="ytm_novos_lancamentos_33333333",
                title="Novos lançamentos",
                items=[
                    Album(
                        ref=AlbumRef(provider="youtube_music", id="MPREb_exp1"),
                        title="Explore Release",
                        release_type="album",
                    )
                ],
            )
        ]

    async def fake_charts(_ctx: Ctx, _limit: int, *_args: Any, **_kwargs: Any):
        return [_make_chart_song(1, "AtvBrCol001", "Collection #1")], br_meta

    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_explore", fake_explore)
    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_charts", fake_charts)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        exp = await prov.explore(ctx, PageSpec())
        assert exp.partial is False
        assert any(s.id == "canonical_moods" for s in exp.data.items)
        assert any(s.id == "ytm_novos_lancamentos_33333333" for s in exp.data.items)

        col = await prov.collection(ctx, "charts", PageSpec(limit=20))
        assert col.data.chart_meta == br_meta
        assert len(col.data.items) == 1
        assert col.data.items[0].chart_rank == 1

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Item 4: Preservation of 583c12d partial artist cache protection
# ---------------------------------------------------------------------------


def test_artist_partial_response_does_not_poison_cache_583c12d(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True)
    reg = MusicCatalogRegistry()
    reg.register(prov)
    engine = MusicCatalogEngine(reg)
    calls = 0

    async def fake_artist(_ctx: Ctx, aid: str, _page: PageSpec) -> Result[ArtistDetail]:
        nonlocal calls
        calls += 1
        detail = ArtistDetail(
            artist=Artist(ref=ArtistRef(provider="youtube_music", id=aid), title="Test Artist"),
            albums=Page[Album](
                items=[] if calls == 1 else [Album(ref=AlbumRef(provider="youtube_music", id="MPREb_a1"), title="Full Album", release_type="album")]
            ),
        )
        return Result[ArtistDetail](
            data=detail,
            partial=(calls == 1),
            issues=[Issue(section="artist", code="catalog_provider_unavailable", retryable=True)] if calls == 1 else [],
        )

    monkeypatch.setattr(prov, "artist", fake_artist)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        first = await engine.artist("youtube_music", ctx, "UC_test_artist", PageSpec())
        assert first.partial is True
        assert first.data.albums.items == []

        second = await engine.artist("youtube_music", ctx, "UC_test_artist", PageSpec())
        assert second.partial is False
        assert len(second.data.albums.items) == 1
        assert calls == 2

    asyncio.run(_run())


def test_album_batch_next_rejects_counterpart_with_negative_version_tag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Batch /next counterpart must pass real candidate metadata so negative version tags
    like (Live) or (Radio Edit) are rejected by album_audio_matcher instead of falsely accepted."""
    album_items = [
        _make_album_track_renderer("Neon Dreams", "OmvNegTag01", "MUSIC_VIDEO_TYPE_OMV"),
        _make_album_track_renderer("Starlight", "OmvNegTag02", "MUSIC_VIDEO_TYPE_OMV"),
    ]

    def _wrapper(omv_vid: str, omv_title: str, atv_vid: str, atv_title: str) -> dict[str, Any]:
        return {
            "playlistPanelVideoWrapperRenderer": {
                "primaryRenderer": {
                    "playlistPanelVideoRenderer": {
                        "videoId": omv_vid,
                        "title": {"runs": [{"text": omv_title}]},
                        "longBylineText": {"runs": [_artist_run("Synth Artist")]},
                        "lengthText": {"runs": [{"text": "3:45"}]},
                        "navigationEndpoint": {
                            "watchEndpoint": {
                                "videoId": omv_vid,
                                "watchEndpointMusicSupportedConfigs": {
                                    "watchEndpointMusicConfig": {
                                        "musicVideoType": "MUSIC_VIDEO_TYPE_OMV"
                                    }
                                },
                            }
                        },
                    }
                },
                "counterpart": [
                    {
                        "counterpartRenderer": {
                            "playlistPanelVideoRenderer": {
                                "videoId": atv_vid,
                                "title": {"runs": [{"text": atv_title}]},
                                "longBylineText": {
                                    "runs": [
                                        _artist_run("Synth Artist"),
                                        {"text": " • "},
                                        {
                                            "text": "Studio Album",
                                            "navigationEndpoint": {
                                                "browseEndpoint": {
                                                    "browseId": "MPREb_negtag",
                                                    "browseEndpointContextSupportedConfigs": {
                                                        "browseEndpointContextMusicConfig": {
                                                            "pageType": "MUSIC_PAGE_TYPE_ALBUM"
                                                        }
                                                    },
                                                }
                                            },
                                        },
                                    ]
                                },
                                "lengthText": {"runs": [{"text": "3:45"}]},
                                "navigationEndpoint": {
                                    "watchEndpoint": {
                                        "videoId": atv_vid,
                                        "watchEndpointMusicSupportedConfigs": {
                                            "watchEndpointMusicConfig": {
                                                "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                            }
                                        },
                                    }
                                },
                            }
                        }
                    }
                ],
            }
        }

    async def fake_post(endpoint: str, body: dict[str, Any], _ctx: Ctx, **_kwargs: Any) -> dict[str, Any]:
        if endpoint == "browse":
            return {
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "tabs": [
                            {
                                "tabRenderer": {
                                    "content": {
                                        "sectionListRenderer": {
                                            "contents": [_make_album_header("Studio Album")]
                                        }
                                    }
                                }
                            }
                        ],
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicShelfRenderer": {"contents": album_items}}]
                            }
                        },
                    }
                }
            }
        if endpoint == "next":
            if body.get("enablePersistentPlaylistPanel"):
                return {
                    "contents": {
                        "singleColumnMusicWatchNextResultsRenderer": {
                            "tabbedRenderer": {
                                "watchNextTabbedResultsRenderer": {
                                    "tabs": [
                                        {
                                            "tabRenderer": {
                                                "content": {
                                                    "musicQueueRenderer": {
                                                        "content": {
                                                            "playlistPanelRenderer": {
                                                                "contents": [
                                                                    _wrapper("OmvNegTag01", "Neon Dreams", "AtvLiveTag1", "Neon Dreams (Live)"),
                                                                    _wrapper("OmvNegTag02", "Starlight", "AtvEditTag2", "Starlight (Radio Edit)"),
                                                                ]
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            return {}
        return {}

    async def fake_search(*_args: Any, **_kwargs: Any) -> list[Any]:
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    detail = asyncio.run(
        ytmusic_innertube.fetch_innertube_album(
            Ctx(locale="en-US", market="US"),
            "MPREb_negtag",
            50,
            lambda *_args: None,
        )
    )
    assert detail is not None
    assert len(detail.tracks.items) == 2
    for row, rejected_vid in zip(detail.tracks.items, ("AtvLiveTag1", "AtvEditTag2")):
        assert row.song.available is False
        assert row.song.can_stream is False
        assert row.song.ref.id.startswith("unavail_")
        assert row.song.ref.id != rejected_vid
