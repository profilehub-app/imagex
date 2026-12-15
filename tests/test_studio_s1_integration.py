"""Sprint 1 Fase B integration & contract regression tests."""
from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from src.server.server import app
from src.server.studio.auth_allowlist import is_studio_query_auth_allowed
from src.server.studio.codec_installer import CodecInstallError, validate_download_url
from src.server.studio.upload_sessions import UploadSessionError, UploadSessionManager

EXPECTED_STUDIO_ROUTES = {
    ("GET", "/api/studio/health"),
    ("GET", "/api/studio/jobs/{job_id}/events"),
    ("GET", "/api/studio/models"),
    ("GET", "/api/studio/capabilities"),
    ("POST", "/api/studio/capabilities/refresh"),
    ("GET", "/api/studio/codecs/catalog"),
    ("POST", "/api/studio/codecs/install"),
    ("POST", "/api/studio/codecs/rollback"),
    ("GET", "/api/studio/assets"),
    ("POST", "/api/studio/assets/import"),
    ("GET", "/api/studio/assets/duplicates"),
    ("GET", "/api/studio/assets/{asset_id}/proxy"),
    ("GET", "/api/studio/assets/{asset_id}/audio-stream"),
    ("POST", "/api/studio/assets/{asset_id}/proxy/generate"),
    ("POST", "/api/studio/uploads/init"),
    ("PUT", "/api/studio/uploads/{session_id}/chunk"),
    ("GET", "/api/studio/uploads/{session_id}/status"),
    ("POST", "/api/studio/uploads/{session_id}/complete"),
    ("DELETE", "/api/studio/uploads/{session_id}"),
}


def test_server_mounts_all_19_studio_routes():
    openapi_paths = app.openapi().get("paths", {})
    mounted: set[tuple[str, str]] = set()
    for path, methods_dict in openapi_paths.items():
        if not path.startswith("/api/studio"):
            continue
        for method in methods_dict.keys():
            upper = method.upper()
            if upper in {"GET", "POST", "PUT", "DELETE", "PATCH"}:
                mounted.add((upper, path))

    missing = EXPECTED_STUDIO_ROUTES - mounted
    assert not missing, f"Missing /api/studio routes on server.app: {sorted(missing)}"
    assert len(mounted) >= 19


def test_studio_s1_smoke_and_contract_shapes_via_server_app():
    client = TestClient(app)

    r_health = client.get("/api/studio/health")
    assert r_health.status_code == 200
    health_data = r_health.json()
    assert health_data["status"] == "ok"
    assert health_data["queryAuthAllowlistCount"] == 38
    assert health_data["db"]["schemaVersion"] == 9

    # Audit Finding #4: hwEncoders must expose encoder, vendor, codec for GPU cards
    r_cap = client.get("/api/studio/capabilities")
    assert r_cap.status_code == 200
    cap_data = r_cap.json()
    hw_encoders = cap_data.get("hwEncoders", {})
    assert hw_encoders, "Expected non-empty hwEncoders dict"
    for enc_name, enc_info in hw_encoders.items():
        assert enc_info.get("encoder") == enc_name
        assert enc_info.get("vendor") in {"amd", "nvidia", "intel", "cpu"}
        assert enc_info.get("codec") in {"h264", "hevc"}

    # Audit Finding #6: catalog components include both kind and type
    r_cat = client.get("/api/studio/codecs/catalog")
    assert r_cat.status_code == 200
    cat_data = r_cat.json()
    assert "components" in cat_data
    assert len(cat_data["components"]) >= 1
    for comp in cat_data["components"]:
        assert comp["type"] == comp["kind"]

    # Audit Finding #8: /assets accepts smart_folder, search, tag query params cleanly
    r_assets = client.get("/api/studio/assets?smart_folder=videos&search=clip&tag=raw")
    assert r_assets.status_code == 200
    assets_data = r_assets.json()
    assert "assets" in assets_data and isinstance(assets_data["assets"], list)


def test_security_path_traversal_and_url_traversal_rejected(tmp_path: Path):
    # Audit Finding #5: upload_sessions must reject ../ in project_id
    mgr = UploadSessionManager(base_dir=tmp_path)
    with pytest.raises(UploadSessionError) as exc_info:
        mgr.init_upload_session("../escape", "video.mp4", 1024)
    assert exc_info.value.error_code == "INVALID_PROJECT_ID"

    # Audit Finding #5: /assets/import rejects path traversal segments
    client = TestClient(app)
    r_imp = client.post(
        "/api/studio/assets/import",
        json={"project_id": "proj_1", "file_path": "/tmp/../../etc/passwd"},
    )
    assert r_imp.status_code == 400

    # Audit Finding #15: GitHub download URL rejects .. and %2e traversal
    with pytest.raises(CodecInstallError) as url_exc:
        validate_download_url(
            "https://github.com/GyanD/codexffmpeg/releases/download/../../../evil/repo.zip"
        )
    assert url_exc.value.error_code == "CODEC_HOST_NOT_ALLOWED"

    with pytest.raises(CodecInstallError) as url_exc2:
        validate_download_url(
            "https://github.com/GyanD/codexffmpeg/releases/download/%2e%2e/evil.zip"
        )
    assert url_exc2.value.error_code == "CODEC_HOST_NOT_ALLOWED"


def test_sprint1_query_auth_allowlist_boundaries():
    assert is_studio_query_auth_allowed("GET", "/api/studio/assets/asset-123/proxy") is True
    assert is_studio_query_auth_allowed("GET", "/api/studio/assets/asset-123/audio-stream") is True

    # Mutating or non-streaming Sprint 1 endpoints MUST NOT allow ?auth=
    for method, path in [
        ("GET", "/api/studio/capabilities"),
        ("POST", "/api/studio/capabilities/refresh"),
        ("GET", "/api/studio/codecs/catalog"),
        ("POST", "/api/studio/codecs/install"),
        ("POST", "/api/studio/codecs/rollback"),
        ("GET", "/api/studio/assets"),
        ("POST", "/api/studio/assets/import"),
        ("GET", "/api/studio/assets/duplicates"),
        ("POST", "/api/studio/assets/asset-123/proxy/generate"),
        ("POST", "/api/studio/uploads/init"),
        ("PUT", "/api/studio/uploads/sess-1/chunk"),
        ("GET", "/api/studio/uploads/sess-1/status"),
        ("POST", "/api/studio/uploads/sess-1/complete"),
        ("DELETE", "/api/studio/uploads/sess-1"),
    ]:
        assert is_studio_query_auth_allowed(method, path) is False, f"Unexpected ?auth= allow on {method} {path}"
