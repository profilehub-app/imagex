"""Unit and contract tests for YouTube Charts Trending / Em alta backend flow."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server.music_catalog_engine import (
    CHARTS_STALE_FALLBACK_MAX_AGE_S,
    CHARTS_TTL_S,
    CatalogNotFoundError,
    CatalogProviderUnavailableError,
    CatalogSafeModeError,
    Ctx,
    MusicCatalogEngine,
    MusicCatalogRegistry,
    PageSpec,
    TrackEvidence,
    classify_track_evidence,
)
from src.server.music_catalog_models import Art, ChartMeta, Credit, Page, Song, SongRef
from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources import ytmusic_innertube
from src.server.music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider


class _FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _dummy_register_art(url: str, role: Any, width: int, height: int) -> Art:
    return Art(
        path=f"/api/music/catalog/v1/youtube_music/art/{abs(hash(url)) % 100000}",
        role=role,
        width=max(1, width),
        height=max(1, height),
    )


def _make_chart_browse_payload(
    *,
    market_label: str,
    shelf_title: str,
    playlists: list[tuple[str, str]],
) -> dict[str, Any]:
    return {
        "contents": {
            "singleColumnBrowseResultsRenderer": {
                "tabs": [
                    {
                        "tabRenderer": {
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [
                                        {
                                            "musicShelfRenderer": {
                                                "subheaders": [
                                                    {
                                                        "musicSideAlignedItemRenderer": {
                                                            "startItems": [
                                                                {
                                                                    "musicSortFilterButtonRenderer": {
                                                                        "title": {
                                                                            "runs": [{"text": market_label}]
                                                                        }
                                                                    }
                                                                }
                                                            ]
                                                        }
                                                    }
                                                ],
                                                "contents": [],
                                            }
                                        },
                                        {
                                            "musicCarouselShelfRenderer": {
                                                "header": {
                                                    "musicCarouselShelfBasicHeaderRenderer": {
                                                        "title": {"runs": [{"text": shelf_title}]}
                                                    }
                                                },
                                                "contents": [
                                                    {
                                                        "musicTwoRowItemRenderer": {
                                                            "title": {"runs": [{"text": title}]},
                                                            "navigationEndpoint": {
                                                                "browseEndpoint": {
                                                                    "browseId": bid,
                                                                    "browseEndpointContextSupportedConfigs": {
                                                                        "browseEndpointContextMusicConfig": {
                                                                            "pageType": "MUSIC_PAGE_TYPE_PLAYLIST"
                                                                        }
                                                                    },
                                                                }
                                                            },
                                                        }
                                                    }
                                                    for bid, title in playlists
                                                ],
                                            }
                                        },
                                    ]
                                }
                            }
                        }
                    }
                ]
            }
        }
    }


def _make_chart_track_row(
    video_id: str,
    title: str,
    artist: str,
    *,
    duration: str = "3:21",
    vtype: str | None = "MUSIC_VIDEO_TYPE_ATV",
    id_source: str = "overlay",
    explicit: bool = False,
) -> dict[str, Any]:
    watch_ep: dict[str, Any] = {
        "watchEndpoint": {
            "videoId": video_id,
            **(
                {
                    "watchEndpointMusicSupportedConfigs": {
                        "watchEndpointMusicConfig": {"musicVideoType": vtype}
                    }
                }
                if vtype is not None
                else {}
            ),
        }
    }
    col0_run: dict[str, Any] = {"text": title}
    if id_source == "col0":
        col0_run["navigationEndpoint"] = watch_ep

    artist_runs: list[dict[str, Any]] = []
    if artist:
        artist_runs.append(
            {
                "text": artist,
                "navigationEndpoint": {
                    "browseEndpoint": {
                        "browseId": f"UC{artist[:6].ljust(6, '0')}1234",
                        "browseEndpointContextSupportedConfigs": {
                            "browseEndpointContextMusicConfig": {
                                "pageType": "MUSIC_PAGE_TYPE_ARTIST"
                            }
                        },
                    }
                },
            }
        )

    rend: dict[str, Any] = {
        "flexColumns": [
            {
                "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {"runs": [col0_run]}
                }
            },
            {
                "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {"runs": artist_runs}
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
        "thumbnail": {
            "musicThumbnailRenderer": {
                "thumbnail": {
                    "thumbnails": [
                        {
                            "url": f"https://lh3.googleusercontent.com/{video_id}=w544-h544-l90-rj",
                            "width": 544,
                            "height": 544,
                        }
                    ]
                }
            }
        },
    }
    if id_source == "overlay":
        rend["overlay"] = {
            "musicItemThumbnailOverlayRenderer": {
                "content": {
                    "musicPlayButtonRenderer": {"playNavigationEndpoint": watch_ep}
                }
            }
        }
    elif id_source == "playlistItemData":
        rend["playlistItemData"] = {"videoId": video_id}

    if explicit:
        rend["badges"] = [
            {"musicInlineBadgeRenderer": {"icon": {"iconType": "MUSIC_EXPLICIT_BADGE"}}}
        ]
    return {"musicResponsiveListItemRenderer": rend}


def _make_playlist_payload(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "contents": {
            "twoColumnBrowseResultsRenderer": {
                "secondaryContents": {
                    "sectionListRenderer": {
                        "contents": [
                            {
                                "musicPlaylistShelfRenderer": {
                                    "contents": rows,
                                }
                            }
                        ]
                    }
                }
            }
        }
    }


def _make_next_counterpart_payload(pairs: list[tuple[str, str, str, str]]) -> dict[str, Any]:
    """Build InnerTube `next` payload pairing (omv_vid, atv_vid, artist, duration)."""
    queue_items: list[dict[str, Any]] = []
    for omv_vid, atv_vid, artist, duration in pairs:
        queue_items.append(
            {
                "playlistPanelVideoWrapperRenderer": {
                    "primaryRenderer": {
                        "playlistPanelVideoRenderer": {
                            "videoId": omv_vid,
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
                            "longBylineText": {
                                "runs": [
                                    {
                                        "text": artist,
                                        "navigationEndpoint": {
                                            "browseEndpoint": {
                                                "browseId": f"UC{artist[:6].ljust(6, '0')}1234",
                                                "browseEndpointContextSupportedConfigs": {
                                                    "browseEndpointContextMusicConfig": {
                                                        "pageType": "MUSIC_PAGE_TYPE_ARTIST"
                                                    }
                                                },
                                            }
                                        },
                                    }
                                ]
                            },
                            "lengthText": {"runs": [{"text": duration}]},
                        }
                    },
                    "counterpart": [
                        {
                            "counterpartRenderer": {
                                "playlistPanelVideoRenderer": {
                                    "videoId": atv_vid,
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
                                    "longBylineText": {
                                        "runs": [
                                            {
                                                "text": artist,
                                                "navigationEndpoint": {
                                                    "browseEndpoint": {
                                                        "browseId": f"UC{artist[:6].ljust(6, '0')}1234",
                                                        "browseEndpointContextSupportedConfigs": {
                                                            "browseEndpointContextMusicConfig": {
                                                                "pageType": "MUSIC_PAGE_TYPE_ARTIST"
                                                            }
                                                        },
                                                    }
                                                },
                                            }
                                        ]
                                    },
                                    "lengthText": {"runs": [{"text": duration}]},
                                }
                            }
                        }
                    ],
                }
            }
        )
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
                                                    "contents": queue_items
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


def _make_provider(tmp_path: Path, *, enable_live_remote: bool = True) -> YoutubeMusicCatalogProvider:
    db_path = tmp_path / "music.db"
    lib = MusicLibrary(db_path)
    return YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=enable_live_remote)


def _make_http_app(
    tmp_path: Path,
    *,
    safe_mode: dict[str, bool],
    registry: MusicCatalogRegistry,
) -> FastAPI:
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path / "music_data",
            None,
            lambda: safe_mode["locked"],
            catalog_registry=registry,
        )
    )
    return app


def test_fetch_innertube_charts_strict_audio_verification_preserves_rank_and_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Mixed chart ranking preserves 1..N order while only unlocking verified ATV audio."""
    trending_bid = "VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg"

    playlist_rows = [
        # Rank 1: Direct ATV with artist credit -> available=True
        _make_chart_track_row("AtvDirect01", "Direct Hit", "Artist One", vtype="MUSIC_VIDEO_TYPE_ATV", explicit=True),
        # Rank 2: OMV with official ATV counterpart via `next` -> available=True, ref.id == AtvNext0002
        _make_chart_track_row("OmvNext0002", "Next Counterpart Hit", "Artist Two", vtype="MUSIC_VIDEO_TYPE_OMV"),
        # Rank 3: OMV with no confirmed counterpart (search returns incompatible remix) -> kept playable as music_video, rank 3
        _make_chart_track_row("OmvOnly0003", "Video Only Hit", "Artist Three", vtype="MUSIC_VIDEO_TYPE_OMV"),
        # Rank 4: vtype=None / uncertain version -> unavailable with chart_audio_version_unconfirmed, rank 4
        _make_chart_track_row("Uncertain04", "Uncertain Track", "Artist Four", id_source="playlistItemData", vtype=None),
        # Rank 5: Short -> skipped without shifting subsequent ranks
        _make_chart_track_row("ShortClip05", "Short Clip", "Artist S", vtype="MUSIC_VIDEO_TYPE_SHORT"),
        # Rank 6: OMV resolved via strict songs search fallback -> available=True, ref.id == AtvSearch06, rank 6
        _make_chart_track_row("OmvSearch06", "Strict Search Hit (Official Video)", "Artist Six", duration="3:20", vtype="MUSIC_VIDEO_TYPE_OMV"),
        # Rank 7: Podcast episode -> skipped without shifting subsequent ranks
        _make_chart_track_row("PodEp000007", "Podcast Ep", "Host P", vtype="MUSIC_VIDEO_TYPE_PODCAST_EPISODE"),
        # Rank 8: Live video -> kept at rank 8, unavailable with chart_audio_version_unconfirmed
        _make_chart_track_row("LiveVid0008", "Live Session", "Artist Eight", vtype="MUSIC_VIDEO_TYPE_LIVE"),
    ]

    async def fake_post(
        endpoint: str,
        body: dict[str, Any],
        ctx: Ctx,
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        assert client is not None
        if endpoint == "browse" and body.get("browseId") == "FEmusic_charts":
            return _make_chart_browse_payload(
                market_label="Brasil",
                shelf_title="Paradas de vídeos",
                playlists=[(trending_bid, "Brasil: 20 vídeos em alta")],
            )
        if endpoint == "browse" and body.get("browseId") == trending_bid:
            return _make_playlist_payload(playlist_rows)
        if endpoint == "next":
            return _make_next_counterpart_payload([("OmvNext0002", "AtvNext0002", "Artist Two", "3:18")])
        raise AssertionError(f"Unexpected InnerTube call: {endpoint} {body}")

    async def fake_search(
        ctx: Ctx,
        query: str,
        filter_name: str,
        limit: int,
        register_art: Any,
        remember_artist: Any = None,
        client: Any = None,
    ) -> list[Song]:
        assert filter_name == "songs"
        low = query.casefold()
        if "video only hit" in low:
            # Incompatible remix/live result must be rejected by strict album_audio_matcher
            bad = Song(
                ref=SongRef(provider="youtube_music", id="RemixBad003"),
                title="Video Only Hit (DJ Club Remix)",
                artists=[Credit(name="Artist Three")],
                duration_ms=201_000,
                available=True,
                can_stream=True,
                can_save_offline=True,
            )
            bad._source_audio_type = "MUSIC_VIDEO_TYPE_ATV"
            return [bad]
        if "strict search hit" in low:
            matched = Song(
                ref=SongRef(provider="youtube_music", id="AtvSearch06"),
                title="Strict Search Hit",
                artists=[Credit(name="Artist Six")],
                duration_ms=200_000,
                available=True,
                can_stream=True,
                can_save_offline=True,
            )
            matched._source_audio_type = "MUSIC_VIDEO_TYPE_ATV"
            return [matched]
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    items, meta = asyncio.run(
        ytmusic_innertube.fetch_innertube_charts(
            Ctx(locale="pt-BR", market="BR"),
            20,
            _dummy_register_art,
        )
    )

    assert meta is not None
    assert meta.chart_id == trending_bid
    songs = [it for it in items if isinstance(it, Song)]
    assert [s.chart_rank for s in songs] == [1, 2, 3, 4, 6, 8]

    # Rank 1: direct ATV
    s1 = songs[0]
    assert s1.ref.id == "AtvDirect01"
    assert s1.available is True
    assert s1.can_stream is True
    assert s1.can_save_offline is True
    assert s1.can_export is False
    assert s1.explicit is True
    assert s1.unavailable_reason is None

    # Rank 2: OMV -> ATV via `next` counterpart (paired for hybrid Music|Video switching)
    s2 = songs[1]
    assert s2.ref.id == "AtvNext0002"
    assert s2.media_kind == "audio"
    assert s2.video_id == "OmvNext0002"
    assert s2.available is True
    assert s2.can_stream is True
    assert s2.can_save_offline is True
    assert s2.can_export is False

    # Rank 3: OMV without confirmed ATV counterpart (remix rejected) -> playable in Charts as music_video
    s3 = songs[2]
    assert s3.chart_rank == 3
    assert s3.ref.id == "OmvOnly0003"
    assert s3.ref.id != "RemixBad003"
    assert s3.media_kind == "music_video"
    assert s3.video_id == "OmvOnly0003"
    assert s3.available is True
    assert s3.can_stream is True
    assert s3.can_save_offline is True
    assert s3.can_export is False
    assert s3.unavailable_reason is None

    # Rank 4: vtype=None / uncertain -> kept in rank 4, non-playable
    s4 = songs[3]
    assert s4.chart_rank == 4
    assert s4.ref.id.startswith("unavail_chart_")
    assert s4.ref.id != "Uncertain04"
    assert s4.available is False
    assert s4.can_stream is False
    assert s4.can_save_offline is False
    assert s4.can_export is False
    assert s4.duration_ms is None
    assert s4.unavailable_reason == "chart_audio_version_unconfirmed"

    # Rank 6: OMV -> ATV via strict search fallback (paired with original video_id)
    s6 = songs[4]
    assert s6.chart_rank == 6
    assert s6.ref.id == "AtvSearch06"
    assert s6.media_kind == "audio"
    assert s6.video_id == "OmvSearch06"
    assert s6.available is True
    assert s6.can_stream is True
    assert s6.can_save_offline is True

    # Rank 8: LIVE video -> kept in rank 8, non-playable
    s8 = songs[5]
    assert s8.chart_rank == 8
    assert s8.ref.id.startswith("unavail_chart_")
    assert s8.available is False
    assert s8.can_stream is False
    assert s8.can_save_offline is False
    assert s8.duration_ms is None
    assert s8.unavailable_reason == "chart_audio_version_unconfirmed"


def test_unavail_chart_id_never_grants_media_access_or_song_playback(
    tmp_path: Path,
) -> None:
    safe_mode = {"locked": False}
    provider = _make_provider(tmp_path, enable_live_remote=True)
    registry = MusicCatalogRegistry()
    registry.register(provider)
    engine = MusicCatalogEngine(registry)

    unavail_id = "unavail_chart_abcdef123456"

    # Direct provider check
    actions = provider.resolve_song_actions(unavail_id)
    assert actions.stream_path is None
    assert actions.offline_path is None
    assert actions.export_path is None
    assert actions.open_at_source is None
    assert actions.playback_provider is None
    assert actions.reason == "song_not_playable"

    # Engine song lookup must reject unavailable chart ID
    with pytest.raises(CatalogNotFoundError):
        asyncio.run(engine.song("youtube_music", Ctx(locale="pt-BR", market="BR"), unavail_id))

    # HTTP endpoints check
    app = _make_http_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    r_actions = client.get(f"/api/music/catalog/v1/youtube_music/songs/{unavail_id}/actions")
    assert r_actions.status_code == 200
    body = r_actions.json()["data"]
    assert body["stream_path"] is None
    assert body["offline_path"] is None
    assert body["export_path"] is None
    assert body["reason"] == "song_not_playable"

    r_song = client.get(f"/api/music/catalog/v1/youtube_music/songs/{unavail_id}")
    assert r_song.status_code == 404


def test_fetch_innertube_charts_market_order_rank_and_locale_parity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, dict[str, Any], Ctx]] = []
    trending_bid = "VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg"
    daily_bid = "VLPL4fGSI1pDJn5kI81J1fYWK5eZRl1zJ5kM"

    playlist_rows = [
        _make_chart_track_row("Track000001", "Hit One", "Artist A", vtype="MUSIC_VIDEO_TYPE_ATV", explicit=True),
        _make_chart_track_row("Short000002", "Short Clip", "Artist S", vtype="MUSIC_VIDEO_TYPE_SHORT"),
        _make_chart_track_row("Track000003", "Hit Three", "Artist B", id_source="col0", vtype="MUSIC_VIDEO_TYPE_ATV"),
        _make_chart_track_row("Track000001", "Hit One Duplicate", "Artist A", vtype="MUSIC_VIDEO_TYPE_ATV"),
        _make_chart_track_row("Podct000005", "Podcast Ep", "Host P", vtype="MUSIC_VIDEO_TYPE_PODCAST_EPISODE"),
        _make_chart_track_row("Track000006", "Hit Six OMV", "Artist C", vtype="MUSIC_VIDEO_TYPE_OMV"),
    ]

    async def fake_post(
        endpoint: str,
        body: dict[str, Any],
        ctx: Ctx,
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        assert client is not None
        calls.append((endpoint, body, ctx))
        if endpoint == "browse" and body.get("browseId") == "FEmusic_charts":
            if ctx.locale == "pt-BR":
                return _make_chart_browse_payload(
                    market_label="Brasil",
                    shelf_title="Paradas de vídeos",
                    playlists=[
                        (daily_bid, "Vídeos de música mais populares do último dia - Brasil"),
                        (trending_bid, "Brasil: 20 vídeos em alta"),
                    ],
                )
            return _make_chart_browse_payload(
                market_label="Brazil",
                shelf_title="Video charts",
                playlists=[
                    (daily_bid, "Daily Top Music Videos - Brazil"),
                    (trending_bid, "Trending 20 Brazil"),
                ],
            )
        if endpoint == "browse" and body.get("browseId") == trending_bid:
            return _make_playlist_payload(playlist_rows)
        if endpoint == "next":
            return {}
        raise AssertionError(f"Unexpected InnerTube call: {endpoint} {body}")

    async def fake_search(*args: Any, **kwargs: Any) -> list[Song]:
        return []

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    monkeypatch.setattr(ytmusic_innertube, "fetch_innertube_search", fake_search)

    items_pt, meta_pt = asyncio.run(
        ytmusic_innertube.fetch_innertube_charts(
            Ctx(locale="pt-BR", market="BR"),
            20,
            _dummy_register_art,
        )
    )
    items_en, meta_en = asyncio.run(
        ytmusic_innertube.fetch_innertube_charts(
            Ctx(locale="en-US", market="BR"),
            20,
            _dummy_register_art,
        )
    )

    # Verify formData.selectedValues = ["BR"] was sent for both locales
    charts_calls = [c for c in calls if c[1].get("browseId") == "FEmusic_charts"]
    assert len(charts_calls) == 2
    assert all(c[1].get("formData") == {"selectedValues": ["BR"]} for c in charts_calls)

    # Same deterministic IDs & chart_rank positions across pt-BR and en-US for market="BR"
    assert [s.ref.id for s in items_pt] == [s.ref.id for s in items_en]
    assert [s.chart_rank for s in items_pt if isinstance(s, Song)] == [1, 3, 6]
    assert [s.chart_rank for s in items_en if isinstance(s, Song)] == [1, 3, 6]
    assert items_pt[0].ref.id == "Track000001"
    assert items_pt[1].ref.id == "Track000003"
    assert items_pt[2].ref.id == "Track000006"
    assert isinstance(items_pt[2], Song)
    assert items_pt[2].media_kind == "music_video"
    assert items_pt[2].video_id == "Track000006"
    assert items_pt[2].available is True

    assert meta_pt == ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id=trending_bid,
        chart_title="Brasil: 20 vídeos em alta",
        market="BR",
        market_label="Brasil",
        cadence="intraday",
    )
    assert meta_en == ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id=trending_bid,
        chart_title="Trending 20 Brazil",
        market="BR",
        market_label="Brazil",
        cadence="intraday",
    )


def test_fetch_innertube_charts_falls_back_to_daily_and_empty_when_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    daily_bid = "VLPL4fGSI1pDJn5kI81J1fYWK5eZRl1zJ5kM"

    async def fake_post_daily(
        endpoint: str,
        body: dict[str, Any],
        ctx: Ctx,
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        if endpoint == "browse" and body.get("browseId") == "FEmusic_charts":
            return _make_chart_browse_payload(
                market_label="Global",
                shelf_title="Video charts",
                playlists=[(daily_bid, "Daily Top Music Videos - Global")],
            )
        if endpoint == "browse":
            return _make_playlist_payload(
                [_make_chart_track_row("DailyHit001", "Global Hit", "Global Artist", vtype="MUSIC_VIDEO_TYPE_ATV")]
            )
        return {}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post_daily)
    items, meta = asyncio.run(
        ytmusic_innertube.fetch_innertube_charts(Ctx(locale="en-US", market="ZZ"), 10, _dummy_register_art)
    )
    assert [s.ref.id for s in items] == ["DailyHit001"]
    assert meta is not None
    assert meta.cadence == "daily"
    assert meta.market == "ZZ"
    assert meta.market_label == "Global"

    async def fake_post_empty(
        endpoint: str,
        body: dict[str, Any],
        ctx: Ctx,
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        return _make_chart_browse_payload(
            market_label="ZZ",
            shelf_title="Top artists",
            playlists=[("VLPLother1234", "Not a video chart")],
        )

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post_empty)
    empty_items, empty_meta = asyncio.run(
        ytmusic_innertube.fetch_innertube_charts(Ctx(locale="en-US", market="ZZ"), 10, _dummy_register_art)
    )
    assert empty_items == []
    assert empty_meta is None


def test_charts_refresh_and_ttl_expiry_return_updated_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = _FakeClock(5000.0)
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)
    engine = MusicCatalogEngine(registry, clock=clock, retry_delay_range=(0.0, 0.0))

    version = {"n": 1}

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        if version["n"] == 1:
            songs = [
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "V1Track0001"}, title="V1 First", chart_rank=1),
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "V1Track0002"}, title="V1 Second", chart_rank=2),
            ]
        elif version["n"] == 2:
            songs = [
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "V2Track0002"}, title="V2 New First", chart_rank=1),
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "V1Track0001"}, title="V1 Moved Down", chart_rank=2),
            ]
        else:
            songs = [
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "V3Track0009"}, title="V3 After TTL", chart_rank=1),
            ]
        meta = ChartMeta(
            source_id="youtube_music_charts",
            source_label="YouTube Charts",
            chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
            chart_title="Brasil: 20 vídeos em alta",
            market=ctx.market,
            market_label="Brasil",
            cadence="intraday",
        )
        return songs[:limit], meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    ctx = Ctx(locale="pt-BR", market="BR")
    page = PageSpec(limit=20)

    r1 = asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert [it.ref.id for it in r1.data.items] == ["V1Track0001", "V1Track0002"]
    assert r1.freshness == "fresh"

    version["n"] = 2
    r1_cached = asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert [it.ref.id for it in r1_cached.data.items] == ["V1Track0001", "V1Track0002"]

    r2 = asyncio.run(engine.collection("youtube_music", ctx, "charts", page, refresh=True))
    assert [it.ref.id for it in r2.data.items] == ["V2Track0002", "V1Track0001"]
    assert r2.freshness == "fresh"

    version["n"] = 3
    clock.advance(CHARTS_TTL_S + 1.0)
    r3 = asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert [it.ref.id for it in r3.data.items] == ["V3Track0009"]
    assert r3.freshness == "fresh"


def test_charts_stale_fallback_up_to_24h_even_on_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = _FakeClock(10000.0)
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)
    engine = MusicCatalogEngine(registry, clock=clock, retry_delay_range=(0.0, 0.0))

    state = {"fail": False}

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        if state["fail"]:
            raise httpx.ConnectTimeout("upstream timeout")
        songs = [
            Song(ref={"provider": "youtube_music", "kind": "song", "id": "StableHit01"}, title="Stable Hit 1", chart_rank=1),
            Song(ref={"provider": "youtube_music", "kind": "song", "id": "StableHit02"}, title="Stable Hit 2", chart_rank=2),
        ]
        meta = ChartMeta(
            source_id="youtube_music_charts",
            source_label="YouTube Charts",
            chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
            chart_title="Brasil: 20 vídeos em alta",
            market=ctx.market,
            market_label="Brasil",
            cadence="intraday",
        )
        return songs[:limit], meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    ctx = Ctx(locale="pt-BR", market="BR")
    page = PageSpec(limit=20)

    initial = asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert initial.freshness == "fresh"
    assert initial.data.chart_meta is not None

    state["fail"] = True
    stale_on_refresh = asyncio.run(engine.collection("youtube_music", ctx, "charts", page, refresh=True))
    assert stale_on_refresh.freshness == "stale"
    assert stale_on_refresh.partial is True
    assert [it.ref.id for it in stale_on_refresh.data.items] == ["StableHit01", "StableHit02"]
    assert stale_on_refresh.data.chart_meta == initial.data.chart_meta
    assert any(i.section == "charts" and i.code == "catalog_provider_unavailable" and i.retryable for i in stale_on_refresh.issues)

    clock.advance(20 * 3600.0)
    stale_after_20h = asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert stale_after_20h.freshness == "stale"
    assert stale_after_20h.partial is True
    assert stale_after_20h.data.chart_meta == initial.data.chart_meta

    clock.advance(CHARTS_STALE_FALLBACK_MAX_AGE_S)
    with pytest.raises(CatalogProviderUnavailableError) as exc_info:
        asyncio.run(engine.collection("youtube_music", ctx, "charts", page))
    assert exc_info.value.status_code == 503


def test_charts_without_cache_returns_503_never_404_or_local_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    safe_mode = {"locked": False}
    provider = _make_provider(tmp_path, enable_live_remote=True)
    registry = MusicCatalogRegistry()
    registry.register(provider)

    async def fake_fetch_fail(*args: Any, **kwargs: Any):
        raise httpx.ReadTimeout("timeout")

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_fail)

    app = _make_http_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    resp = client.get("/api/music/catalog/v1/youtube_music/collections/charts?locale=pt-BR&market=BR&refresh=true")
    assert resp.status_code == 503
    assert resp.json()["detail"] == "catalog_provider_unavailable"

    provider_disabled = _make_provider(tmp_path / "disabled", enable_live_remote=False)
    reg_disabled = MusicCatalogRegistry()
    reg_disabled.register(provider_disabled)
    app_disabled = _make_http_app(tmp_path / "disabled", safe_mode=safe_mode, registry=reg_disabled)
    client_disabled = TestClient(app_disabled, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    resp_disabled = client_disabled.get("/api/music/catalog/v1/youtube_music/collections/charts?market=BR")
    assert resp_disabled.status_code == 503
    assert resp_disabled.json()["detail"] == "catalog_provider_unavailable"


def test_charts_safe_mode_blocks_with_403_and_clears_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    safe_mode = {"locked": False}
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)
    engine = MusicCatalogEngine(registry, safe_mode_check=lambda: safe_mode["locked"])

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        songs = [Song(ref={"provider": "youtube_music", "kind": "song", "id": "SafeTrack01"}, title="Track 1", chart_rank=1)]
        meta = ChartMeta(
            source_id="youtube_music_charts",
            source_label="YouTube Charts",
            chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
            chart_title="Brasil: 20 vídeos em alta",
            market=ctx.market,
            market_label="Brasil",
            cadence="intraday",
        )
        return songs[:limit], meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    ctx = Ctx(locale="pt-BR", market="BR")
    res = asyncio.run(engine.collection("youtube_music", ctx, "charts", PageSpec(limit=20)))
    assert len(res.data.items) == 1
    assert engine.cache.snapshot_count > 0

    safe_mode["locked"] = True
    engine.invalidate_for_safe_mode()
    assert engine.cache.snapshot_count == 0

    with pytest.raises(CatalogSafeModeError) as exc_info:
        asyncio.run(engine.collection("youtube_music", ctx, "charts", PageSpec(limit=20)))
    assert exc_info.value.status_code == 403

    app = _make_http_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    resp = client.get("/api/music/catalog/v1/youtube_music/collections/charts?market=BR")
    assert resp.status_code == 403


def test_charts_pagination_preserves_chart_meta(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)
    engine = MusicCatalogEngine(registry)

    expected_meta = ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
        chart_title="Brasil: 20 vídeos em alta",
        market="BR",
        market_label="Brasil",
        cadence="intraday",
    )

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        songs = [
            Song(
                ref={"provider": "youtube_music", "kind": "song", "id": f"ChartTrk{i:03d}"},
                title=f"Chart Track {i}",
                chart_rank=i,
            )
            for i in range(1, 13)
        ]
        return songs[:limit], expected_meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    ctx = Ctx(locale="pt-BR", market="BR")
    p1 = asyncio.run(engine.collection("youtube_music", ctx, "charts", PageSpec(limit=5)))
    assert len(p1.data.items) == 5
    assert [it.chart_rank for it in p1.data.items if isinstance(it, Song)] == [1, 2, 3, 4, 5]
    assert p1.data.chart_meta == expected_meta
    assert p1.data.next_cursor is not None

    p2 = asyncio.run(
        engine.collection("youtube_music", ctx, "charts", PageSpec(limit=5, cursor=p1.data.next_cursor))
    )
    assert len(p2.data.items) == 5
    assert [it.chart_rank for it in p2.data.items if isinstance(it, Song)] == [6, 7, 8, 9, 10]
    assert p2.data.chart_meta == expected_meta
    assert p2.data.next_cursor is not None

    p3 = asyncio.run(
        engine.collection("youtube_music", ctx, "charts", PageSpec(limit=5, cursor=p2.data.next_cursor))
    )
    assert len(p3.data.items) == 2
    assert [it.chart_rank for it in p3.data.items if isinstance(it, Song)] == [11, 12]
    assert p3.data.chart_meta == expected_meta
    assert p3.data.next_cursor is None


def test_classify_track_evidence_remains_intact() -> None:
    omv_without_counterpart = classify_track_evidence(
        TrackEvidence(item_id="dQw4w9WgXcQ", has_artist_credit=True, video_type="MUSIC_VIDEO_TYPE_OMV")
    )
    assert omv_without_counterpart.publish is False
    assert omv_without_counterpart.reason == "music_video_without_verified_counterpart"

    atv = classify_track_evidence(
        TrackEvidence(item_id="dQw4w9WgXcQ", has_artist_credit=True, video_type="MUSIC_VIDEO_TYPE_ATV")
    )
    assert atv.publish is True
    assert atv.resolved_id == "dQw4w9WgXcQ"


def test_models_omit_chart_fields_when_none_for_backwards_compat() -> None:
    song = Song(ref=SongRef(provider="youtube_music", id="AtvDirect01"), title="Track")
    assert "chart_rank" not in song.model_dump(mode="json")

    page = Page[Song](items=[song], next_cursor=None)
    assert "chart_meta" not in page.model_dump(mode="json")


def test_charts_http_endpoint_serializes_chart_meta_chart_rank_and_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    safe_mode = {"locked": False}
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)

    call_count = {"n": 0}

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        call_count["n"] += 1
        if call_count["n"] == 1:
            songs = [
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "HttpHit0001"}, title="HTTP Hit 1", chart_rank=1),
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "HttpHit0002"}, title="HTTP Hit 2", chart_rank=2),
            ]
        else:
            songs = [
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "HttpHit0002"}, title="HTTP Hit 2", chart_rank=1),
                Song(ref={"provider": "youtube_music", "kind": "song", "id": "HttpHit0001"}, title="HTTP Hit 1", chart_rank=2),
            ]
        meta = ChartMeta(
            source_id="youtube_music_charts",
            source_label="YouTube Charts",
            chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
            chart_title="Brasil: 20 vídeos em alta",
            market=ctx.market,
            market_label="Brasil",
            cadence="intraday",
        )
        return songs[:limit], meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    app = _make_http_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    r1 = client.get("/api/music/catalog/v1/youtube_music/collections/charts?locale=pt-BR&market=BR")
    assert r1.status_code == 200
    b1 = r1.json()
    assert b1["freshness"] == "fresh"
    assert b1["data"]["chart_meta"] == {
        "source_id": "youtube_music_charts",
        "source_label": "YouTube Charts",
        "chart_id": "VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
        "chart_title": "Brasil: 20 vídeos em alta",
        "market": "BR",
        "market_label": "Brasil",
        "cadence": "intraday",
    }
    assert [(it["ref"]["id"], it["chart_rank"]) for it in b1["data"]["items"]] == [
        ("HttpHit0001", 1),
        ("HttpHit0002", 2),
    ]

    r2 = client.get("/api/music/catalog/v1/youtube_music/collections/charts?locale=pt-BR&market=BR&refresh=true")
    assert r2.status_code == 200
    b2 = r2.json()
    assert [(it["ref"]["id"], it["chart_rank"]) for it in b2["data"]["items"]] == [
        ("HttpHit0002", 1),
        ("HttpHit0001", 2),
    ]
    assert call_count["n"] == 2


def test_extract_and_classify_chart_rows_ignores_explicit_null_fields() -> None:
    payload = _make_playlist_payload(
        [
            _make_chart_track_row("ValidTrk001", "First Valid", "Artist 1", vtype="MUSIC_VIDEO_TYPE_ATV"),
            {
                "musicResponsiveListItemRenderer": {
                    "overlay": None,
                    "flexColumns": [
                        {"musicResponsiveListItemFlexColumnRenderer": {"text": None}},
                        {"musicResponsiveListItemFlexColumnRenderer": None},
                    ],
                    "fixedColumns": [
                        {"musicResponsiveListItemFixedColumnRenderer": {"text": None}},
                    ],
                    "playlistItemData": None,
                }
            },
            {
                "musicResponsiveListItemRenderer": {
                    "overlay": None,
                    "flexColumns": [
                        {"musicResponsiveListItemFlexColumnRenderer": None},
                    ],
                }
            },
            _make_chart_track_row("ValidTrk004", "Fourth Valid", "Artist 4", vtype="MUSIC_VIDEO_TYPE_ATV"),
        ]
    )

    rows = ytmusic_innertube._extract_chart_playlist_rows(payload, 20, _dummy_register_art)
    songs = ytmusic_innertube._classify_chart_rows(
        rows,
        chart_id="VLOLAK5uy_test",
        vtype_map={},
        counterpart_map={},
        atv_meta_map={},
    )
    assert [s.ref.id for s in songs] == ["ValidTrk001", "ValidTrk004"]
    assert [s.chart_rank for s in songs] == [1, 4]


def test_charts_http_refresh_returns_200_stale_when_upstream_fails_after_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    safe_mode = {"locked": False}
    provider = _make_provider(tmp_path)
    registry = MusicCatalogRegistry()
    registry.register(provider)

    state = {"fail": False}

    async def fake_fetch_charts(ctx: Ctx, limit: int, register_art: Any, remember_artist: Any = None):
        if state["fail"]:
            raise httpx.ConnectTimeout("transient upstream timeout")
        songs = [
            Song(ref={"provider": "youtube_music", "kind": "song", "id": "StaleHttp01"}, title="Stale HTTP 1", chart_rank=1),
            Song(ref={"provider": "youtube_music", "kind": "song", "id": "StaleHttp02"}, title="Stale HTTP 2", chart_rank=2),
        ]
        meta = ChartMeta(
            source_id="youtube_music_charts",
            source_label="YouTube Charts",
            chart_id="VLOLAK5uy_nxSJNrV0WQ9XbKv_4R9Y98EYwJnZBgkfg",
            chart_title="Brasil: 20 vídeos em alta",
            market=ctx.market,
            market_label="Brasil",
            cadence="intraday",
        )
        return songs[:limit], meta

    monkeypatch.setattr("src.server.music_sources.youtube_music_catalog.fetch_innertube_charts", fake_fetch_charts)

    app = _make_http_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    r1 = client.get("/api/music/catalog/v1/youtube_music/collections/charts?market=BR")
    assert r1.status_code == 200
    b1 = r1.json()
    assert b1["freshness"] == "fresh"
    assert b1["partial"] is False

    state["fail"] = True
    r2 = client.get("/api/music/catalog/v1/youtube_music/collections/charts?market=BR&refresh=true")
    assert r2.status_code == 200
    b2 = r2.json()
    assert b2["freshness"] == "stale"
    assert b2["partial"] is True
    assert b2["data"]["chart_meta"] == b1["data"]["chart_meta"]
    assert [(it["ref"]["id"], it["chart_rank"]) for it in b2["data"]["items"]] == [
        ("StaleHttp01", 1),
        ("StaleHttp02", 2),
    ]
    assert any(
        issue["section"] == "charts"
        and issue["code"] == "catalog_provider_unavailable"
        and issue["retryable"] is True
        for issue in b2["issues"]
    )
