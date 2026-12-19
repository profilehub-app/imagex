import hashlib
import io
import zipfile
from fastapi.testclient import TestClient


def _load_app():
    from src.server.server import app
    return app


def test_cors_allows_android_appassets_origin_with_credentials():
    client = TestClient(_load_app())
    origin = "https://appassets.androidplatform.net"
    resp = client.get("/api/health", headers={"Origin": origin})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert "version" in body and body["version"]
    assert resp.headers.get("access-control-allow-origin") == origin
    assert resp.headers.get("access-control-allow-credentials") == "true"
    expose = (resp.headers.get("access-control-expose-headers") or "").lower()
    assert "content-range" in expose
    assert "accept-ranges" in expose
    assert "content-length" in expose
    assert "x-imagex-version" in expose
    assert "x-imagex-bundle-sha256" in expose


def test_cors_preflight_allows_android_appassets_origin():
    client = TestClient(_load_app())
    origin = "https://appassets.androidplatform.net"
    resp = client.options(
        "/api/health",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "Range,Authorization,Content-Type,X-ImageX-Device-Id",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert resp.status_code in (200, 204)
    assert resp.headers.get("access-control-allow-origin") == origin
    assert resp.headers.get("access-control-allow-credentials") == "true"
    assert resp.headers.get("access-control-allow-private-network") == "true"


def test_pna_blocks_untrusted_public_origin():
    client = TestClient(_load_app())
    resp = client.options(
        "/api/health",
        headers={
            "Origin": "https://evil-attacker.example.com",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "X-ImageX-Device-Id",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert resp.headers.get("access-control-allow-private-network") is None


def test_android_web_bundle_zip_endpoint():
    client = TestClient(_load_app())
    resp = client.get("/api/android/web-bundle.zip")
    # If frontend dist hasn't been built yet, 404 is allowed; when present, must be a valid zip with index.html.
    if resp.status_code == 404:
        return
    assert resp.status_code == 200
    assert resp.headers.get("content-type", "").startswith("application/zip")
    assert resp.headers.get("x-imagex-version")
    header_sha = (resp.headers.get("x-imagex-bundle-sha256") or "").strip().lower()
    assert len(header_sha) == 64
    assert header_sha == hashlib.sha256(resp.content).hexdigest()
    zf = zipfile.ZipFile(io.BytesIO(resp.content))
    names = zf.namelist()
    assert "index.html" in names
    assert all(".." not in name.split("/") for name in names)
