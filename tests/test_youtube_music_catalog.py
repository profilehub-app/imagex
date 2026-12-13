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


def _make_playlist_row(
    video_id: str,
    title: str,
    artist: str,
    *,
    video_type: str | None = "MUSIC_VIDEO_TYPE_ATV",
    duration_text: str = "3:10",
    set_video_id: str | None = None,
    playlist_id: str | None = "RDCLAK5uy_relax_test",
    vtype_in_col0_only: bool = False,
) -> dict:
    overlay_we: dict = {"videoId": video_id}
    if playlist_id:
        overlay_we["playlistId"] = playlist_id
    if video_type and not vtype_in_col0_only:
        overlay_we["watchEndpointMusicSupportedConfigs"] = {
            "watchEndpointMusicConfig": {"musicVideoType": video_type}
        }
    col0_run: dict = {"text": title}
    if vtype_in_col0_only and video_type:
        col0_run["navigationEndpoint"] = {
            "watchEndpoint": {
                "videoId": video_id,
                "watchEndpointMusicSupportedConfigs": {
                    "watchEndpointMusicConfig": {"musicVideoType": video_type}
                },
            }
        }
    rend: dict = {
        "overlay": {
            "musicItemThumbnailOverlayRenderer": {
                "content": {
                    "musicPlayButtonRenderer": {
                        "playNavigationEndpoint": {"watchEndpoint": overlay_we}
                    }
                }
            }
        },
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [col0_run]}}},
            {
                "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {
                        "runs": [
                            {
                                "text": artist,
                                "navigationEndpoint": {
                                    "browseEndpoint": {
                                        "browseId": f"UC{artist.replace(' ', '')[:10]}",
                                        "browseEndpointContextSupportedConfigs": {
                                            "browseEndpointContextMusicConfig": {
                                                "pageType": "MUSIC_PAGE_TYPE_ARTIST"
                                            }
                                        },
                                    }
                                },
                            }
                        ]
                    }
                }
            },
        ],
        "fixedColumns": [
            {"musicResponsiveListItemFixedColumnRenderer": {"text": {"runs": [{"text": duration_text}]}}}
        ],
    }
    if set_video_id:
        rend["playlistItemData"] = {"videoId": video_id, "playlistSetVideoId": set_video_id}
    return {"musicResponsiveListItemRenderer": rend}


def test_panel_type_must_belong_to_renderer_video() -> None:
    renderer = _make_panel_renderer("Video000001", "Song", "Artist", "MUSIC_VIDEO_TYPE_ATV")["playlistPanelVideoRenderer"]
    renderer["navigationEndpoint"]["watchEndpoint"]["videoId"] = "Other000001"
    assert ytmusic_innertube._extract_panel_renderer_vid_and_vtype(renderer) == ("Video000001", None)


def test_playlist_entry_identity_survives_audio_resolution() -> None:
    from types import SimpleNamespace
    from src.server.music_catalog_models import Credit, Playlist, PlaylistRef

    playlist = Playlist(ref=PlaylistRef(provider="youtube_music", id="PLsource"), title="Playlist")
    row = ytmusic_innertube._RawPlaylistRow(
        position=3, title="Song", credits=[Credit(name="Artist")], album_ref=None, art=None,
        duration_ms=200000, explicit=False, vid="Video000001", vtype="MUSIC_VIDEO_TYPE_OMV",
        watch_playlist_id=None, eid=None,
    )
    def session(counterparts):
        return SimpleNamespace(playlist=playlist, counterpart_map=counterparts, vtype_map={},
            fetched_fallback_vids=set(), search_results_cache={},
            diagnostics=ytmusic_innertube.PlaylistVerificationDiagnostics(),
            accepted_entries=[], legitimately_filtered_positions=[])
    unresolved = session({})
    ytmusic_innertube._classify_and_append_playlist_row(unresolved, row)
    candidate = ytmusic_innertube._PlaylistCounterpartInfo(
        atv_vid="Audio000001", duration_ms=200000, album_ref=None, art=None,
        credits=[Credit(name="Artist")], title="Song",
    )
    resolved = session({row.vid: candidate})
    ytmusic_innertube._classify_and_append_playlist_row(resolved, row)
    assert unresolved.accepted_entries[0].song.available is False
    assert resolved.accepted_entries[0].song.ref.id == "Audio000001"
    assert unresolved.accepted_entries[0].entry_id == resolved.accepted_entries[0].entry_id


def test_playlist_unknown_without_artist_is_not_mistaken_for_a_filtered_video() -> None:
    from types import SimpleNamespace
    from src.server.music_catalog_models import Playlist, PlaylistRef

    session = SimpleNamespace(
        playlist=Playlist(ref=PlaylistRef(provider="youtube_music", id="PLsource"), title="Playlist"),
        counterpart_map={}, vtype_map={}, fetched_fallback_vids=set(), search_results_cache={},
        diagnostics=ytmusic_innertube.PlaylistVerificationDiagnostics(),
        accepted_entries=[], legitimately_filtered_positions=[],
    )
    row = ytmusic_innertube._RawPlaylistRow(
        position=4, title="Unknown", credits=[], album_ref=None, art=None, duration_ms=None,
        explicit=False, vid="Video000001", vtype=None, watch_playlist_id=None, eid=None,
    )
    ytmusic_innertube._classify_and_append_playlist_row(session, row)
    assert session.legitimately_filtered_positions == []
    assert len(session.accepted_entries) == 1
    entry = session.accepted_entries[0]
    assert entry.position == 4 and entry.catalog_source_id == row.vid
    assert entry.song.unavailable_reason == "playlist_audio_unconfirmed"
    assert not entry.song.available and not entry.song.can_stream
    assert entry.song.ref.id != row.vid


def test_playlist_counterpart_must_match_song_artist_and_edition() -> None:
    from src.server.music_catalog_models import AlbumRef, Credit

    ref = AlbumRef(provider="youtube_music", id="MPREb_original")
    row = ytmusic_innertube._RawPlaylistRow(
        position=1, title="Song (Official Video)", credits=[Credit(name="Artist")],
        album_ref=ref, art=None, duration_ms=600000, explicit=False,
        vid="Video000001", vtype="MUSIC_VIDEO_TYPE_OMV", watch_playlist_id=None, eid="entry",
    )
    def candidate(title: str, artist: str, album: AlbumRef | None):
        return ytmusic_innertube._PlaylistCounterpartInfo(
            atv_vid="Audio000001", duration_ms=200000, album_ref=album, art=None,
            credits=[Credit(name=artist)], title=title,
        )
    match = ytmusic_innertube._playlist_counterpart_matches_row
    assert match(row, candidate("Song", "Artist", ref))
    assert not match(row, candidate("Different Song", "Artist", ref))
    assert not match(row, candidate("Song", "Other Artist", ref))
    assert not match(row, candidate("Song (Live)", "Artist", ref))
    assert not match(row, candidate("Song", "Artist", AlbumRef(provider="youtube_music", id="MPREb_other")))
    assert not match(row, candidate("Song", "Artist", AlbumRef(provider="other", id=ref.id)))
    assert not match(row, candidate("Song", "Artist", None))


def test_playlist_audio_search_rejects_a_different_explicit_edition() -> None:
    from src.server.music_catalog_models import AlbumRef, Credit, Song, SongRef

    row = ytmusic_innertube._RawPlaylistRow(
        position=1, title="Song", credits=[Credit(name="Artist")],
        album_ref=AlbumRef(provider="youtube_music", id="MPREb_expected"), art=None,
        duration_ms=200000, explicit=False, vid="Video000001", vtype="MUSIC_VIDEO_TYPE_OMV",
        watch_playlist_id=None, eid="entry",
    )
    song = Song(ref=SongRef(provider="youtube_music", id="Audio000001"), title="Song",
                artists=[Credit(name="Artist")], duration_ms=200000,
                album=AlbumRef(provider="youtube_music", id="MPREb_other"))
    song._source_audio_type = "MUSIC_VIDEO_TYPE_ATV"
    assert ytmusic_innertube._resolve_playlist_row_from_search_items(row, row.credits, [song]) is None
    song.album = None
    assert ytmusic_innertube._resolve_playlist_row_from_search_items(row, row.credits, [song]) is None
    song.album = AlbumRef(provider="other", id=row.album_ref.id)
    assert ytmusic_innertube._resolve_playlist_row_from_search_items(row, row.credits, [song]) is None
    song.album = row.album_ref
    assert ytmusic_innertube._resolve_playlist_row_from_search_items(row, row.credits, [song]).atv_vid == "Audio000001"
    song._source_audio_type = None
    assert ytmusic_innertube._resolve_playlist_row_from_search_items(row, row.credits, [song]) is None
    assert "_source_audio_type" not in song.model_dump()


def test_ambiguous_panel_counterparts_are_not_selected() -> None:
    primary = _make_panel_renderer("Video000001", "Song", "Artist", "MUSIC_VIDEO_TYPE_OMV")
    audio_a = _make_panel_renderer("Audio000001", "Song", "Artist", "MUSIC_VIDEO_TYPE_ATV")
    audio_b = _make_panel_renderer("Audio000002", "Song", "Artist", "MUSIC_VIDEO_TYPE_ATV")
    row = {"playlistPanelVideoWrapperRenderer": {"primaryRenderer": primary, "counterpart": [
        {"counterpartRenderer": audio_a}, {"counterpartRenderer": audio_b},
    ]}}
    types, counterparts, metadata = {}, {}, {}
    ytmusic_innertube._index_playlist_next_rows([row], lambda *_: None, None,
        vtype_map=types, counterpart_map=counterparts, atv_meta_map=metadata)
    assert set(metadata) == {"Audio000001", "Audio000002"}
    assert "Video000001" not in counterparts


def _make_panel_renderer(
    video_id: str,
    title: str,
    artist: str,
    video_type: str,
    duration_text: str = "3:25",
    album_id: str | None = None,
) -> dict:
    runs: list[dict] = [
        {
            "text": artist,
            "navigationEndpoint": {
                "browseEndpoint": {
                    "browseId": f"UC{artist.replace(' ', '')[:10]}",
                    "browseEndpointContextSupportedConfigs": {
                        "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ARTIST"}
                    },
                }
            },
        }
    ]
    if album_id:
        runs.append({"text": " • "})
        runs.append(
            {
                "text": "Album Title",
                "navigationEndpoint": {
                    "browseEndpoint": {
                        "browseId": album_id,
                        "browseEndpointContextSupportedConfigs": {
                            "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ALBUM"}
                        },
                    }
                },
            }
        )
    return {
        "playlistPanelVideoRenderer": {
            "videoId": video_id,
            "title": {"runs": [{"text": title}]},
            "longBylineText": {"runs": runs},
            "lengthText": {"runs": [{"text": duration_text}]},
            "navigationEndpoint": {
                "watchEndpoint": {
                    "videoId": video_id,
                    "watchEndpointMusicSupportedConfigs": {
                        "watchEndpointMusicConfig": {"musicVideoType": video_type}
                    },
                }
            },
        }
    }


def _wrap_next_panel(contents: list[dict]) -> dict:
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
                                                "playlistPanelRenderer": {"contents": contents}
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


def test_fetch_innertube_playlist_editorial_mix_counterpart_and_duplicates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Build 98 raw playlist rows:
    # - 88 standard ATV tracks (pos 1..88)
    # - pos 89: OMV with ATV in counterpart (resolved via /next batch)
    # - pos 90: OMV with ATV in primaryRenderer (bidirectional pairing via /next batch)
    # - pos 91: vtype=None in overlay, ATV in col0_runs[0] (no short-circuit)
    # - pos 92: vtype=None in browse, confirmed ATV via /next batch
    # - pos 93: legitimate duplicate of pos 1 with distinct playlistSetVideoId
    # - pos 94: UGC (omitted)
    # - pos 95: PODCAST_EPISODE (omitted)
    # - pos 96: SHORT (omitted)
    # - pos 97: LIVE (omitted)
    # - pos 98: OMV without ATV counterpart (omitted)
    raw_rows: list[dict] = []
    for i in range(1, 89):
        vid = f"AtvTrk{i:05d}"
        raw_rows.append(_make_playlist_row(vid, f"Track {i}", f"Artist {i}", set_video_id=f"set_{i}"))

    raw_rows.append(
        _make_playlist_row(
            "OmvFwd00089",
            "OMV Forward",
            "Artist 89",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="4:15",
            set_video_id="set_89",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "OmvRev00090",
            "OMV Reverse",
            "Artist 90",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="4:30",
            set_video_id="set_90",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "Col0Atv0091",
            "Col0 ATV",
            "Artist 91",
            video_type="MUSIC_VIDEO_TYPE_ATV",
            vtype_in_col0_only=True,
            set_video_id="set_91",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "NextAtv0092",
            "Next Confirmed ATV",
            "Artist 92",
            video_type=None,
            set_video_id="set_92",
        )
    )
    # Duplicate of pos 1 with different playlistSetVideoId
    raw_rows.append(_make_playlist_row("AtvTrk00001", "Track 1", "Artist 1", set_video_id="set_93_dup"))
    # Negatives
    raw_rows.append(_make_playlist_row("UgcVid00094", "UGC Clip", "User 94", video_type="MUSIC_VIDEO_TYPE_UGC"))
    raw_rows.append(_make_playlist_row("PodEp000095", "Podcast Ep", "Host 95", video_type="MUSIC_VIDEO_TYPE_PODCAST_EPISODE"))
    raw_rows.append(_make_playlist_row("ShortV00096", "Short Clip", "User 96", video_type="MUSIC_VIDEO_TYPE_SHORT"))
    raw_rows.append(_make_playlist_row("LiveVd00097", "Live Video", "Band 97", video_type="MUSIC_VIDEO_TYPE_LIVE"))
    raw_rows.append(_make_playlist_row("OmvNoCp0098", "OMV Unmatched", "Artist 98", video_type="MUSIC_VIDEO_TYPE_OMV"))
    assert len(raw_rows) == 98

    next_calls: list[dict] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            assert body == {"browseId": "VLRDCLAK5uy_relax_test"}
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
                                                        "title": {"runs": [{"text": "Relax FM Test"}]},
                                                        "straplineTextOne": {"runs": [{"text": "YouTube Music"}]},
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
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        },
                    }
                }
            }
        if endpoint == "next":
            next_calls.append(dict(body))
            assert body.get("enablePersistentPlaylistPanel") is True
            assert body.get("isAudioOnly") is True
            if str(body.get("playlistId") or "").startswith("RDCLAK"):
                assert not str(body["playlistId"]).startswith("VL")
                return _wrap_next_panel(
                    [
                        # Forward wrapper: OMV primary, ATV counterpart
                        {
                            "playlistPanelVideoWrapperRenderer": {
                                "primaryRenderer": _make_panel_renderer(
                                    "OmvFwd00089", "OMV Forward", "Artist 89", "MUSIC_VIDEO_TYPE_OMV", "4:15"
                                ),
                                "counterpart": [
                                    {
                                        "counterpartRenderer": _make_panel_renderer(
                                            "AtvFwd00089",
                                            "OMV Forward",
                                            "Artist 89",
                                            "MUSIC_VIDEO_TYPE_ATV",
                                            "3:33",
                                            album_id="MPREb_alb89",
                                        )
                                    }
                                ],
                            }
                        },
                        # Reverse wrapper: ATV primary, OMV counterpart
                        {
                            "playlistPanelVideoWrapperRenderer": {
                                "primaryRenderer": _make_panel_renderer(
                                    "AtvRev00090",
                                    "OMV Reverse",
                                    "Artist 90",
                                    "MUSIC_VIDEO_TYPE_ATV",
                                    "3:44",
                                    album_id="MPREb_alb90",
                                ),
                                "counterpart": [
                                    {
                                        "counterpartRenderer": _make_panel_renderer(
                                            "OmvRev00090", "OMV Reverse", "Artist 90", "MUSIC_VIDEO_TYPE_OMV", "4:30"
                                        )
                                    }
                                ],
                            }
                        },
                        # Direct ATV confirmation for pos 92
                        _make_panel_renderer("NextAtv0092", "Next Confirmed ATV", "Artist 92", "MUSIC_VIDEO_TYPE_ATV", "3:12"),
                    ]
                )
            # Per-video fallback for OmvNoCp0098: returns only OMV, no ATV counterpart
            return _wrap_next_panel(
                [_make_panel_renderer("OmvNoCp0098", "OMV Unmatched", "Artist 98", "MUSIC_VIDEO_TYPE_OMV", "4:00")]
            )
        if endpoint == "search":
            return {}
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    result = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_relax_test",
            20,
            lambda *_a: None,
            max_items=500,
            truncate_to_limit=False,
        )
    )
    assert result is not None
    detail, issues, partial = result
    assert partial is True
    assert any(i.code == "catalog_mixed_collection_filtered" for i in issues)

    entries = detail.entries.items
    # 93 playable + 1 unavailable official OMV at pos 98; 4 non-music negatives (94..97) omitted
    assert len(entries) == 94
    assert [e.position for e in entries] == [*range(1, 94), 98]

    by_pos = {e.position: e for e in entries}
    # Forward OMV -> ATV
    assert by_pos[89].song.ref.id == "AtvFwd00089"
    assert by_pos[89].song.duration_ms == 213_000
    assert by_pos[89].song.album is not None and by_pos[89].song.album.id == "MPREb_alb89"
    assert by_pos[89].song.can_stream is True
    assert by_pos[89].song.can_save_offline is True

    # Reverse OMV -> ATV
    assert by_pos[90].song.ref.id == "AtvRev00090"
    assert by_pos[90].song.duration_ms == 224_000
    assert by_pos[90].song.album is not None and by_pos[90].song.album.id == "MPREb_alb90"

    # col0 fallback & /next confirmation
    assert by_pos[91].song.ref.id == "Col0Atv0091"
    assert by_pos[92].song.ref.id == "NextAtv0092"

    # Duplicate preserved with distinct entry_id
    assert by_pos[1].song.ref.id == "AtvTrk00001"
    assert by_pos[93].song.ref.id == "AtvTrk00001"
    assert by_pos[1].entry_id == "set_1"
    assert by_pos[93].entry_id == "set_93_dup"

    # Unresolvable OMV at pos 98 preserved as unavailable music entry (never streams OMV ID)
    assert by_pos[98].song.available is False
    assert by_pos[98].song.can_stream is False
    assert by_pos[98].song.can_save_offline is False
    assert by_pos[98].song.unavailable_reason == "album_audio_unavailable_only_music_video"
    assert by_pos[98].song.ref.id.startswith("unavail_")

    # Negatives omitted and OMV ID never leaked
    returned_ids = {e.song.ref.id for e in entries}
    assert returned_ids.isdisjoint({"UgcVid00094", "PodEp000095", "ShortV00096", "LiveVd00097", "OmvNoCp0098"})
    # Batch /next called once + 1 per-video fallback for unmatched OMV
    assert len(next_calls) == 2


def test_fetch_innertube_playlist_multipage_continuations_and_import_compat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    browse_bodies: list[dict] = []

    def _cont_item(tok: str) -> dict:
        return {
            "continuationItemRenderer": {
                "continuationEndpoint": {"continuationCommand": {"token": tok}}
            }
        }

    page1_rows = [_make_playlist_row(f"Pg1Trk{i:05d}", f"Song {i}", "Artist A") for i in range(1, 51)]
    page2_rows = [_make_playlist_row(f"Pg2Trk{i:05d}", f"Song {i}", "Artist B") for i in range(51, 101)]
    page3_rows = [_make_playlist_row(f"Pg3Trk{i:05d}", f"Song {i}", "Artist C") for i in range(101, 116)]

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        assert endpoint == "browse"
        browse_bodies.append(dict(body))
        if "browseId" in body:
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Big Editorial Playlist"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {
                                        "musicPlaylistShelfRenderer": {
                                            "contents": [*page1_rows, _cont_item("tok_page_2")]
                                        }
                                    }
                                ]
                            }
                        }
                    }
                },
            }
        if body == {"continuation": "tok_page_2"}:
            return {
                "onResponseReceivedActions": [
                    {
                        "appendContinuationItemsAction": {
                            "continuationItems": [*page2_rows, _cont_item("tok_page_3")]
                        }
                    }
                ]
            }
        if body == {"continuation": "tok_page_3"}:
            return {
                "continuationContents": {
                    "musicPlaylistShelfContinuation": {"contents": page3_rows}
                }
            }
        raise AssertionError(f"Unexpected body: {body}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    # 1. Full window mode (engine)
    res_full = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_big_pl",
            20,
            lambda *_a: None,
            max_items=500,
            truncate_to_limit=False,
        )
    )
    assert res_full is not None
    detail_full, issues_full, partial_full = res_full
    assert issues_full == []
    assert partial_full is False
    assert len(detail_full.entries.items) == 115
    assert [e.position for e in detail_full.entries.items] == list(range(1, 116))
    assert detail_full.entries.next_cursor is None
    # Continuation calls MUST NOT include browseId
    assert browse_bodies[1] == {"continuation": "tok_page_2"}
    assert browse_bodies[2] == {"continuation": "tok_page_3"}

    # 2. Legacy 3-tuple mode (music_import_service.py compatibility: truncate_to_limit=True default)
    res_legacy = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_big_pl",
            100,
            lambda *_a: None,
        )
    )
    assert res_legacy is not None
    pl_detail, pl_issues, pl_partial = res_legacy
    assert len(pl_detail.entries.items) == 100
    assert pl_detail.entries.next_cursor is None
    assert pl_issues == []
    assert pl_partial is False


def test_fetch_innertube_playlist_validation_budget_exhaustion_marks_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw_rows = [
        _make_playlist_row("AtvGood0001", "Good Song", "Artist Good", video_type="MUSIC_VIDEO_TYPE_ATV", playlist_id=None)
    ]
    for i in range(1, 11):
        raw_rows.append(
            _make_playlist_row(
                f"OmvNeed{i:04d}", f"OMV {i}", f"Artist {i}", video_type="MUSIC_VIDEO_TYPE_OMV", playlist_id=None
            )
        )
    per_video_calls: list[str] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Budget Test"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            assert body.get("enablePersistentPlaylistPanel") is True
            assert body.get("isAudioOnly") is True
            if str(body.get("playlistId") or "") == "RDCLAK5uy_budget_test":
                return _wrap_next_panel([])
            assert str(body.get("playlistId") or "").startswith("RDAMVM")
            per_video_calls.append(str(body.get("videoId")))
            return _wrap_next_panel([])
        if endpoint == "search":
            return {}
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    res = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_budget_test",
            50,
            lambda *_a: None,
            max_items=500,
            truncate_to_limit=False,
        )
    )
    assert res is not None
    detail, issues, partial = res
    assert len(per_video_calls) == 8
    assert partial is True
    assert any(i.code == "catalog_validation_limit" and i.retryable is True for i in issues)
    # 1 playable ATV + 8 budget-verified unresolvable OMVs preserved as unavailable; 2 remain pending
    assert len(detail.entries.items) == 9
    assert detail.entries.items[0].song.available is True
    assert all(e.song.available is False and e.song.ref.id.startswith("unavail_") for e in detail.entries.items[1:])


def test_fetch_innertube_playlist_completeness_signals_separation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _cont_item(tok: str) -> dict:
        return {
            "continuationItemRenderer": {
                "continuationEndpoint": {"continuationCommand": {"token": tok}}
            }
        }

    # 1. Window-limited (max_items=5, 6 raw items where 2 are filtered -> 3 accepted < max_items)
    raw_window_rows = [
        _make_playlist_row("AtvWin00001", "Win Song 1", "Artist 1", video_type="MUSIC_VIDEO_TYPE_ATV"),
        _make_playlist_row("UgcWin00002", "Vlog 2", "Vlogger", video_type="MUSIC_VIDEO_TYPE_UGC"),
        _make_playlist_row("AtvWin00003", "Win Song 3", "Artist 3", video_type="MUSIC_VIDEO_TYPE_ATV"),
        _make_playlist_row("UgcWin00004", "Podcast 4", "Host", video_type="MUSIC_VIDEO_TYPE_PODCAST_EPISODE"),
        _make_playlist_row("AtvWin00005", "Win Song 5", "Artist 5", video_type="MUSIC_VIDEO_TYPE_ATV"),
        _make_playlist_row("AtvWin00006", "Win Song 6", "Artist 6", video_type="MUSIC_VIDEO_TYPE_ATV"),
    ]

    async def fake_post_window(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        assert endpoint == "browse"
        return {
            "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Window Filtered Playlist"}]}}},
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_window_rows}}]
                        }
                    }
                }
            },
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post_window)
    res_win = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_win_filter",
            10,
            lambda *_a: None,
            max_items=5,
            truncate_to_limit=False,
        )
    )
    assert res_win is not None
    detail_win, issues_win, partial_win = res_win
    assert len(detail_win.entries.items) == 3
    assert partial_win is True
    assert detail_win.playlist.track_count is None
    assert detail_win.entries.next_cursor == "__origin_has_more__"
    assert any(i.code == "catalog_window_limit" and i.retryable is False for i in issues_win)
    assert any(i.code == "catalog_mixed_collection_filtered" and i.retryable is False for i in issues_win)
    assert not any(i.code == "catalog_validation_limit" for i in issues_win)

    # Also verify truncate_to_limit=True still carries catalog_window_limit and track_count=None
    res_win_trunc = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_win_filter",
            10,
            lambda *_a: None,
            max_items=5,
            truncate_to_limit=True,
        )
    )
    assert res_win_trunc is not None
    detail_trunc, issues_trunc, partial_trunc = res_win_trunc
    assert partial_trunc is True
    assert detail_trunc.playlist.track_count is None
    assert detail_trunc.entries.next_cursor is None
    assert any(i.code == "catalog_window_limit" and i.retryable is False for i in issues_trunc)

    # 2. Incomplete continuation (browse continuation raises/times out)
    async def fake_post_cont_fail(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        assert endpoint == "browse"
        if "browseId" in body:
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Cont Fail Playlist"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {
                                        "musicPlaylistShelfRenderer": {
                                            "contents": [
                                                _make_playlist_row("AtvCnt00001", "Song 1", "Artist 1"),
                                                _make_playlist_row("AtvCnt00002", "Song 2", "Artist 2"),
                                                _cont_item("tok_timeout"),
                                            ]
                                        }
                                    }
                                ]
                            }
                        }
                    }
                },
            }
        raise asyncio.TimeoutError("continuation timed out")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post_cont_fail)
    res_fail = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_cont_fail",
            20,
            lambda *_a: None,
            max_items=500,
            truncate_to_limit=False,
        )
    )
    assert res_fail is not None
    detail_fail, issues_fail, partial_fail = res_fail
    assert len(detail_fail.entries.items) == 2
    assert partial_fail is True
    assert detail_fail.playlist.track_count is None
    assert any(i.code == "catalog_validation_limit" and i.retryable is True for i in issues_fail)
    assert not any(i.code == "catalog_window_limit" for i in issues_fail)

    # 3. Complete origin with legitimately filtered tracks only
    async def fake_post_filtered_only(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        assert endpoint == "browse"
        return {
            "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Complete Filtered Playlist"}]}}},
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "secondaryContents": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "musicPlaylistShelfRenderer": {
                                        "contents": [
                                            _make_playlist_row("AtvFlt00001", "Song 1", "Artist 1"),
                                            _make_playlist_row("UgcFlt00002", "Vlog 2", "Vlogger", video_type="MUSIC_VIDEO_TYPE_UGC"),
                                            _make_playlist_row("AtvFlt00003", "Song 3", "Artist 3"),
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            },
        }

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post_filtered_only)
    res_flt = asyncio.run(
        ytmusic_innertube.fetch_innertube_playlist(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_complete_flt",
            20,
            lambda *_a: None,
            max_items=500,
            truncate_to_limit=False,
        )
    )
    assert res_flt is not None
    detail_flt, issues_flt, partial_flt = res_flt
    assert len(detail_flt.entries.items) == 2
    assert detail_flt.entries.next_cursor is None
    assert [i.code for i in issues_flt] == ["catalog_mixed_collection_filtered"]
    assert issues_flt[0].retryable is False
    assert not any(i.code == "catalog_window_limit" for i in issues_flt)
    assert not any(i.code == "catalog_validation_limit" for i in issues_flt)


def test_resumable_playlist_pagination_resolves_all_legitimate_tracks_with_budget_8(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reproduce real-world bug: 25 rows with many OMV/vtype=None, empty Step A, budget=8 per HTTP call.

    Verifies that Page 1 consumes <= 8 per-video /next calls, emits next_cursor instead of
    dropping unverified items, resumes cleanly across subsequent HTTP calls without re-verifying
    duplicates, filters ONLY real non-music/unverified-OMV items, and caches once complete.
    """
    from src.server.music_catalog_engine import MusicCatalogEngine, MusicCatalogRegistry

    raw_rows: list[dict] = []
    # Positions 1..20: OMV or vtype=None (Step A returns empty -> needs per-video fallback)
    # - Pos 5: genuine UGC in /next (must be filtered)
    # - Pos 10: legitimate duplicate of pos 2 (same vid, distinct playlistSetVideoId -> 0 extra /next calls!)
    # - Pos 12: OMV without ATV counterpart in /next (must be filtered)
    # - Pos 21..25: ATV directly in browse (0 /next calls)
    for pos in range(1, 21):
        if pos == 10:
            raw_rows.append(
                _make_playlist_row(
                    "UnkTrk00002",
                    "Song 2",
                    "Artist 2",
                    video_type=None,
                    set_video_id="set_pos_10_dup",
                    playlist_id=None,
                )
            )
            continue
        if pos == 5:
            raw_rows.append(
                _make_playlist_row(
                    "UgcRes00005",
                    "Vlog 5",
                    "Creator 5",
                    video_type=None,
                    set_video_id="set_pos_5",
                    playlist_id=None,
                )
            )
            continue
        if pos == 12:
            raw_rows.append(
                _make_playlist_row(
                    "OmvNoC00012",
                    "Video Only 12",
                    "Artist 12",
                    video_type="MUSIC_VIDEO_TYPE_OMV",
                    set_video_id="set_pos_12",
                    playlist_id=None,
                )
            )
            continue
        if pos % 2 == 1:
            raw_rows.append(
                _make_playlist_row(
                    f"OmvTrk{pos:05d}",
                    f"Song {pos}",
                    f"Artist {pos}",
                    video_type="MUSIC_VIDEO_TYPE_OMV",
                    set_video_id=f"set_pos_{pos}",
                    playlist_id=None,
                )
            )
        else:
            raw_rows.append(
                _make_playlist_row(
                    f"UnkTrk{pos:05d}",
                    f"Song {pos}",
                    f"Artist {pos}",
                    video_type=None,
                    set_video_id=f"set_pos_{pos}",
                    playlist_id=None,
                )
            )

    for pos in range(21, 26):
        raw_rows.append(
            _make_playlist_row(
                f"AtvBrw{pos:05d}",
                f"Song {pos}",
                f"Artist {pos}",
                video_type="MUSIC_VIDEO_TYPE_ATV",
                set_video_id=f"set_pos_{pos}",
            )
        )
    assert len(raw_rows) == 25

    browse_calls = 0
    step_a_calls: list[dict] = []
    step_b_calls: list[dict] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        nonlocal browse_calls
        if endpoint == "browse":
            browse_calls += 1
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Resumable Mix"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            assert body.get("enablePersistentPlaylistPanel") is True
            assert body.get("isAudioOnly") is True
            pl_id = str(body.get("playlistId") or "")
            if pl_id == "RDCLAK5uy_resumable_test":
                step_a_calls.append(dict(body))
                assert body.get("videoId") == "OmvTrk00001"
                return _wrap_next_panel([])  # Empty Step A forces Step B fallback
            vid = str(body.get("videoId") or "")
            assert pl_id == f"RDAMVM{vid}"
            step_b_calls.append(dict(body))
            if vid == "UgcRes00005":
                return _wrap_next_panel(
                    [_make_panel_renderer(vid, "Vlog 5", "Creator 5", "MUSIC_VIDEO_TYPE_UGC", "2:10")]
                )
            if vid == "OmvNoC00012":
                return _wrap_next_panel(
                    [_make_panel_renderer(vid, "Video Only 12", "Artist 12", "MUSIC_VIDEO_TYPE_OMV", "4:05")]
                )
            if vid.startswith("OmvTrk"):
                num = int(vid[-5:])
                atv_id = f"AtvCpt{num:05d}"
                return _wrap_next_panel(
                    [
                        {
                            "playlistPanelVideoWrapperRenderer": {
                                "primaryRenderer": _make_panel_renderer(
                                    vid, f"Song {num}", f"Artist {num}", "MUSIC_VIDEO_TYPE_OMV", "4:00"
                                ),
                                "counterpart": [
                                    {
                                        "counterpartRenderer": _make_panel_renderer(
                                            atv_id,
                                            f"Song {num}",
                                            f"Artist {num}",
                                            "MUSIC_VIDEO_TYPE_ATV",
                                            "3:30",
                                        )
                                    }
                                ],
                            }
                        }
                    ]
                )
            if vid.startswith("UnkTrk"):
                num = int(vid[-5:])
                return _wrap_next_panel(
                    [_make_panel_renderer(vid, f"Song {num}", f"Artist {num}", "MUSIC_VIDEO_TYPE_ATV", "3:20")]
                )
            return _wrap_next_panel([])
        if endpoint == "search":
            return {}
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    prov = YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "resumable.sqlite3"), enable_live_remote=True)
    reg = MusicCatalogRegistry()
    reg.register(prov)
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    # Page 1: must consume at most 8 per-video /next calls and issue next_cursor
    p1 = asyncio.run(engine.playlist("youtube_music", ctx, "RDCLAK5uy_resumable_test", PageSpec(limit=50)))
    assert len(step_a_calls) == 1
    assert len(step_b_calls) == 8
    assert p1.data.entries.next_cursor is not None
    assert p1.partial is True
    assert p1.data.playlist.track_count is None
    # Intermediate page with clean cursor advance must NOT emit catalog_validation_limit
    assert not any(i.code == "catalog_validation_limit" for i in p1.issues)
    # Pos 1..8 verified: pos 5 is UGC so 7 accepted on page 1
    assert [e.position for e in p1.data.entries.items] == [1, 2, 3, 4, 6, 7, 8]

    collected = list(p1.data.entries.items)
    cursor = p1.data.entries.next_cursor
    page_num = 1
    last_page = p1
    while cursor is not None:
        calls_before = len(step_b_calls)
        nxt = asyncio.run(
            engine.playlist("youtube_music", ctx, "RDCLAK5uy_resumable_test", PageSpec(limit=50, cursor=cursor))
        )
        assert (len(step_b_calls) - calls_before) <= 8
        collected.extend(nxt.data.entries.items)
        cursor = nxt.data.entries.next_cursor
        last_page = nxt
        page_num += 1
        assert page_num <= 6

    # All 24 music tracks present in exact original order (pos 5 UGC omitted; pos 12 unresolvable OMV preserved unavailable)
    expected_positions = [p for p in range(1, 26) if p != 5]
    assert [e.position for e in collected] == expected_positions
    assert len(collected) == 24

    # Duplicate at pos 10 preserved with same song id as pos 2, distinct entry_id, and NOT re-fetched
    by_pos = {e.position: e for e in collected}
    assert by_pos[2].song.ref.id == "UnkTrk00002"
    assert by_pos[10].song.ref.id == "UnkTrk00002"
    assert by_pos[2].entry_id != by_pos[10].entry_id
    # Pos 12 unresolvable OMV preserved unavailable with synthetic ID (never OMV video ID)
    assert by_pos[12].song.available is False
    assert by_pos[12].song.can_stream is False
    assert by_pos[12].song.unavailable_reason == "album_audio_unavailable_only_music_video"
    assert by_pos[12].song.ref.id.startswith("unavail_")
    # Unique vids in pos 1..20 is 19 (pos 10 duplicates pos 2) -> exactly 19 Step B calls total!
    assert len(step_b_calls) == 19
    assert len({c["videoId"] for c in step_b_calls}) == 19

    # Final page has next_cursor=None, catalog_mixed_collection_filtered, NO catalog_validation_limit
    assert last_page.data.entries.next_cursor is None
    assert [i.code for i in last_page.issues] == ["catalog_mixed_collection_filtered"]
    assert last_page.issues[0].retryable is False

    # Subsequent page-1 call hits finalized base cache with 0 extra network calls
    browse_before = browse_calls
    step_b_before = len(step_b_calls)
    cached_p1 = asyncio.run(engine.playlist("youtube_music", ctx, "RDCLAK5uy_resumable_test", PageSpec(limit=50)))
    assert browse_calls == browse_before
    assert len(step_b_calls) == step_b_before
    assert len(cached_p1.data.entries.items) == 24
    assert cached_p1.data.entries.next_cursor is None


def test_playlist_next_payloads_menu_fallback_null_safety_and_strict_rejection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify Step A alt playlistId fallback, Step B watch_playlist_id, menu watchEndpoint fallback,
    null-safety, and strict rejection of OMV/unknown items without positive audio evidence.
    """
    row_watch_pl = _make_playlist_row(
        "UnkMnu00001",
        "Menu Vtype Track",
        "Artist M",
        video_type=None,
        set_video_id="set_m1",
        playlist_id="RDCLAK5uy_alt_watch_pl",
    )
    # Also test explicit JSON null in watchEndpointMusicSupportedConfigs
    row_watch_pl["musicResponsiveListItemRenderer"]["overlay"]["musicItemThumbnailOverlayRenderer"]["content"][
        "musicPlayButtonRenderer"
    ]["playNavigationEndpoint"]["watchEndpoint"]["watchEndpointMusicSupportedConfigs"] = None

    row_no_evidence = _make_playlist_row(
        "UnkNoEv0002",
        "Unknown No Evidence",
        "Artist X",
        video_type=None,
        set_video_id="set_x2",
        playlist_id=None,
    )
    row_omv_unmatched = _make_playlist_row(
        "OmvNoEv0003",
        "OMV No Counterpart",
        "Artist Y",
        video_type="MUSIC_VIDEO_TYPE_OMV",
        set_video_id="set_y3",
        playlist_id="RDCLAK5uy_row_watch_pl",
    )

    next_payloads: list[dict] = []
    search_queries: list[str] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Payload & Guard Test"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {
                                        "musicPlaylistShelfRenderer": {
                                            "contents": [row_watch_pl, row_no_evidence, row_omv_unmatched]
                                        }
                                    }
                                ]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            next_payloads.append(dict(body))
            pl_id = body.get("playlistId")
            vid = body.get("videoId")
            # First Step A attempt with alt watch_playlist_id returns empty -> should retry with playlist_id
            if pl_id == "RDCLAK5uy_alt_watch_pl" and len(next_payloads) == 1:
                return _wrap_next_panel([])
            if pl_id == "RDCLAK5uy_payload_pl":
                # Return panel renderer with vtype=None on navigationEndpoint (explicit null)
                # and MUSIC_VIDEO_TYPE_ATV only inside menu watchEndpoint!
                return _wrap_next_panel(
                    [
                        {
                            "playlistPanelVideoRenderer": {
                                "videoId": "UnkMnu00001",
                                "title": {"runs": [{"text": "Menu Vtype Track"}]},
                                "longBylineText": None,
                                "shortBylineText": {"runs": [{"text": "Artist M"}]},
                                "navigationEndpoint": {
                                    "watchEndpoint": {
                                        "videoId": "UnkMnu00001",
                                        "watchEndpointMusicSupportedConfigs": None,
                                    }
                                },
                                "menu": {
                                    "menuRenderer": {
                                        "items": [
                                            {
                                                "menuNavigationItemRenderer": {
                                                    "navigationEndpoint": {
                                                        "watchEndpoint": {
                                                            "videoId": "UnkMnu00001",
                                                            "watchEndpointMusicSupportedConfigs": {
                                                                "watchEndpointMusicConfig": {
                                                                    "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                                                }
                                                            },
                                                        }
                                                    }
                                                }
                                            }
                                        ]
                                    }
                                },
                            }
                        }
                    ]
                )
            # Step B for UnkNoEv0002 and OmvNoEv0003: return no ATV / no counterpart
            if vid == "UnkNoEv0002":
                return _wrap_next_panel([])
            if vid == "OmvNoEv0003":
                return _wrap_next_panel(
                    [_make_panel_renderer("OmvNoEv0003", "OMV No Counterpart", "Artist Y", "MUSIC_VIDEO_TYPE_OMV", "3:50")]
                )
            return _wrap_next_panel([])
        if endpoint == "search":
            search_queries.append(str(body.get("query") or ""))
            return {}
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    session = asyncio.run(
        ytmusic_innertube.open_innertube_playlist_session(
            Ctx(locale="pt-BR", market="BR"),
            "RDCLAK5uy_payload_pl",
            lambda *_a: None,
        )
    )
    assert session is not None
    has_pending, step_err = asyncio.run(
        ytmusic_innertube.advance_innertube_playlist_session(
            session,
            Ctx(locale="pt-BR", market="BR"),
            target_accepted_count=50,
            max_validation_details=8,
        )
    )
    assert has_pending is False
    assert step_err is False

    # Step A tried alt_watch_pl first, got 0 rows, retried with playlist_id
    assert next_payloads[0] == {
        "playlistId": "RDCLAK5uy_alt_watch_pl",
        "videoId": "UnkMnu00001",
        "enablePersistentPlaylistPanel": True,
        "isAudioOnly": True,
    }
    assert next_payloads[1] == {
        "playlistId": "RDCLAK5uy_payload_pl",
        "videoId": "UnkMnu00001",
        "enablePersistentPlaylistPanel": True,
        "isAudioOnly": True,
    }
    # Step B sent enablePersistentPlaylistPanel + RDAMVM{vid} for unknown row; skipped redundant /next for OMV
    # because Step A returned rows with 0 counterpart hits (anonymous session), going directly to audio search!
    step_b_by_vid = {p["videoId"]: p for p in next_payloads[2:]}
    assert list(step_b_by_vid.keys()) == ["UnkNoEv0002"]
    assert step_b_by_vid["UnkNoEv0002"]["playlistId"] == "RDAMVMUnkNoEv0002"
    assert step_b_by_vid["UnkNoEv0002"]["enablePersistentPlaylistPanel"] is True
    assert search_queries == ["OMV No Counterpart Artist Y"]

    # Unknown evidence keeps its position without becoming playable or a verified exclusion.
    assert len(session.accepted_entries) == 3
    assert session.accepted_entries[0].song.ref.id == "UnkMnu00001"
    assert session.accepted_entries[0].song.available is True
    assert session.accepted_entries[1].position == 2
    assert session.accepted_entries[1].song.available is False
    assert session.accepted_entries[1].song.can_stream is False
    assert session.accepted_entries[1].song.can_save_offline is False
    assert session.accepted_entries[1].song.unavailable_reason == "playlist_audio_unconfirmed"
    assert session.accepted_entries[1].song.ref.id != "UnkNoEv0002"
    assert session.accepted_entries[2].position == 3
    assert session.accepted_entries[2].song.available is False
    assert session.accepted_entries[2].song.can_stream is False
    assert session.accepted_entries[2].song.unavailable_reason == "album_audio_unavailable_only_music_video"
    assert session.accepted_entries[2].song.ref.id.startswith("unavail_")
    assert session.accepted_entries[2].song.ref.id != "OmvNoEv0003"
    assert session.legitimately_filtered_positions == []
    assert session.diagnostics.raw_rows_total == 3
    assert session.diagnostics.next_batch_vtype_hits == 1
    assert session.diagnostics.budget_used_total == 2
    assert session.diagnostics.fallback_unresolved == 2
    assert session.diagnostics.unavailable_music_tracks == 2
    assert session.diagnostics.accepted_total == 3
    assert session.diagnostics.legitimately_filtered_total == 0


def _make_search_song_renderer(
    video_id: str,
    title: str,
    artist: str,
    *,
    video_type: str = "MUSIC_VIDEO_TYPE_ATV",
    duration_text: str = "4:41",
    album_id: str | None = "MPREb_default_alb",
    album_title: str | None = "Official Album",
) -> dict:
    sub_runs: list[dict] = [
        {
            "text": artist,
            "navigationEndpoint": {
                "browseEndpoint": {
                    "browseId": f"UC_{artist.replace(' ', '_')}",
                    "browseEndpointContextSupportedConfigs": {
                        "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ARTIST"}
                    },
                }
            },
        }
    ]
    if album_id and album_title:
        sub_runs.append({"text": " • "})
        sub_runs.append(
            {
                "text": album_title,
                "navigationEndpoint": {
                    "browseEndpoint": {
                        "browseId": album_id,
                        "browseEndpointContextSupportedConfigs": {
                            "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ALBUM"}
                        },
                    }
                },
            }
        )
    sub_runs.append({"text": " • "})
    sub_runs.append({"text": duration_text})

    return {
        "musicResponsiveListItemRenderer": {
            "flexColumns": [
                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": title}]}}},
                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": sub_runs}}},
            ],
            "overlay": {
                "musicItemThumbnailOverlayRenderer": {
                    "content": {
                        "musicPlayButtonRenderer": {
                            "playNavigationEndpoint": {
                                "watchEndpoint": {
                                    "videoId": video_id,
                                    "watchEndpointMusicSupportedConfigs": {
                                        "watchEndpointMusicConfig": {"musicVideoType": video_type}
                                    },
                                }
                            }
                        }
                    }
                }
            },
        }
    }


def test_search_audio_evidence_stays_internal_and_is_not_recreated_from_json() -> None:
    from src.server.music_catalog_models import Song

    renderer = _make_search_song_renderer("Audio000001", "Song", "Artist")["musicResponsiveListItemRenderer"]
    parsed = ytmusic_innertube._parse_responsive_list_item(renderer, lambda *_: None)
    assert isinstance(parsed, Song)
    assert parsed._source_audio_type == "MUSIC_VIDEO_TYPE_ATV"
    restored = Song.model_validate(parsed.model_dump())
    assert restored._source_audio_type is None
    video = _make_search_song_renderer("Video000001", "Song", "Artist", video_type="MUSIC_VIDEO_TYPE_OMV")
    assert ytmusic_innertube._parse_responsive_list_item(video["musicResponsiveListItemRenderer"], lambda *_: None) is None


def _wrap_search_songs(items: list[dict]) -> dict:
    return {
        "contents": {
            "tabbedSearchResultsRenderer": {
                "tabs": [
                    {
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [{"musicShelfRenderer": {"contents": items}}]
                                }
                            }
                        }
                    }
                ]
            }
        }
    }


def test_relax_fm_anonymous_omv_majority_resolves_via_verified_audio_search_and_preserves_unavailable(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reproduce live Relax FM pattern: anonymous /next returns rows with 0 counterpart wrappers.

    - Pos 1: "Thinking Out Loud (Official Music Video)" (OMV, 4:57) -> resolves via verified audio search
      to official ATV recording (4:41), skipping redundant per-video /next!
    - Pos 2..11: 10 more OMV tracks -> resolved via verified audio search across paginated calls (budget <= 8/call)
    - Pos 12: legitimate duplicate of Pos 1 (same OMV vid, distinct playlistSetVideoId) -> 0 extra budget!
    - Pos 13: UGC non-music item -> strictly omitted (catalog_mixed_collection_filtered)
    - Pos 14: Short non-music item -> strictly omitted
    - Pos 15: OMV music track with no verifiable ATV (only a cover/acoustic/live or empty search) -> preserved
      at exact position 15 with available=False, synthetic unavail_... ID, unavailable_reason
    - Pos 16..18: pre-existing ATV tracks (e.g. Set Fire to the Rain) -> 0 budget cost, exact order preserved
    """
    from src.server.music_catalog_engine import MusicCatalogEngine, MusicCatalogRegistry

    raw_rows: list[dict] = [
        _make_playlist_row(
            "lp-EO5I60KA",
            "Thinking Out Loud (Official Music Video)",
            "Ed Sheeran",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="4:57",
            set_video_id="set_relax_1",
        )
    ]
    for pos in range(2, 12):
        raw_rows.append(
            _make_playlist_row(
                f"OmvRlx{pos:05d}",
                f"Relax Song {pos} (Official Video)",
                f"Relax Artist {pos}",
                video_type="MUSIC_VIDEO_TYPE_OMV",
                duration_text="4:10",
                set_video_id=f"set_relax_{pos}",
            )
        )
    # Pos 12: legitimate duplicate of Pos 1
    raw_rows.append(
        _make_playlist_row(
            "lp-EO5I60KA",
            "Thinking Out Loud (Official Music Video)",
            "Ed Sheeran",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="4:57",
            set_video_id="set_relax_12_dup",
        )
    )
    # Pos 13 & 14: non-music UGC & Short
    raw_rows.append(
        _make_playlist_row(
            "UgcRlx00013",
            "Relax Vlog Clip",
            "Random Vlogger",
            video_type="MUSIC_VIDEO_TYPE_UGC",
            duration_text="1:45",
            set_video_id="set_relax_13",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "ShtRlx00014",
            "Short Sunset",
            "Shorts Creator",
            video_type="MUSIC_VIDEO_TYPE_SHORT",
            duration_text="0:35",
            set_video_id="set_relax_14",
        )
    )
    # Pos 15: official OMV music track whose search only returns a karaoke/acoustic/cover (no valid ATV)
    raw_rows.append(
        _make_playlist_row(
            "OmvNoAtv015",
            "Rare Acoustic Balladless (Official Video)",
            "Rare Singer",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="3:50",
            set_video_id="set_relax_15",
        )
    )
    # Pos 16..18: pre-existing ATV tracks
    raw_rows.append(
        _make_playlist_row(
            "AtvAdele016",
            "Set Fire to the Rain",
            "Adele",
            video_type="MUSIC_VIDEO_TYPE_ATV",
            duration_text="4:02",
            set_video_id="set_relax_16",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "AtvRlx00017",
            "Someone Like You",
            "Adele",
            video_type="MUSIC_VIDEO_TYPE_ATV",
            duration_text="4:45",
            set_video_id="set_relax_17",
        )
    )
    raw_rows.append(
        _make_playlist_row(
            "AtvRlx00018",
            "Hello",
            "Adele",
            video_type="MUSIC_VIDEO_TYPE_ATV",
            duration_text="4:55",
            set_video_id="set_relax_18",
        )
    )

    next_calls: list[dict] = []
    search_calls: list[str] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Relax FM"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            next_calls.append(dict(body))
            # Anonymous Step A: returns OMV rows with NO counterpart wrappers (next_batch_rows > 0, counterpart_hits == 0)
            return _wrap_next_panel(
                [
                    _make_panel_renderer(
                        "lp-EO5I60KA", "Thinking Out Loud (Official Music Video)", "Ed Sheeran", "MUSIC_VIDEO_TYPE_OMV", "4:57"
                    ),
                    _make_panel_renderer("AtvAdele016", "Set Fire to the Rain", "Adele", "MUSIC_VIDEO_TYPE_ATV", "4:02"),
                ]
            )
        if endpoint == "search":
            q = str(body.get("query") or "")
            search_calls.append(q)
            if "Thinking Out Loud" in q:
                return _wrap_search_songs(
                    [
                        # Acoustic decoy must be rejected
                        _make_search_song_renderer(
                            "AtvDecoy001", "Thinking Out Loud (Acoustic)", "Ed Sheeran", duration_text="4:40"
                        ),
                        # Official ATV album track must be selected
                        _make_search_song_renderer(
                            "AtvEdTol001",
                            "Thinking Out Loud",
                            "Ed Sheeran",
                            duration_text="4:41",
                            album_id="MPREb_ed_x",
                            album_title="x (Deluxe Edition)",
                        ),
                    ]
                )
            if "Rare Acoustic Balladless" in q:
                # Only karaoke & cover ATVs returned -> must reject all and preserve unavailable
                return _wrap_search_songs(
                    [
                        _make_search_song_renderer(
                            "AtvBadKar15", "Rare Acoustic Balladless (Karaoke)", "Rare Singer", duration_text="3:50"
                        ),
                        _make_search_song_renderer(
                            "AtvBadCov15", "Rare Acoustic Balladless (Cover)", "Tribute Band", duration_text="3:50"
                        ),
                    ]
                )
            for pos in range(2, 12):
                if f"Relax Song {pos}" in q:
                    return _wrap_search_songs(
                        [
                            _make_search_song_renderer(
                                f"AtvRlx{pos:05d}",
                                f"Relax Song {pos}",
                                f"Relax Artist {pos}",
                                duration_text="3:58",
                                album_id=f"MPREb_rlx_{pos}",
                                album_title=f"Relax Album {pos}",
                            )
                        ]
                    )
            return _wrap_search_songs([])
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    prov = YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "relax_fm.sqlite3"), enable_live_remote=True)
    reg = MusicCatalogRegistry()
    reg.register(prov)
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    # Page 1: strict budget <= 8 searches, 0 redundant per-video /next calls!
    p1 = asyncio.run(engine.playlist("youtube_music", ctx, "RDCLAK5uy_m6NvYpXUfCq6apREWwehPCDLji5YxnagQ", PageSpec(limit=50)))
    assert len(next_calls) == 1  # ONLY Step A batch /next; skipped redundant per-video /next for OMVs!
    assert len(search_calls) == 8  # Strict ValidationBudget(max_details=8)
    assert p1.data.entries.next_cursor is not None

    collected = list(p1.data.entries.items)
    cursor = p1.data.entries.next_cursor
    last_page = p1
    while cursor is not None:
        searches_before = len(search_calls)
        nxt = asyncio.run(
            engine.playlist(
                "youtube_music",
                ctx,
                "RDCLAK5uy_m6NvYpXUfCq6apREWwehPCDLji5YxnagQ",
                PageSpec(limit=50, cursor=cursor),
            )
        )
        assert (len(search_calls) - searches_before) <= 8
        collected.extend(nxt.data.entries.items)
        cursor = nxt.data.entries.next_cursor
        last_page = nxt

    # Still only 1 /next call total (Step A) and 12 unique search calls (pos 1..11 + pos 15; pos 12 dup = 0 budget!)
    assert len(next_calls) == 1
    assert len(search_calls) == 12
    assert last_page.data.entries.next_cursor is None
    assert [i.code for i in last_page.issues] == ["catalog_mixed_collection_filtered"]

    # Exact positions preserved: 1..12, 15..18 (pos 13 UGC and pos 14 Short omitted)
    assert [e.position for e in collected] == [*range(1, 13), 15, 16, 17, 18]
    by_pos = {e.position: e for e in collected}

    # Pos 1: Thinking Out Loud resolved to verified ATV recording (NOT OMV lp-EO5I60KA)
    assert by_pos[1].song.ref.id == "AtvEdTol001"
    assert by_pos[1].song.available is True
    assert by_pos[1].song.can_stream is True
    assert by_pos[1].song.can_save_offline is True
    assert by_pos[1].song.duration_ms == 281_000

    # Pos 12: legitimate duplicate of Pos 1 preserved with same ATV ID & distinct entry_id
    assert by_pos[12].song.ref.id == "AtvEdTol001"
    assert by_pos[12].entry_id == "set_relax_12_dup"
    assert by_pos[12].entry_id != by_pos[1].entry_id

    # Pos 15: unresolvable OMV preserved at exact position as unavailable music entry
    assert by_pos[15].song.available is False
    assert by_pos[15].song.can_stream is False
    assert by_pos[15].song.can_save_offline is False
    assert by_pos[15].song.can_export is False
    assert by_pos[15].song.duration_ms is None
    assert by_pos[15].song.unavailable_reason == "album_audio_unavailable_only_music_video"
    assert by_pos[15].song.ref.id.startswith("unavail_")
    assert by_pos[15].song.ref.id != "OmvNoAtv015"
    assert by_pos[15].entry_id == "set_relax_15"

    # Pos 16..18: pre-existing ATV tracks preserved
    assert by_pos[16].song.ref.id == "AtvAdele016"
    assert by_pos[17].song.ref.id == "AtvRlx00017"
    assert by_pos[18].song.ref.id == "AtvRlx00018"

    # No OMV or UGC or Short IDs ever leaked into returned song refs
    returned_ids = {e.song.ref.id for e in collected}
    assert returned_ids.isdisjoint({"lp-EO5I60KA", "OmvNoAtv015", "UgcRlx00013", "ShtRlx00014"})


def test_playlist_search_cache_revalidates_duration_and_reuses_valid_duplicate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cached raw search results must be re-validated per entry (duration/edition/artist/album):
    a 360s OMV must NOT reuse a cached 180s ATV (duration_mismatch), while a valid duplicate
    reuses the cached search without issuing an extra network call."""
    raw_rows = [
        _make_playlist_row(
            "OmvGld00001",
            "Golden Hour",
            "JVKE",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="3:00",  # 180_000 ms
            set_video_id="set_cache_1",
        ),
        _make_playlist_row(
            "OmvGld00002",
            "Golden Hour",
            "JVKE",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="6:00",  # 360_000 ms -> ratio 180/360 = 0.50 < 0.55 (duration_mismatch)
            set_video_id="set_cache_2",
        ),
        _make_playlist_row(
            "OmvGld00003",
            "Golden Hour (Official Music Video)",
            "JVKE",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="3:05",  # 185_000 ms -> valid duplicate
            set_video_id="set_cache_3",
        ),
    ]
    search_calls: list[str] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Cache Reval"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            return _wrap_next_panel(
                [_make_panel_renderer("OmvGld00001", "Golden Hour", "JVKE", "MUSIC_VIDEO_TYPE_OMV", "3:00")]
            )
        if endpoint == "search":
            search_calls.append(str(body.get("query") or ""))
            return _wrap_search_songs(
                [
                    _make_search_song_renderer(
                        "AtvGld00180",
                        "Golden Hour",
                        "JVKE",
                        duration_text="3:00",  # 180_000 ms
                        album_id="MPREb_golden",
                        album_title="this is what ____ feels like",
                    )
                ]
            )
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    prov = YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "cache_reval.sqlite3"), enable_live_remote=True)
    reg = MusicCatalogRegistry()
    reg.register(prov)
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    page = asyncio.run(engine.playlist("youtube_music", ctx, "PLcacheReval001", PageSpec(limit=50)))
    items = list(page.data.entries.items)
    assert page.data.entries.next_cursor is None
    assert len(search_calls) == 1  # Single search shared across all 3 rows
    assert [e.position for e in items] == [1, 2, 3]

    # Pos 1 (180s) -> accepted
    assert items[0].song.ref.id == "AtvGld00180"
    assert items[0].song.available is True
    assert items[0].song.can_stream is True

    # Pos 2 (360s) -> MUST be rejected (duration_mismatch) and preserved as unavailable
    assert items[1].song.available is False
    assert items[1].song.can_stream is False
    assert items[1].song.can_save_offline is False
    assert items[1].song.unavailable_reason == "album_audio_unavailable_only_music_video"
    assert items[1].song.ref.id.startswith("unavail_")
    assert items[1].song.ref.id != "AtvGld00180"

    # Pos 3 (185s valid duplicate) -> reuses cached search result and resolves ATV
    assert items[2].song.ref.id == "AtvGld00180"
    assert items[2].song.available is True
    assert items[2].song.can_stream is True


def test_playlist_search_cache_negative_does_not_contaminate_other_version_or_duration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A negative match on a Live edition must not block the Studio edition, and a negative
    duration match on a 360s row must not block a subsequent 180s row sharing the raw results."""
    raw_rows = [
        _make_playlist_row(
            "OmvHtlLiv01",
            "Hotel California (Live) [Official Video]",
            "Eagles",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="7:10",
            set_video_id="set_neg_1",
        ),
        _make_playlist_row(
            "OmvHtlStd02",
            "Hotel California (Official Music Video)",
            "Eagles",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="6:30",
            set_video_id="set_neg_2",
        ),
        _make_playlist_row(
            "OmvEch36003",
            "Echoes",
            "Pink Artist",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="6:00",  # 360_000 ms -> rejects 180s ATV
            set_video_id="set_neg_3",
        ),
        _make_playlist_row(
            "OmvEch18004",
            "Echoes",
            "Pink Artist",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="3:00",  # 180_000 ms -> accepts 180s ATV from raw cache!
            set_video_id="set_neg_4",
        ),
    ]
    search_calls: list[str] = []

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Neg Isolation"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            return _wrap_next_panel(
                [_make_panel_renderer("OmvHtlLiv01", "Hotel California (Live)", "Eagles", "MUSIC_VIDEO_TYPE_OMV", "7:10")]
            )
        if endpoint == "search":
            q = str(body.get("query") or "")
            search_calls.append(q)
            if "Hotel California" in q:
                # Only studio ATV exists (no Live ATV)
                return _wrap_search_songs(
                    [
                        _make_search_song_renderer(
                            "AtvHtlStd02",
                            "Hotel California",
                            "Eagles",
                            duration_text="6:31",
                            album_id="MPREb_hc",
                            album_title="Hotel California",
                        )
                    ]
                )
            if "Echoes" in q:
                return _wrap_search_songs(
                    [
                        _make_search_song_renderer(
                            "AtvEch18004",
                            "Echoes",
                            "Pink Artist",
                            duration_text="3:00",
                            album_id="MPREb_echo",
                            album_title="Echoes Album",
                        )
                    ]
                )
            return _wrap_search_songs([])
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    prov = YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "neg_iso.sqlite3"), enable_live_remote=True)
    reg = MusicCatalogRegistry()
    reg.register(prov)
    engine = MusicCatalogEngine(reg)
    ctx = Ctx(locale="pt-BR", market="BR")

    page = asyncio.run(engine.playlist("youtube_music", ctx, "PLnegIso001", PageSpec(limit=50)))
    items = list(page.data.entries.items)
    assert page.data.entries.next_cursor is None
    # 3 distinct queries: "Hotel California (Live) Eagles", "Hotel California Eagles", "Echoes Pink Artist"
    assert len(search_calls) == 3

    # Pos 1 (Live): rejected because only studio ATV exists
    assert items[0].song.available is False
    assert items[0].song.can_stream is False
    assert items[0].song.unavailable_reason == "album_audio_unavailable_only_music_video"

    # Pos 2 (Studio): NOT contaminated by Pos 1 negative; resolves studio ATV
    assert items[1].song.available is True
    assert items[1].song.can_stream is True
    assert items[1].song.ref.id == "AtvHtlStd02"

    # Pos 3 (Echoes 360s): rejected (duration_mismatch)
    assert items[2].song.available is False
    assert items[2].song.can_stream is False

    # Pos 4 (Echoes 180s): NOT contaminated by Pos 3 negative; reuses raw cache and resolves ATV
    assert items[3].song.available is True
    assert items[3].song.can_stream is True
    assert items[3].song.ref.id == "AtvEch18004"


def test_playlist_search_cache_transient_error_is_not_cached_as_not_found(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A transient search failure must not poison search_results_cache as not-found;
    retried continuation must re-query and resolve the ATV recording."""
    raw_rows = [
        _make_playlist_row(
            "OmvRet00001",
            "Retry Track",
            "Retry Artist",
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_text="3:30",
            set_video_id="set_retry_1",
        ),
    ]
    attempts = {"search": 0}

    async def fake_post(endpoint: str, body: dict, _ctx: Ctx, **_kwargs):
        if endpoint == "browse":
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "Transient Retry"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [{"musicPlaylistShelfRenderer": {"contents": raw_rows}}]
                            }
                        }
                    }
                },
            }
        if endpoint == "next":
            return _wrap_next_panel(
                [_make_panel_renderer("OmvRet00001", "Retry Track", "Retry Artist", "MUSIC_VIDEO_TYPE_OMV", "3:30")]
            )
        if endpoint == "search":
            attempts["search"] += 1
            if attempts["search"] == 1:
                raise RuntimeError("transient upstream 503")
            return _wrap_search_songs(
                [
                    _make_search_song_renderer(
                        "AtvRet00001",
                        "Retry Track",
                        "Retry Artist",
                        duration_text="3:30",
                        album_id="MPREb_retry",
                        album_title="Retry Album",
                    )
                ]
            )
        raise AssertionError(f"Unexpected endpoint {endpoint}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    ctx = Ctx(locale="pt-BR", market="BR")
    session = asyncio.run(
        ytmusic_innertube.open_innertube_playlist_session(ctx, "PLtransient001", lambda *_a: None)
    )
    assert session is not None

    has_pending_1, step_err_1 = asyncio.run(
        ytmusic_innertube.advance_innertube_playlist_session(
            session, ctx, target_accepted_count=50, max_validation_details=8
        )
    )
    assert has_pending_1 is True
    assert step_err_1 is True
    assert session.search_results_cache == {}  # Transient error MUST NOT be cached as not-found
    assert session.diagnostics.unavailable_music_tracks == 0
    assert len(session.accepted_entries) == 0

    has_pending_2, step_err_2 = asyncio.run(
        ytmusic_innertube.advance_innertube_playlist_session(
            session, ctx, target_accepted_count=50, max_validation_details=8
        )
    )
    assert attempts["search"] == 2
    assert has_pending_2 is False
    assert step_err_2 is False
    assert len(session.accepted_entries) == 1
    assert session.accepted_entries[0].song.ref.id == "AtvRet00001"
    assert session.accepted_entries[0].song.available is True
    assert session.accepted_entries[0].song.can_stream is True
