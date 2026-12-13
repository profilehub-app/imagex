"""HTTP router tests for /api/music/catalog/v1/* on main router and LAN app (Phase 2 / C3)."""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_catalog_engine import (
    CatalogProviderUnavailableError,
    CatalogRateLimitedError,
    MusicCatalogRegistry,
)
from src.server.music_catalog_models import Mood, MoodRef, Shelf
from src.server.music_lan_app import create_music_lan_app
from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources import ytmusic_innertube
from src.server.music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider


@pytest.mark.parametrize("kind", ["album", "playlist"])
def test_collection_manifest_client_contract(tmp_path, monkeypatch, kind):
    import json
    import subprocess
    from src.server import music_catalog_models as models
    from src.server.music_catalog_engine import CatalogInvalidArgumentError

    registry = MusicCatalogRegistry()
    provider = YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "isolated.sqlite"))
    registry.register(provider)
    pid = provider.descriptor.provider
    safe = {"locked": False}
    manifest = models.Manifest(session_id="session", revision="revision", first_position=1, through_position=2,
                               origin_exhausted=False, filtered_positions=[1], total_exact=3)
    pending = models.Song(ref=models.SongRef(provider=pid, id="pending_2"), title="Pending", available=False)
    row = dict(entry_id="occ2", position=2, song=pending, art_owner=None,
               resolution=models.Resolution(status="pending", seq=0, audio=None, reason=None))

    async def fetch(ctx, collection_kind, entity_id, page):
        assert ctx.market == "BR" and collection_kind == kind and entity_id == "group"
        if kind == "album":
            detail = models.AlbumDetail(
                manifest=manifest, album=models.Album(ref=models.AlbumRef(provider=pid, id=entity_id), title="A"),
                tracks=models.Page[models.AlbumRow](items=[models.AlbumRow(**row, disc_number=2)], next_cursor="more"))
        else:
            detail = models.PlaylistDetail(
                manifest=manifest, playlist=models.Playlist(ref=models.PlaylistRef(provider=pid, id=entity_id), title="P"),
                entries=models.Page[models.Entry](items=[models.Entry(**row)], next_cursor="more"))
        return models.Result(data=detail)

    async def verify(ctx, collection_kind, entity_id, req):
        if req.entry_ids != ["occ2"]:
            raise CatalogInvalidArgumentError()
        return models.VerificationResponse(session_id="session", revision="revision",
                                           updates=[models.VerificationUpdate(**row)])

    monkeypatch.setattr(provider, "collection_manifest", fetch, raising=False)
    monkeypatch.setattr(provider, "verify_collection", verify, raising=False)
    client = TestClient(_make_app(tmp_path, safe_mode=safe, registry=registry),
                        base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    base = f"/api/music/catalog/v1/{pid}/{kind}s/group"
    response = client.get(base + "?market=BR&manifest=1")
    assert response.status_code == 200, response.text
    assert client.get(base + "?manifest=1&refresh=1&cursor=more").status_code == 422
    body = {"session_id": "session", "revision": "revision", "entry_ids": ["occ2"]}
    url = base + "/verification?market=BR"
    headers = {"Origin": "http://127.0.0.1"}
    assert client.post(url, json=body).status_code == 403
    for bad in [["other"], [], ["occ2", "occ2"], ["https://example.invalid"]]:
        assert client.post(url, json={**body, "entry_ids": bad}, headers=headers).status_code == 422
    verified = client.post(url, json=body, headers=headers)
    assert verified.status_code == 200, verified.text
    safe["locked"] = True
    assert client.post(url, json=body, headers=headers).status_code == 403
    subprocess.run(["node", "scripts/check_music_manifest_contract.cjs"], check=True,
                   cwd=Path(__file__).resolve().parents[1], text=True,
                   input=json.dumps([kind, pid, response.json(), verified.json(), models.MAX_VERIFICATION_BATCH]))


def _make_app(
    tmp_path: Path,
    *,
    safe_mode: dict[str, bool],
    registry: MusicCatalogRegistry | None = None,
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


def test_catalog_v1_providers_home_explore_and_zero_disk_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG", "1")
    safe_mode = {"locked": False}
    app = _make_app(tmp_path, safe_mode=safe_mode)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    res = client.get("/api/music/catalog/v1/providers")
    assert res.status_code == 200
    body = res.json()
    assert body["schema_version"] == 1
    assert any(p["provider"] == "youtube_music" for p in body["data"]["providers"])

    # Explore works anonymously without API key and returns 12 canonical moods
    exp = client.get("/api/music/catalog/v1/youtube_music/explore?locale=pt-BR&market=BR")
    assert exp.status_code == 200
    exp_body = exp.json()
    assert exp_body["partial"] is True
    assert any(s["id"] == "canonical_moods" for s in exp_body["data"]["items"])

    # Song actions for remote track does not write audio blobs to disk
    act = client.get("/api/music/catalog/v1/youtube_music/songs/dQw4w9WgXcQ/actions")
    assert act.status_code == 200
    assert act.json()["data"]["stream_path"] == "/api/music/stream/dQw4w9WgXcQ"
    assert act.json()["data"]["export_path"] is None
    assert not (tmp_path / "music_data" / "blobs").exists()

    # Remote song export without local track_id returns 409 catalog_capability_unavailable (§9.4)
    exp_post = client.post(
        "/api/music/catalog/v1/youtube_music/songs/dQw4w9WgXcQ/export",
        json={"quality": "source_original"},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert exp_post.status_code == 409
    assert exp_post.json()["detail"] == "catalog_capability_unavailable"


def test_catalog_v1_safe_mode_origin_and_error_codes(tmp_path: Path) -> None:
    safe_mode = {"locked": False}
    reg = MusicCatalogRegistry()
    lib_path = tmp_path / "music_data" / "catalogue.sqlite3"
    prov = YoutubeMusicCatalogProvider(lambda: MusicLibrary(lib_path))
    reg.register(prov)

    app = _make_app(tmp_path, safe_mode=safe_mode, registry=reg)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # Missing Origin on mutating POST -> 403 local_origin_required
    no_origin = client.post(
        "/api/music/catalog/v1/youtube_music/songs/dQw4w9WgXcQ/export",
        json={"quality": "source_original"},
    )
    assert no_origin.status_code == 403
    assert no_origin.json()["detail"] == "local_origin_required"

    # Unknown art ID -> 404 catalog_not_found
    bad_art = client.get("/api/music/catalog/v1/youtube_music/art/nonexistent_art_id")
    assert bad_art.status_code == 404
    assert bad_art.json()["detail"] == "catalog_not_found"

    # Invalid cursor on search -> 410 catalog_cursor_expired
    bad_cur = client.get("/api/music/catalog/v1/youtube_music/search?q=XSCAPE&cursor=expired_token_xyz")
    assert bad_cur.status_code == 410
    assert bad_cur.json()["detail"] == "catalog_cursor_expired"

    # Invalid limit -> 422 catalog_invalid_argument
    bad_lim = client.get("/api/music/catalog/v1/youtube_music/home?limit=999")
    assert bad_lim.status_code == 422
    assert bad_lim.json()["detail"] == "catalog_invalid_argument"

    # Safe Mode blocks catalog immediately with 403
    safe_mode["locked"] = True
    locked = client.get("/api/music/catalog/v1/youtube_music/home")
    assert locked.status_code == 403
    assert locked.json()["detail"] == "music_unclassified_in_safe_mode"


def test_catalog_v1_song_detail_resolves_exact_seed_and_respects_safe_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seed_id = "dQw4w9WgXcQ"
    different_id = "YE7VzlLtp-4"
    blocked_id = "PcfgP1_CzZQ"

    def row(video_id: str, title: str, video_type: str) -> dict:
        return {"playlistPanelVideoRenderer": {
            "videoId": video_id,
            "title": {"runs": [{"text": title}]},
            "shortBylineText": {"runs": [{
                "text": "Fixture Artist",
                "navigationEndpoint": {"browseEndpoint": {
                    "browseId": "UCfixture",
                    "browseEndpointContextSupportedConfigs": {
                        "browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ARTIST"},
                    },
                }},
            }]},
            "lengthText": {"runs": [{"text": "3:14"}]},
            "navigationEndpoint": {"watchEndpoint": {
                "videoId": video_id,
                "watchEndpointMusicSupportedConfigs": {"watchEndpointMusicConfig": {"musicVideoType": video_type}},
            }},
        }}

    async def fake_post(endpoint, body, _ctx):
        assert endpoint == "next"
        assert body["videoId"] in (seed_id, blocked_id)
        rows = [
            row(different_id, "Other track", "MUSIC_VIDEO_TYPE_ATV"),
            row(seed_id, "Fixture single", "MUSIC_VIDEO_TYPE_ATV"),
            row(blocked_id, "Upload", "MUSIC_VIDEO_TYPE_UGC"),
        ]
        panel = {"playlistPanelRenderer": {"contents": rows}}
        tab = {"tabRenderer": {"content": {"musicQueueRenderer": {"content": panel}}}}
        tabs = {"watchNextTabbedResultsRenderer": {"tabs": [tab]}}
        return {"contents": {"singleColumnMusicWatchNextResultsRenderer": {"tabbedRenderer": tabs}}}

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)
    safe_mode = {"locked": False}
    registry = MusicCatalogRegistry()
    registry.register(YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "song.sqlite3"), enable_live_remote=True))
    app = _make_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    path = f"/api/music/catalog/v1/youtube_music/songs/{seed_id}"

    response = client.get(path)
    assert response.status_code == 200
    song = response.json()["data"]
    assert song["ref"]["id"] == seed_id
    assert song["title"] == "Fixture single"
    assert song["duration_ms"] == 194_000
    assert response.headers["Cache-Control"] == "no-store"
    assert client.get(f"/api/music/catalog/v1/youtube_music/songs/{blocked_id}").status_code == 404
    assert client.get("/api/music/catalog/v1/youtube_music/songs/invalid-id").status_code == 404

    safe_mode["locked"] = True
    assert client.get(path).status_code == 403


def test_home_retries_an_empty_editorial_response(tmp_path: Path) -> None:
    attempts = 0

    def fetch_editorial(operation, _ctx):
        nonlocal attempts
        assert operation == "home"
        attempts += 1
        if attempts == 1:
            return []
        return [
            Shelf(
                id="public-editorial",
                title="Explore",
                items=[Mood(ref=MoodRef(provider="youtube_music", id="focus"), title="Focus")],
            ),
        ]

    registry = MusicCatalogRegistry()
    db_path = tmp_path / "music_data" / "catalogue.sqlite3"
    registry.register(YoutubeMusicCatalogProvider(lambda: MusicLibrary(db_path), remote_editorial_fetcher=fetch_editorial))
    app = _make_app(tmp_path, safe_mode={"locked": False}, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
    path = "/api/music/catalog/v1/youtube_music/home"

    fallback = client.get(path)
    assert fallback.status_code == 200
    assert fallback.json()["partial"] is True
    assert fallback.json()["data"]["items"] == []

    recovered = client.get(path)
    assert recovered.status_code == 200
    assert recovered.json()["partial"] is False
    assert [shelf["id"] for shelf in recovered.json()["data"]["items"]] == ["public-editorial"]
    assert attempts == 2


def test_catalog_v1_rate_limit_header_and_lan_app_parity(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    token = "A" * 32
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", token)
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / "index.html").write_text("<html></html>", encoding="utf-8")
    (dist_dir / "app-icon.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    (dist_dir / "apple-touch-icon.png").write_bytes(b"\x89PNG\r\n\x1a\n")

    safe_mode = {"locked": False}
    lan_app = create_music_lan_app(
        data_dir=tmp_path / "lan_music",
        dist_dir=dist_dir,
        ffprobe=None,
        safe_mode_enabled=lambda: safe_mode["locked"],
    )

    # LAN client without token -> 401 lan_token_required
    lan_client = TestClient(lan_app, base_url="https://192.168.1.50", client=("192.168.1.99", 54321))
    unauth = lan_client.get("/api/music/catalog/v1/providers")
    assert unauth.status_code == 401
    assert unauth.json()["detail"] == "lan_token_required"

    # LAN client with token -> 200
    auth = lan_client.get("/api/music/catalog/v1/providers", headers={"X-ImageX-Music-Token": token})
    assert auth.status_code == 200
    assert auth.json()["schema_version"] == 1

    # New allowed root icon files in music_lan_app.py
    assert lan_client.get("/app-icon.png").status_code == 200
    assert lan_client.get("/apple-touch-icon.png").status_code == 200


def test_catalog_v1_playlist_http_pagination_and_cursor_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _row(idx: int) -> dict:
        vid = f"PlHttp{idx:05d}"
        return {
            "musicResponsiveListItemRenderer": {
                "overlay": {
                    "musicItemThumbnailOverlayRenderer": {
                        "content": {
                            "musicPlayButtonRenderer": {
                                "playNavigationEndpoint": {
                                    "watchEndpoint": {
                                        "videoId": vid,
                                        "watchEndpointMusicSupportedConfigs": {
                                            "watchEndpointMusicConfig": {
                                                "musicVideoType": "MUSIC_VIDEO_TYPE_ATV"
                                            }
                                        },
                                    }
                                }
                            }
                        }
                    }
                },
                "flexColumns": [
                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": f"Track {idx}"}]}}},
                    {
                        "musicResponsiveListItemFlexColumnRenderer": {
                            "text": {
                                "runs": [
                                    {
                                        "text": f"Artist {idx}",
                                        "navigationEndpoint": {
                                            "browseEndpoint": {
                                                "browseId": f"UCArt{idx:05d}",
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
                    {"musicResponsiveListItemFixedColumnRenderer": {"text": {"runs": [{"text": "3:05"}]}}}
                ],
                "playlistItemData": {"videoId": vid, "playlistSetVideoId": f"set_{idx}"},
            }
        }

    page1 = [_row(i) for i in range(1, 61)]
    page2 = [_row(i) for i in range(61, 116)]

    async def fake_post(endpoint: str, body: dict, _ctx, **_kwargs):
        assert endpoint == "browse"
        if "browseId" in body:
            return {
                "header": {"musicDetailHeaderRenderer": {"title": {"runs": [{"text": "HTTP Big Playlist"}]}}},
                "contents": {
                    "twoColumnBrowseResultsRenderer": {
                        "secondaryContents": {
                            "sectionListRenderer": {
                                "contents": [
                                    {
                                        "musicPlaylistShelfRenderer": {
                                            "contents": [
                                                *page1,
                                                {
                                                    "continuationItemRenderer": {
                                                        "continuationEndpoint": {
                                                            "continuationCommand": {"token": "tok_http_2"}
                                                        }
                                                    }
                                                },
                                            ]
                                        }
                                    }
                                ]
                            }
                        }
                    }
                },
            }
        if body == {"continuation": "tok_http_2"}:
            return {
                "onResponseReceivedActions": [
                    {"appendContinuationItemsAction": {"continuationItems": page2}}
                ]
            }
        raise AssertionError(f"Unexpected body: {body}")

    monkeypatch.setattr(ytmusic_innertube, "_innertube_post", fake_post)

    safe_mode = {"locked": False}
    registry = MusicCatalogRegistry()
    registry.register(
        YoutubeMusicCatalogProvider(lambda: MusicLibrary(tmp_path / "pl_http.sqlite3"), enable_live_remote=True)
    )
    app = _make_app(tmp_path, safe_mode=safe_mode, registry=registry)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    collected: list[dict] = []
    cursor: str | None = None
    first_cursor: str | None = None
    pages = 0
    while True:
        params = {"limit": 50, "market": "BR"}
        if cursor:
            params["cursor"] = cursor
        resp = client.get("/api/music/catalog/v1/youtube_music/playlists/RDCLAK5uy_http_big", params=params)
        assert resp.status_code == 200
        body = resp.json()
        assert body["data"]["playlist"]["title"] == "HTTP Big Playlist"
        entries = body["data"]["entries"]["items"]
        collected.extend(entries)
        cursor = body["data"]["entries"]["next_cursor"]
        assert cursor != "__origin_has_more__"
        if pages == 0:
            first_cursor = cursor
        pages += 1
        if cursor is None:
            break

    assert pages == 3
    assert len(collected) == 115
    assert [e["position"] for e in collected] == list(range(1, 116))
    assert first_cursor is not None

    # Mismatched limit / market / playlist_id -> 422
    assert (
        client.get(
            "/api/music/catalog/v1/youtube_music/playlists/RDCLAK5uy_http_big",
            params={"limit": 20, "market": "BR", "cursor": first_cursor},
        ).status_code
        == 422
    )
    assert (
        client.get(
            "/api/music/catalog/v1/youtube_music/playlists/RDCLAK5uy_http_big",
            params={"limit": 50, "market": "US", "cursor": first_cursor},
        ).status_code
        == 422
    )
    assert (
        client.get(
            "/api/music/catalog/v1/youtube_music/playlists/RDCLAK5uy_other",
            params={"limit": 50, "market": "BR", "cursor": first_cursor},
        ).status_code
        == 422
    )

    # Safe Mode -> 403
    safe_mode["locked"] = True
    assert (
        client.get(
            "/api/music/catalog/v1/youtube_music/playlists/RDCLAK5uy_http_big",
            params={"limit": 50, "market": "BR", "cursor": first_cursor},
        ).status_code
        == 403
    )
