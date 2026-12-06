"""Tests for opt-in private-LAN pairing (mobile PWA A8) and automatic release/cover context on export."""
from io import BytesIO
from pathlib import Path
import shutil
import subprocess
from time import time

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import (
    MusicCoverArt,
    MusicRecording,
    MusicReleaseEdition,
    MusicReleaseTrack,
)
from src.server.music_router import create_music_router
from src.server.music_sources.cover_guard import validate_cover_bytes
from src.server.music_sources.local import LocalMusicImport
from src.server.music_sources.tagger import read_embedded_tags

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
VALID_TOKEN = "imagex-lan-test-token-0123456789abcdef"


def _make_cover_jpeg() -> bytes:
    img = Image.new("RGB", (600, 600), (175, 125, 70))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def test_lan_access_remains_404_by_default_and_for_short_tokens(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, ffprobe=None, safe_mode_enabled=lambda: False))

    lan_client = TestClient(app, base_url="http://192.168.1.10:61084", client=("192.168.1.50", 51000))
    assert lan_client.get("/api/music/catalog").status_code == 404

    # Short weak token (<24 chars) is ignored -> stays 404
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", "too-short")
    assert lan_client.get("/api/music/catalog").status_code == 404


def test_lan_opt_in_pairing_blocks_public_ips_proxies_unauth_and_safe_mode(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", VALID_TOKEN)
    safe_mode = {"enabled": False}
    app = FastAPI()
    app.include_router(
        create_music_router(tmp_path, ffprobe=None, safe_mode_enabled=lambda: safe_mode["enabled"])
    )

    # 1. Public IP MUST still get 404 even with valid token
    public_client = TestClient(app, base_url="http://192.168.1.10:61084", client=("8.8.8.8", 51000))
    assert public_client.get(
        "/api/music/catalog",
        headers={"X-ImageX-Music-Token": VALID_TOKEN},
    ).status_code == 404

    # 2. Proxy headers MUST still get 404
    lan_client = TestClient(app, base_url="http://192.168.1.10:61084", client=("192.168.1.50", 51000))
    assert lan_client.get(
        "/api/music/catalog",
        headers={"X-ImageX-Music-Token": VALID_TOKEN, "X-Forwarded-For": "192.168.1.50"},
    ).status_code == 404

    # 3. Private LAN IP without token -> 401
    assert lan_client.get("/api/music/catalog").status_code == 401

    # 4. Private LAN IP with wrong token -> 401
    assert lan_client.get(
        "/api/music/catalog",
        headers={"X-ImageX-Music-Token": "wrong-token-0123456789abcdef"},
    ).status_code == 401

    # 5. Pair via POST /api/music/lan/pair (requires same-origin) -> sets HttpOnly cookie
    origin = {"Origin": "http://192.168.1.10:61084"}
    assert lan_client.post("/api/music/lan/pair", json={"token": VALID_TOKEN}).status_code == 403
    pair_res = lan_client.post("/api/music/lan/pair", json={"token": VALID_TOKEN}, headers=origin)
    assert pair_res.status_code == 200
    assert pair_res.json() == {"paired": True}
    cookie_header = pair_res.headers["set-cookie"].lower()
    assert "httponly" in cookie_header
    assert "max-age=34560000" in cookie_header
    assert "secure" not in cookie_header

    # 6. Opening the app upgrades a still-valid cookie from the previous eight-hour session.
    old_cookie = next(iter(lan_client.cookies.jar))
    old_cookie.expires = int(time()) + 8 * 60 * 60
    cat_res = lan_client.get("/api/music/catalog")
    assert cat_res.status_code == 200
    assert "max-age=34560000" in cat_res.headers["set-cookie"].lower()
    renewed_cookie = next(iter(lan_client.cookies.jar))
    assert renewed_cookie.expires > int(time()) + 399 * 24 * 60 * 60

    # A headless client using the explicit token does not receive a browser session.
    header_client = TestClient(app, base_url="http://192.168.1.10:61084", client=("192.168.1.50", 51001))
    header_res = header_client.get("/api/music/catalog", headers={"X-ImageX-Music-Token": VALID_TOKEN})
    assert header_res.status_code == 200
    assert "set-cookie" not in header_res.headers

    # 7. Safe Mode STILL blocks paired LAN client with 403
    safe_mode["enabled"] = True
    locked = lan_client.get("/api/music/catalog")
    assert locked.status_code == 403
    assert "set-cookie" not in locked.headers

    # 8. Unpair clears cookie -> back to 401
    safe_mode["enabled"] = False
    assert lan_client.post("/api/music/lan/unpair", headers=origin).status_code == 200
    assert lan_client.get("/api/music/catalog").status_code == 401


def test_desktop_music_works_without_setup_and_remembers_lan_pairing(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    base_url = "http://192.168.1.10:8100"
    origin = {"Origin": base_url}

    def app():
        instance = FastAPI()
        instance.include_router(create_music_router(tmp_path, None, lambda: False, desktop_host=True))
        return instance

    instance = app()
    desktop = TestClient(instance, base_url=base_url, client=("192.168.1.10", 51000))
    phone = TestClient(instance, base_url=base_url, client=("192.168.1.50", 51001))
    assert desktop.get("/api/music/metadata/releases").status_code == 200
    anonymous = phone.get("/api/music/metadata/releases")
    assert anonymous.status_code == 200 and "set-cookie" not in anonymous.headers
    assert not (tmp_path / "lan-pairing-token").exists()
    assert desktop.put("/api/music/lan/access", headers=origin, json={"requires_pairing": True}).status_code == 200
    anonymous = phone.get("/api/music/metadata/releases")
    assert anonymous.status_code == 401 and anonymous.json() == {"detail": "lan_token_required"}
    assert desktop.get("/api/music/catalog", headers={"X-Forwarded-For": "192.168.1.10"}).status_code == 404
    assert desktop.post("/api/music/lan/pairing-code").status_code == 403
    assert phone.post("/api/music/lan/pairing-code", headers=origin).status_code == 404
    assert phone.post("/api/music/lan/pairing-code", headers={**origin, "Host": "192.168.1.50:8100"}).status_code == 404

    code = desktop.post("/api/music/lan/pairing-code", headers=origin)
    assert code.status_code == 200 and code.headers["cache-control"] == "no-store"
    token = code.json()["token"]
    assert len(token) >= 24
    assert phone.post("/api/music/lan/pair", json={"token": token}, headers=origin).status_code == 200
    assert phone.post("/api/music/lan/pairing-code", headers=origin).status_code == 404

    restarted = app()
    phone_reopened = TestClient(restarted, base_url=base_url, client=("192.168.1.50", 51001), cookies=phone.cookies)
    assert phone_reopened.get("/api/music/metadata/releases").status_code == 200
    desktop_reopened = TestClient(restarted, base_url=base_url, client=("192.168.1.10", 51000))
    assert desktop_reopened.post("/api/music/lan/pairing-code", headers=origin).json() == {"token": token}


def test_only_desktop_can_require_wifi_pairing_and_preference_survives_restart(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    safe_mode = {"enabled": False}
    base_url = "http://192.168.1.10:8100"
    origin = {"Origin": base_url}
    access = "/api/music/lan/access"
    library = "/api/music/metadata/releases"

    def app(desktop_host=True):
        instance = FastAPI()
        instance.include_router(create_music_router(
            tmp_path, None, lambda: safe_mode["enabled"], desktop_host=desktop_host,
        ))
        return instance

    def desktop_client(instance):
        return TestClient(instance, base_url=base_url, client=("192.168.1.10", 51000))

    def lan_client(instance):
        return TestClient(instance, base_url=base_url, client=("192.168.1.50", 51001))

    instance = app()
    pc, phone = desktop_client(instance), lan_client(instance)
    assert pc.get(access).json() == {"requires_pairing": False}
    assert phone.get(library).status_code == 200
    assert phone.get(access).status_code == 404
    assert phone.put(access, headers=origin, json={"requires_pairing": True}).status_code == 404
    assert pc.put(access, json={"requires_pairing": True}).status_code == 403
    assert pc.put(access, headers=origin, json={"requires_pairing": "true"}).status_code == 422
    assert pc.put(access, headers=origin, json={"requires_pairing": True}).json() == {"requires_pairing": True}

    reopened = app()
    pc, phone = desktop_client(reopened), lan_client(reopened)
    assert pc.get(access).json() == {"requires_pairing": True}
    assert phone.get(library).status_code == 401
    assert pc.put(access, headers=origin, json={"requires_pairing": False}).json() == {"requires_pairing": False}

    open_again = app()
    pc, phone = desktop_client(open_again), lan_client(open_again)
    assert pc.get(access).json() == {"requires_pairing": False}
    unpaired = phone.get(library)
    assert unpaired.status_code == 200 and "set-cookie" not in unpaired.headers
    assert phone.get(library, headers={"X-Forwarded-For": "192.168.1.50"}).status_code == 404
    internet = TestClient(open_again, base_url=base_url, client=("8.8.8.8", 51002))
    assert internet.get(library).status_code == 404
    assert phone.post("/api/music/lan/unpair", headers={"Origin": "https://example.org"}).status_code == 403
    assert lan_client(app(desktop_host=False)).get(library).status_code == 404

    safe_mode["enabled"] = True
    assert phone.get(library).status_code == 403
    safe_mode["enabled"] = False
    assert pc.put(access, headers=origin, json={"requires_pairing": True}).json() == {"requires_pairing": True}
    assert phone.get(library).status_code == 401


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_export_auto_resolves_linked_release_metadata_and_cover_from_track_id_only(tmp_path):
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=Path(FFPROBE),
            safe_mode_enabled=lambda: False,
            ffmpeg_path=lambda: FFMPEG,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    origin = {"Origin": "http://127.0.0.1:8100"}

    # Import a bare MP3 (no cover, no album_artist, no track_number — mirrors old Chicago MP3)
    bare_mp3 = tmp_path / "chicago_bare.mp3"
    subprocess.run(
        [
            FFMPEG, "-hide_banner", "-v", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.2",
            "-ac", "2", "-c:a", "libmp3lame", "-q:a", "2", str(bare_mp3),
        ],
        check=True,
    )
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    with bare_mp3.open("rb") as f:
        track = LocalMusicImport(lib, tmp_path / "blobs", ffprobe=Path(FFPROBE)).import_audio("Chicago.mp3", f)

    # Link track to XSCAPE Deluxe edition + validated front cover
    validated = validate_cover_bytes(_make_cover_jpeg())
    covers_dir = tmp_path / "covers"
    covers_dir.mkdir(parents=True, exist_ok=True)
    cover_id = f"{validated.sha256}.jpg"
    (covers_dir / cover_id).write_bytes(validated.image_bytes)

    lib.upsert_release_edition(
        MusicReleaseEdition(
            release_id="mb-release:xscape-deluxe",
            album_title="XSCAPE",
            edition_label="Deluxe",
            album_artist="Michael Jackson",
            release_year=2014,
            release_date="2014-05-13",
            total_tracks=17,
            total_discs=1,
            cover_art=MusicCoverArt(
                cover_id=cover_id,
                source="manual_upload",
                mime_type="image/jpeg",
                width=validated.width,
                height=validated.height,
                byte_size=len(validated.image_bytes),
                sha256=validated.sha256,
            ),
            tracks=[
                MusicReleaseTrack(
                    release_id="mb-release:xscape-deluxe",
                    recording_id="mbid:chicago-2014",
                    disc_number=1,
                    track_number=2,
                    recording=MusicRecording(
                        recording_id="mbid:chicago-2014",
                        track_id=track["id"],
                        title="Chicago",
                        recording_type="studio",
                        track_artists=["Michael Jackson"],
                        featuring_artists=[],
                        isrc="USSM11402312",
                    ),
                )
            ],
        )
    )

    # Call /api/music/export passing ONLY track_id (no recording_id / release_id)
    res = client.post(
        "/api/music/export",
        json={"track_id": track["id"], "quality": "source_original"},
        headers=origin,
    )
    assert res.status_code == 200
    out_file = tmp_path / "auto_exported.mp3"
    out_file.write_bytes(res.content)

    tags = read_embedded_tags(out_file)
    assert tags["title"] == "Chicago"
    assert tags["album_artist"] == "Michael Jackson"
    assert tags["album"] == "XSCAPE"
    assert tags["track"] == "2/17"
    assert tags["isrc"] == "USSM11402312"
    assert tags["has_cover"] is True
