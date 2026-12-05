"""Tests for the isolated Music Lab LAN HTTPS app (src/server/music_lan_app.py)."""
from fastapi.testclient import TestClient

from src.server.music_lan_app import create_music_lan_app

VALID_TOKEN = "imagex-lan-isolated-token-0123456789abcdef"


def _make_dist(tmp_path):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><html><body>Music Lab</body></html>", encoding="utf-8")
    (dist / "sw.js").write_text("self.addEventListener('fetch', () => {});", encoding="utf-8")
    (dist / "manifest.webmanifest").write_text('{"name":"ImageX"}', encoding="utf-8")
    (dist / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")
    return dist


def test_isolated_lan_app_blocks_main_imagex_routes_and_public_ips(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", VALID_TOKEN)
    dist = _make_dist(tmp_path)
    app = create_music_lan_app(
        data_dir=tmp_path / "music",
        dist_dir=dist,
        ffprobe=None,
        safe_mode_enabled=lambda: False,
    )

    # Public IP is blocked with 404 EVERYWHERE (even /, /sw.js, /assets/*)
    pub = TestClient(app, base_url="https://192.168.1.10:61084", client=("8.8.8.8", 50000))
    for path in ("/", "/sw.js", "/assets/app.js", "/api/content-safety/status", "/api/music/catalog"):
        assert pub.get(path).status_code == 404

    # Private LAN client with proxy header is blocked with 404
    lan = TestClient(app, base_url="https://192.168.1.10:61084", client=("192.168.1.50", 50000))
    assert lan.get("/", headers={"X-Forwarded-For": "192.168.1.50"}).status_code == 404

    # Main ImageX APIs MUST NOT exist (404) on the isolated LAN app
    for forbidden_route in (
        "/api/albums",
        "/api/videos",
        "/api/settings",
        "/api/profile-hub/timeline",
        "/api/extract",
        "/api/shorts",
        "/docs",
        "/openapi.json",
    ):
        assert lan.get(forbidden_route).status_code == 404


def test_isolated_lan_app_serves_pwa_shell_and_enforces_https_pairing_and_safe_mode(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", VALID_TOKEN)
    safe_mode = {"enabled": False}
    dist = _make_dist(tmp_path)
    app = create_music_lan_app(
        data_dir=tmp_path / "music",
        dist_dir=dist,
        ffprobe=None,
        safe_mode_enabled=lambda: safe_mode["enabled"],
    )

    lan = TestClient(app, base_url="https://192.168.1.10:61084", client=("192.168.1.50", 50000))
    origin = {"Origin": "https://192.168.1.10:61084"}

    # 1. Static PWA shell + minimal safety status work before pairing (so iPhone can Add to Home Screen first)
    assert lan.get("/").status_code == 200
    sw_res = lan.get("/sw.js")
    assert sw_res.status_code == 200
    assert sw_res.headers.get("service-worker-allowed") == "/"
    assert lan.get("/manifest.webmanifest").status_code == 200
    assert lan.get("/assets/app.js").status_code == 200
    assert lan.get("/api/content-safety/status").json()["enabled"] is False

    # 2. Music API requires pairing token (401 before pairing)
    assert lan.get("/api/music/catalog").status_code == 401

    # 3. Pair over HTTPS -> sets HttpOnly + Secure + SameSite=Strict cookie
    pair_res = lan.post("/api/music/lan/pair", json={"token": VALID_TOKEN}, headers=origin)
    assert pair_res.status_code == 200
    cookie_hdr = pair_res.headers.get("set-cookie", "").lower()
    assert "httponly" in cookie_hdr
    assert "secure" in cookie_hdr
    assert "samesite=strict" in cookie_hdr
    assert "max-age=34560000" in cookie_hdr

    # 4. Music Hub renews the persistent cookie when it loads the library.
    library_res = lan.get("/api/music/metadata/releases")
    assert library_res.status_code == 200
    renewed_cookie = library_res.headers["set-cookie"].lower()
    assert "max-age=34560000" in renewed_cookie
    assert "secure" in renewed_cookie
    assert "httponly" in renewed_cookie

    # 5. Safe Mode still blocks Music Lab API with 403
    safe_mode["enabled"] = True
    assert lan.get("/api/music/catalog").status_code == 403
