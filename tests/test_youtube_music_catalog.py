"""Unit tests for YoutubeMusicCatalogProvider (Phase 2 / C2)."""
from __future__ import annotations

import asyncio
import io
from pathlib import Path

import httpx
from PIL import Image
import pytest

from src.server.music_catalog_engine import Ctx, MusicCatalogEngine, MusicCatalogRegistry, PageSpec
from src.server.music_catalog_models import Mood, MoodRef, Shelf
from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import MusicRecording, MusicReleaseEdition, MusicReleaseTrack, MusicSourceRef
from src.server.music_sources import ytmusic_innertube
from src.server.music_sources.youtube_music_catalog import (
    CANONICAL_MOOD_SLUGS,
    YoutubeMusicCatalogProvider,
    reencode_editorial_art,
    validate_editorial_art_url,
)


def _seed_library(tmp_path: Path) -> MusicLibrary:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    t1 = lib.add_track("local", "a" * 64, title="Chicago", artist="Michael Jackson", album="XSCAPE", duration_ms=245000)
    t2 = lib.add_track(
        "local",
        "b" * 64,
        title="Chicago (Original Version)",
        artist="Michael Jackson",
        album="XSCAPE",
        duration_ms=253000,
    )
    rel = MusicReleaseEdition(
        release_id="local-release:xscape_deluxe",
        album_title="XSCAPE",
        edition_label="Deluxe",
        album_artist="Michael Jackson",
        release_year=2014,
        release_date="2014-05-13",
        total_tracks=17,
        total_discs=1,
        verification_status="verified",
        tracks=[
            MusicReleaseTrack(
                release_id="local-release:xscape_deluxe",
                recording_id="rec_chicago_2014",
                disc_number=1,
                track_number=2,
                recording=MusicRecording(
                    recording_id="rec_chicago_2014",
                    track_id=t1["id"],
                    title="Chicago",
                    track_artists=["Michael Jackson"],
                    duration_ms=245000,
                ),
            ),
            MusicReleaseTrack(
                release_id="local-release:xscape_deluxe",
                recording_id="rec_chicago_orig",
                disc_number=1,
                track_number=10,
                recording=MusicRecording(
                    recording_id="rec_chicago_orig",
                    track_id=t2["id"],
                    title="Chicago",
                    version_tag="Original Version",
                    track_artists=["Michael Jackson"],
                    duration_ms=253000,
                    source_ref=MusicSourceRef(provider="youtube", external_id="dQw4w9WgXcQ", source_url=None),
                ),
            ),
        ],
    )
    lib.upsert_release_edition(rel)
    return lib


def test_home_and_explore_fallback_without_api_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("IMAGEX_YOUTUBE_DATA_API_KEY", raising=False)
    lib = _seed_library(tmp_path)
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=False)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        home = await prov.home(ctx, PageSpec())
        assert home.partial is True
        assert any(i.code == "catalog_provider_unavailable" for i in home.issues)
        shelf_ids = [s.id for s in home.data.items]
        assert "local_releases" in shelf_ids
        assert "local_tracks" in shelf_ids

        explore = await prov.explore(ctx, PageSpec())
        assert explore.partial is True
        moods_shelf = next(s for s in explore.data.items if s.id == "canonical_moods")
        assert {m.ref.id for m in moods_shelf.items} == CANONICAL_MOOD_SLUGS
        assert len(moods_shelf.items) == 12

    asyncio.run(_run())


def test_home_retries_a_transient_connection_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    request = httpx.Request("POST", "https://music.youtube.com")
    shelf = Shelf(
        id="fixture",
        title="Explore",
        items=[Mood(ref=MoodRef(provider="youtube_music", id="focus"), title="Focus")],
    )
    attempts = []

    async def post(endpoint, body, _ctx, **_kwargs):
        attempts.append((endpoint, body["browseId"]))
        if len(attempts) == 1:
            raise httpx.ConnectError("connection unavailable", request=request)
        return {}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", post)
    monkeypatch.setattr(ytmusic_innertube, "_parse_section_shelves", lambda *_args: [shelf] * 3)
    result = asyncio.run(ytmusic_innertube.fetch_innertube_home(Ctx(), lambda *_args: None))
    assert result == [shelf] * 3
    assert attempts == [("browse", "FEmusic_home")] * 2


@pytest.mark.parametrize("status,headers", [(403, {}), (429, {}), (503, {"Retry-After": "5"})])
def test_home_respects_provider_blocks_and_retry_after(status, headers, monkeypatch: pytest.MonkeyPatch) -> None:
    request = httpx.Request("POST", "https://music.youtube.com")
    attempts = []

    async def post(*_args, **_kwargs):
        attempts.append(request)
        httpx.Response(status, headers=headers, request=request).raise_for_status()

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", post)
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(ytmusic_innertube.fetch_innertube_home(Ctx(), lambda *_args: None))
    assert attempts == [request]


def test_search_can_recover_from_a_total_remote_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    library = MusicLibrary(tmp_path / "catalogue.sqlite3")
    registry = MusicCatalogRegistry()
    registry.register(YoutubeMusicCatalogProvider(lambda: library, enable_live_remote=True))
    engine = MusicCatalogEngine(registry)
    ctx = Ctx(locale="en-US", market="US")
    request = httpx.Request("POST", "https://music.youtube.com")
    available = False

    async def post(*_args, **_kwargs):
        if not available:
            raise httpx.ConnectError("connection unavailable", request=request)
        return {}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", post)

    async def run() -> None:
        nonlocal available
        offline = await engine.search_aggregated(ctx, "beerbongs", "all", PageSpec())
        assert offline.data.items == []
        assert offline.partial
        assert any(issue.section == "search_remote" and issue.retryable for issue in offline.issues)

        available = True
        online = await engine.search_aggregated(ctx, "beerbongs", "all", PageSpec())
        assert online.data.items == []
        assert not online.partial

    asyncio.run(run())


def test_search_merges_local_and_filters_remote_evidence(tmp_path: Path) -> None:
    lib = _seed_library(tmp_path)

    def _fake_search(q: str, limit: int):
        return [
            {
                "id": "AbCdEfGhIjK",
                "title": "Slave to the Rhythm",
                "artist": "Michael Jackson",
                "video_type": "MUSIC_VIDEO_TYPE_ATV",
                "duration": 255,
            },
            {
                "id": "ShOrT123456",
                "title": "MJ Short Clip",
                "artist": "Random Fan",
                "is_short": True,
                "duration": 20,
            },
            {
                "id": "UgC12345678",
                "title": "Cover Video",
                "artist": "User Channel",
                "is_user_video": True,
                "duration": 180,
            },
        ]

    prov = YoutubeMusicCatalogProvider(lambda: lib, search_extractor=_fake_search)
    ctx = Ctx(locale="en-US", market="US")

    async def _run() -> None:
        res = await prov.search(ctx, "Michael Jackson", "songs", PageSpec(limit=20))
        titles = [s.title for s in res.data.items]
        assert "Chicago" in titles
        assert "Slave to the Rhythm" in titles
        assert "MJ Short Clip" not in titles
        assert "Cover Video" not in titles

        # Remote song cannot export until linked to a local track (§9.4)
        remote_song = next(s for s in res.data.items if s.ref.id == "AbCdEfGhIjK")
        assert remote_song.can_stream is True
        assert remote_song.can_save_offline is True
        assert remote_song.can_export is False

        # Album detail preserves XSCAPE tracks 2 and 10
        alb = await prov.album(ctx, "local-release:xscape_deluxe", PageSpec())
        assert [r.track_number for r in alb.data.tracks.items] == [2, 10]
        assert alb.data.tracks.items[1].song.version_tag == "Original Version"

    asyncio.run(_run())


def test_playlist_mixed_classification_and_song_actions(tmp_path: Path) -> None:
    lib = _seed_library(tmp_path)
    local_track_id = lib.catalogue()["tracks"][0]["id"]

    def _fake_preview(list_id: str):
        return {
            "playlist_id": list_id,
            "title": "Mixed Public List",
            "complete": True,
            "items": [
                {"playlist_item_id": "p1", "position": 0, "video_id": "TrackOne123", "video_title": "Good Track", "channel_name": "Artist A", "video_type": "MUSIC_VIDEO_TYPE_ATV"},
                {"playlist_item_id": "p2", "position": 1, "video_id": "ShortTwo123", "video_title": "Bad Short", "channel_name": "User", "is_short": True},
                {"playlist_item_id": "p3", "position": 2, "video_id": "TrackOne123", "video_title": "Good Track", "channel_name": "Artist A", "video_type": "MUSIC_VIDEO_TYPE_ATV"},
            ],
        }

    prov = YoutubeMusicCatalogProvider(lambda: lib, playlist_preview_fn=_fake_preview)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        pl = await prov.playlist(ctx, "PLmixed12345", PageSpec())
        assert [e.position for e in pl.data.entries.items] == [1, 3]
        assert pl.data.entries.items[0].entry_id != pl.data.entries.items[1].entry_id
        assert pl.data.playlist.track_count is None
        assert any(i.code == "catalog_mixed_collection_filtered" for i in pl.issues)

    asyncio.run(_run())

    # Song actions: remote vs local
    remote_actions = prov.resolve_song_actions("TrackOne123")
    assert remote_actions.stream_path == "/api/music/stream/TrackOne123"
    assert remote_actions.export_path is None
    assert remote_actions.open_at_source == "https://music.youtube.com/watch?v=TrackOne123"

    local_actions = prov.resolve_song_actions(local_track_id)
    assert local_actions.stream_path == f"/api/music/tracks/{local_track_id}/audio"
    assert local_actions.export_path == f"/api/music/catalog/v1/youtube_music/songs/{local_track_id}/export"


def test_editorial_art_validation_and_reencoding() -> None:
    # Disallowed host & IP literals rejected
    with pytest.raises(ValueError):
        validate_editorial_art_url("https://127.0.0.1/secret.jpg")
    with pytest.raises(ValueError):
        validate_editorial_art_url("https://evil.example.com/banner.jpg")
    with pytest.raises(ValueError):
        validate_editorial_art_url("http://lh3.googleusercontent.com/insecure.jpg")

    # Valid small PNG re-encodes cleanly
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(10, 20, 30)).save(buf, format="PNG")
    out_bytes, mime = reencode_editorial_art(buf.getvalue())
    assert mime == "image/png"
    assert len(out_bytes) > 0

    # Invalid image bytes rejected
    with pytest.raises(ValueError):
        reencode_editorial_art(b"not an image at all")


def test_playlist_preview_does_not_synthetically_promote_missing_video_type(tmp_path: Path) -> None:
    lib = _seed_library(tmp_path)

    def _fake_preview(list_id: str):
        return {
            "playlist_id": list_id,
            "title": "Unverified List",
            "complete": True,
            "items": [
                {"playlist_item_id": "p1", "position": 0, "video_id": "TrackOne123", "video_title": "Unknown Type", "channel_name": "Artist A"},
            ],
        }

    prov = YoutubeMusicCatalogProvider(lambda: lib, playlist_preview_fn=_fake_preview)
    pl = asyncio.run(prov.playlist(Ctx(locale="en-US", market="US"), "PLunverified", PageSpec()))
    assert pl.data.entries.items == []


def test_fetch_innertube_album_resolves_omv_via_next_wrapper_search_and_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    from src.server.music_catalog_models import AlbumRef, ArtistRef, Credit, Song, SongRef

    def _track_row(title: str, vid: str, vtype: str, duration: str) -> dict:
        return {
            "musicResponsiveListItemRenderer": {
                "flexColumns": [
                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": title}]}}},
                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Michael Jackson"}]}}},
                ],
                "fixedColumns": [
                    {"musicResponsiveListItemFixedColumnRenderer": {"text": {"runs": [{"text": duration}]}}},
                ],
                "overlay": {
                    "musicItemThumbnailOverlayRenderer": {
                        "content": {
                            "musicPlayButtonRenderer": {
                                "playNavigationEndpoint": {
                                    "watchEndpoint": {
                                        "videoId": vid,
                                        "watchEndpointMusicSupportedConfigs": {
                                            "watchEndpointMusicConfig": {"musicVideoType": vtype}
                                        },
                                    }
                                }
                            }
                        }
                    }
                },
            }
        }

    browse_payload = {
        "contents": {
            "twoColumnBrowseResultsRenderer": {
                "tabs": [{
                    "tabRenderer": {
                        "content": {
                            "sectionListRenderer": {
                                "contents": [{
                                    "musicResponsiveHeaderRenderer": {
                                        "title": {"runs": [{"text": "Invincible"}]},
                                        "subtitle": {"runs": [{"text": "Album"}, {"text": " • "}, {"text": "2001"}]},
                                        "straplineTextOne": {"runs": [{"text": "Michael Jackson"}]},
                                    }
                                }]
                            }
                        }
                    }
                }],
                "secondaryContents": {
                    "sectionListRenderer": {
                        "contents": [{
                            "musicShelfRenderer": {
                                "contents": [
                                    # Track 1: OMV resolved via /next counterpart ATV
                                    _track_row("You Rock My World", "1-7ABIM2qdU", "MUSIC_VIDEO_TYPE_OMV", "13:32"),
                                    # Track 2: OMV not in /next, resolved via search fallback
                                    _track_row("Cry", "OmvCry12345", "MUSIC_VIDEO_TYPE_OMV", "5:00"),
                                    # Track 3: OMV with no ATV anywhere -> unavailable Song
                                    _track_row("Ghost Video Only", "OmvNoAtv123", "MUSIC_VIDEO_TYPE_OMV", "8:00"),
                                ]
                            }
                        }]
                    }
                },
            }
        }
    }

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return browse_payload
        if endpoint == "next" and body.get("videoId") == "1-7ABIM2qdU":
            assert body.get("isAudioOnly") is True
            return {
                "contents": {
                    "singleColumnMusicWatchNextResultsRenderer": {
                        "tabbedRenderer": {
                            "watchNextTabbedResultsRenderer": {
                                "tabs": [{
                                    "tabRenderer": {
                                        "content": {
                                            "musicQueueRenderer": {
                                                "content": {
                                                    "playlistPanelRenderer": {
                                                        "contents": [{
                                                            "playlistPanelVideoWrapperRenderer": {
                                                                "primaryRenderer": {
                                                                    "playlistPanelVideoRenderer": {
                                                                        "videoId": "1-7ABIM2qdU",
                                                                        "title": {"runs": [{"text": "You Rock My World (Official Video)"}]},
                                                                        "lengthText": {"runs": [{"text": "13:32"}]},
                                                                        "navigationEndpoint": {
                                                                            "watchEndpoint": {
                                                                                "videoId": "1-7ABIM2qdU",
                                                                                "watchEndpointMusicSupportedConfigs": {
                                                                                    "watchEndpointMusicConfig": {"musicVideoType": "MUSIC_VIDEO_TYPE_OMV"}
                                                                                },
                                                                            }
                                                                        },
                                                                    }
                                                                },
                                                                "counterpart": [{
                                                                    "counterpartRenderer": {
                                                                        "playlistPanelVideoRenderer": {
                                                                            "videoId": "AtvYrMW1234",
                                                                            "title": {"runs": [{"text": "You Rock My World"}]},
                                                                            "lengthText": {"runs": [{"text": "5:39"}]},
                                                                            "longBylineText": {
                                                                                "runs": [
                                                                                    {"text": "Michael Jackson"},
                                                                                    {"text": " • "},
                                                                                    {
                                                                                        "text": "Invincible",
                                                                                        "navigationEndpoint": {
                                                                                            "browseEndpoint": {
                                                                                                "browseId": "MPREb_invincible",
                                                                                                "browseEndpointContextSupportedConfigs": {
                                                                                                    "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ALBUM"}
                                                                                                },
                                                                                            }
                                                                                        },
                                                                                    },
                                                                                ]
                                                                            },
                                                                            "navigationEndpoint": {
                                                                                "watchEndpoint": {
                                                                                    "videoId": "AtvYrMW1234",
                                                                                    "watchEndpointMusicSupportedConfigs": {
                                                                                        "watchEndpointMusicConfig": {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}
                                                                                    },
                                                                                }
                                                                            },
                                                                        }
                                                                    }
                                                                }],
                                                            }
                                                        }]
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }]
                            }
                        }
                    }
                }
            }
        return {}

    async def fake_search(_ctx: Ctx, query: str, filter_kind: str, limit: int, *_args):
        assert filter_kind == "songs"
        assert limit == 8
        if "Cry" in query:
            return [
                Song(
                    ref=SongRef(provider="youtube_music", id="AtvCry12345"),
                    title="Cry",
                    artists=[Credit(name="Michael Jackson", artist=ArtistRef(provider="youtube_music", id="UCmj"))],
                    album=AlbumRef(provider="youtube_music", id="MPREb_invincible"),
                    duration_ms=300_000,
                    available=True,
                    can_stream=True,
                    can_save_offline=True,
                )
            ]
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    detail = asyncio.run(
        ytmusic_innertube.fetch_innertube_album(
            Ctx(locale="en-US", market="US"),
            "MPREb_invincible",
            20,
            lambda *_args: None,
        )
    )
    assert detail is not None
    rows = detail.tracks.items
    assert len(rows) == 3

    # Track 1: resolved via /next counterpart ATV
    assert rows[0].song.ref.id == "AtvYrMW1234"
    assert rows[0].song.available is True
    assert rows[0].song.duration_ms == 339_000
    assert rows[0].song.unavailable_reason is None

    # Track 2: resolved via search fallback
    assert rows[1].song.ref.id == "AtvCry12345"
    assert rows[1].song.available is True
    assert rows[1].song.duration_ms == 300_000

    # Track 3: no ATV -> unavailable Song (no silent fallback to OMV)
    assert rows[2].song.ref.id.startswith("unavail_")
    assert len(rows[2].song.ref.id) == len("unavail_") + 12
    assert rows[2].song.available is False
    assert rows[2].song.can_stream is False
    assert rows[2].song.can_save_offline is False
    assert rows[2].song.can_export is False
    assert rows[2].song.duration_ms is None
    assert rows[2].song.unavailable_reason == "album_audio_unavailable_only_music_video"


def test_radio_rows_prefer_atv_from_playlist_panel_wrapper(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        assert endpoint == "next"
        return {
            "contents": {
                "singleColumnMusicWatchNextResultsRenderer": {
                    "tabbedRenderer": {
                        "watchNextTabbedResultsRenderer": {
                            "tabs": [{
                                "tabRenderer": {
                                    "content": {
                                        "musicQueueRenderer": {
                                            "content": {
                                                "playlistPanelRenderer": {
                                                    "contents": [{
                                                        "playlistPanelVideoWrapperRenderer": {
                                                            "primaryRenderer": {
                                                                "playlistPanelVideoRenderer": {
                                                                    "videoId": "OmvSeed1234",
                                                                    "navigationEndpoint": {
                                                                        "watchEndpoint": {
                                                                            "videoId": "OmvSeed1234",
                                                                            "watchEndpointMusicSupportedConfigs": {
                                                                                "watchEndpointMusicConfig": {"musicVideoType": "MUSIC_VIDEO_TYPE_OMV"}
                                                                            },
                                                                        }
                                                                    },
                                                                }
                                                            },
                                                            "counterpart": [{
                                                                "counterpartRenderer": {
                                                                    "playlistPanelVideoRenderer": {
                                                                        "videoId": "AtvSeed1234",
                                                                        "navigationEndpoint": {
                                                                            "watchEndpoint": {
                                                                                "videoId": "AtvSeed1234",
                                                                                "watchEndpointMusicSupportedConfigs": {
                                                                                    "watchEndpointMusicConfig": {"musicVideoType": "MUSIC_VIDEO_TYPE_ATV"}
                                                                                },
                                                                            }
                                                                        },
                                                                    }
                                                                }
                                                            }],
                                                        }
                                                    }]
                                                }
                                            }
                                        }
                                    }
                                }
                            }]
                        }
                    }
                }
            }
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    rows = asyncio.run(ytmusic_innertube._fetch_innertube_radio_rows(Ctx(), "OmvSeed1234"))
    assert len(rows) == 1
    assert rows[0]["videoId"] == "AtvSeed1234"


def test_album_refresh_bypasses_cache_and_sqlite_and_strips_prefix(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from src.server.music_catalog_models import Album, AlbumDetail, AlbumRef, AlbumRow, Page, Song, SongRef
    from src.server.music_sources import youtube_music_catalog

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    # Seed a stale SQLite release under catalog:youtube_music:MPREb_invincible
    lib.upsert_release_edition(
        MusicReleaseEdition(
            release_id="catalog:youtube_music:MPREb_invincible",
            album_title="Invincible (Stale SQLite)",
            album_artist="Michael Jackson",
            tracks=[],
        )
    )
    registry = MusicCatalogRegistry()
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=True)
    registry.register(prov)
    engine = MusicCatalogEngine(registry)

    calls: list[str] = []

    async def fake_fetch_album(_ctx, browse_id: str, _limit: int, *_args):
        calls.append(browse_id)
        alb_ref = AlbumRef(provider="youtube_music", id=browse_id)
        return AlbumDetail(
            album=Album(ref=alb_ref, title=f"Invincible Live #{len(calls)}"),
            tracks=Page[AlbumRow](
                items=[
                    AlbumRow(
                        song=Song(
                            ref=SongRef(provider="youtube_music", id="AtvYrMW1234"),
                            title="You Rock My World",
                            album=alb_ref,
                            duration_ms=339_000,
                            available=True,
                            can_stream=True,
                            can_save_offline=True,
                        ),
                        disc_number=1,
                        track_number=1,
                    )
                ]
            ),
        )

    monkeypatch.setattr(youtube_music_catalog, "fetch_innertube_album", fake_fetch_album)

    async def _run() -> None:
        ctx = Ctx(locale="en-US", market="US")
        # Without refresh, returns stale SQLite release
        stale = await engine.album("youtube_music", ctx, "catalog:youtube_music:MPREb_invincible", PageSpec())
        assert stale.data.album.title == "Invincible (Stale SQLite)"
        assert calls == []

        # With refresh=True, strips prefix, skips SQLite & cache, hits fetch_innertube_album
        fresh1 = await engine.album(
            "youtube_music", ctx, "catalog:youtube_music:MPREb_invincible", PageSpec(), refresh=True
        )
        assert fresh1.data.album.title == "Invincible Live #1"
        assert calls == ["MPREb_invincible"]

        # Calling again with refresh=True bypasses the fresh cache too
        fresh2 = await engine.album(
            "youtube_music", ctx, "catalog:youtube_music:MPREb_invincible", PageSpec(), refresh=True
        )
        assert fresh2.data.album.title == "Invincible Live #2"
        assert calls == ["MPREb_invincible", "MPREb_invincible"]

    asyncio.run(_run())
