"""Tests for IMAGEX Studio real-time preview endpoints (`/media` Range 206, `/thumbnail`, display_name)."""
from __future__ import annotations

import subprocess
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.studio.media_ingest import resolve_ffmpeg_bin
from src.server.studio.routes import studio_router
from src.server.studio.studio_db import init_studio_db, open_studio_connection


def _build_test_app(tmp_path: Path) -> FastAPI:
    app = FastAPI()
    db_path = tmp_path / "studio.db"
    init_studio_db(db_path)
    app.state.studio_db_path = db_path
    app.state.studio_base_dir = tmp_path
    app.include_router(studio_router)

    conn = open_studio_connection(db_path)
    try:
        conn.execute(
            """
            INSERT INTO studio_projects (
                id, title, width, height, fps_num, fps_den, aspect_ratio,
                duration_us, safe_mode_tag, thumbnail_path, project_json,
                revision, created_at, updated_at, deleted_at
            ) VALUES ('proj_preview', 'Preview Test', 1920, 1080, 30, 1, '16:9', 0, 'standard', NULL, '{}', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
            """
        )
        conn.commit()
    finally:
        conn.close()
    return app


def _make_tiny_mp4(out_path: Path) -> None:
    ffmpeg = resolve_ffmpeg_bin()
    proc = subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=320x180:d=1.2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(out_path),
        ],
        capture_output=True,
        check=False,
        timeout=20,
    )
    assert proc.returncode == 0, f"ffmpeg failed: {proc.stderr.decode(errors='ignore')}"


def test_asset_media_range_206_and_thumbnail_and_display_name(tmp_path: Path) -> None:
    app = _build_test_app(tmp_path)
    client = TestClient(app)

    mp4_file = tmp_path / "upl_999abc.mp4"
    _make_tiny_mp4(mp4_file)

    imp = client.post(
        "/api/studio/assets/import",
        json={
            "project_id": "proj_preview",
            "file_path": str(mp4_file),
            "source_kind": "local_upload",
            "source_ref": "Meu_Video_Real.mp4",
        },
    )
    assert imp.status_code == 201, imp.text
    asset = imp.json()["asset"]
    asset_id = asset["id"]
    assert asset["original_filename"] == "Meu_Video_Real.mp4"
    assert asset["display_name"] == "Meu_Video_Real.mp4"
    assert asset["media_url"] == f"/api/studio/assets/{asset_id}/media"
    assert asset["thumbnail_url"] == f"/api/studio/assets/{asset_id}/thumbnail"

    # GET /assets returns enriched display_name
    listing = client.get("/api/studio/assets", params={"project_id": "proj_preview"})
    assert listing.status_code == 200
    listed = listing.json()["assets"]
    assert len(listed) == 1
    assert listed[0]["display_name"] == "Meu_Video_Real.mp4"

    # GET /assets/{id}/media full 200
    full = client.get(f"/api/studio/assets/{asset_id}/media")
    assert full.status_code == 200
    assert full.headers["content-type"].startswith("video/mp4")
    assert full.headers.get("accept-ranges") == "bytes"
    assert len(full.content) == mp4_file.stat().st_size

    # GET /assets/{id}/media Range 206
    partial = client.get(
        f"/api/studio/assets/{asset_id}/media",
        headers={"Range": "bytes=0-255"},
    )
    assert partial.status_code == 206
    assert partial.headers["content-range"].startswith("bytes 0-255/")
    assert len(partial.content) == 256

    # GET /assets/{id}/thumbnail real JPEG via FFmpeg
    thumb = client.get(f"/api/studio/assets/{asset_id}/thumbnail")
    assert thumb.status_code == 200
    assert thumb.headers["content-type"].startswith("image/jpeg")
    assert thumb.content[:3] == b"\xff\xd8\xff"
