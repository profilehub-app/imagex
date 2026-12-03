"""HTTP router tests for /api/music/imports/* (Phase 6 / F2)."""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_catalog_engine import MusicCatalogEngine, MusicCatalogRegistry
from src.server.music_catalog_router import MusicRouterDeps
from src.server.music_import_router import create_music_import_router
from src.server.music_import_service import MusicImportService
from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources.spotify_import import SpotifySourceNotPublicError


def _make_mounted_app(tmp_path: Path, *, safe_mode: dict[str, bool]) -> FastAPI:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path / "music_data", None, lambda: safe_mode["locked"]))
    return app


def test_import_router_security_guards_and_invalid_url(tmp_path: Path) -> None:
    safe_mode = {"locked": False}
    app = _make_mounted_app(tmp_path, safe_mode=safe_mode)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # Missing Origin on mutating POST -> 403 local_origin_required
    r_no_orig = client.post("/api/music/imports/preview", json={"url": "https://example.com"})
    assert r_no_orig.status_code == 403
    assert r_no_orig.json()["detail"] == "local_origin_required"

    # Invalid URL -> 422
    r_bad = client.post(
        "/api/music/imports/preview",
        json={"url": "https://evil.example/not-music"},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert r_bad.status_code == 422

    # Safe Mode -> 403 music_unclassified_in_safe_mode
    safe_mode["locked"] = True
    r_safe = client.post(
        "/api/music/imports/preview",
        json={"url": "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert r_safe.status_code == 403
    assert r_safe.json()["detail"] == "music_unclassified_in_safe_mode"


def test_import_router_end_to_end_202_409_resume_cancel(tmp_path: Path) -> None:
    lib_path = tmp_path / "music_data" / "catalogue.sqlite3"
    lib_factory = lambda: MusicLibrary(lib_path)

    def _fake_sp(url: str):
        if "PRIVATE" in url:
            raise SpotifySourceNotPublicError("source_not_public")
        return {
            "provider": "spotify",
            "entity_kind": "playlist",
            "entity_id": "37i9dQZF1DXcBWIGoYBM5M",
            "title": "Public Pop",
            "total_hint": 2,
            "access": "public",
            "enumeration_complete": True,
            "items": [
                {"origin_entry_id": "sp1", "position": 1, "kind": "song", "title": "Song 1", "artists": ["A"], "duration_ms": 200000},
                {"origin_entry_id": "sp2", "position": 2, "kind": "unavailable", "title": "", "artists": [], "duration_ms": None},
            ],
        }

    svc = MusicImportService(lib_factory, spotify_fetch_fn=_fake_sp)
    deps = MusicRouterDeps(
        data=tmp_path / "music_data",
        ffprobe=None,
        safe_mode_enabled=lambda: False,
        guard=lambda req: None,
        is_loopback_request=lambda req: True,
        owner_scope_for_request=lambda req: "loopback:dev1",
        library=lib_factory,
        engine=MusicCatalogEngine(MusicCatalogRegistry()),
        save_youtube_offline_by_id=lambda *a, **kw: None,  # type: ignore[return-value]
        export_local_track_by_id=lambda *a, **kw: None,  # type: ignore[return-value]
    )

    app = FastAPI()
    app.include_router(create_music_import_router(deps, svc), prefix="/api/music")
    client = TestClient(app, base_url="http://127.0.0.1")

    # Private list -> 403 source_not_public
    r_priv = client.post(
        "/api/music/imports/preview",
        json={"url": "https://open.spotify.com/playlist/PRIVATE000000000000001"},
    )
    assert r_priv.status_code == 403
    assert r_priv.json()["detail"] == "source_not_public"

    # Public preview -> 200
    r_prv = client.post(
        "/api/music/imports/preview",
        json={"url": "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"},
    )
    assert r_prv.status_code == 200
    prv_id = r_prv.json()["preview_id"]

    # Start -> 202
    r_start = client.post(
        "/api/music/imports",
        json={"preview_id": prv_id, "request_id": "req_e2e_1"},
    )
    assert r_start.status_code == 202
    job_id = r_start.json()["job_id"]

    # Get job -> 200
    r_job = client.get(f"/api/music/imports/{job_id}")
    assert r_job.status_code == 200
    body = r_job.json()
    assert body["seen"] == 2
    assert body["unavailable"] == 1

    # Patch with wrong expected_revision -> 409
    e1 = body["items"][0]["entry_id"]
    r_409 = client.patch(
        f"/api/music/imports/{job_id}/entries/{e1}",
        json={"selected_ref": None, "expected_revision": 99},
    )
    assert r_409.status_code == 409

    # Resume & Cancel are idempotent 200
    assert client.post(f"/api/music/imports/{job_id}/resume").status_code == 200
    assert client.post(f"/api/music/imports/{job_id}/cancel").status_code == 200
