from __future__ import annotations

import json
import pytest
from fastapi.testclient import TestClient

from src.core import network_profiles
from src.server import connector_registry, server
from src.server.content_safety_service import SafeModeBlockedError, reset_content_safety_service_for_tests
from src.server.timeline_search_providers import ImgurSearchProvider, _parse_vxtwitter_tweet


@pytest.fixture
def safety_gate_env(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    cfg = tmp_path / "connectors.json"
    cfg.write_text(
        json.dumps(
            {
                "catalogs": [
                    {
                        "id": "cat_nsfw",
                        "displayName": "Catalog Adult",
                        "baseUrl": "https://catalog.example",
                        "domains": ["catalog.example"],
                        "contentRating": "nsfw",
                    },
                    {
                        "id": "cat_auto",
                        "displayName": "Catalog Unrated",
                        "baseUrl": "https://unrated.example",
                        "domains": ["unrated.example"],
                        "contentRating": "auto",
                    },
                    {
                        "id": "cat_sfw",
                        "displayName": "Catalog Safe",
                        "baseUrl": "https://safecat.example",
                        "domains": ["safecat.example"],
                        "contentRating": "sfw",
                    },
                ],
                "forums": [
                    {
                        "id": "for_nsfw",
                        "displayName": "Board Adult",
                        "baseUrl": "https://board.example",
                        "domains": ["board.example"],
                        "contentRating": "nsfw",
                    }
                ],
                "videoPortals": [
                    {
                        "id": "vp_nsfw",
                        "displayName": "Portal Adult",
                        "canonicalOrigin": "https://portal.example",
                        "domains": ["portal.example"],
                        "contentRating": "nsfw",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    monkeypatch.setenv("IMAGEX_INTEGRATED_SOURCES_FILE", str(tmp_path / "integrated_sources.json"))
    connector_registry.clear_connector_cache()
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    yield TestClient(server.app), svc, tmp_path
    connector_registry.clear_connector_cache()
    reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_age_gate_cookies_omitted_under_safe_mode(safety_gate_env):
    _client, svc, _ = safety_gate_env
    assert "over18" in network_profiles.get_preseeded_session_cookies()
    svc.toggle(True)
    assert network_profiles.get_preseeded_session_cookies() == {}
    assert network_profiles.get_preseeded_domain_cookies() == []
    assert network_profiles.get_domain_specific_cookies("portal.example") == []


def test_extractor_scraper_hub_and_timeline_endpoints_blocked_when_locked(safety_gate_env):
    client, svc, _ = safety_gate_env
    svc.toggle(True)

    blocked_calls = [
        ("post", "/api/analyze", {"url": "https://portal.example/a/1"}),
        ("post", "/api/scrape", {"url": "https://portal.example/a/1"}),
        ("post", "/api/ai-analyze", {"url": "https://portal.example/a/1"}),
        ("post", "/api/scan-candidates", {"url": "https://portal.example/a/1"}),
        ("post", "/api/batch-analyze", {"urls": ["https://portal.example/a/1"]}),
        ("post", "/api/video-scraper/scan-page", {"url": "https://portal.example/v/1"}),
        ("post", "/api/videos/add-url", {"url": "https://portal.example/v/1"}),
        ("post", "/api/multi-album/discover", {"url": "https://catalog.example/p/1"}),
        ("post", "/api/multi-album/preview-album", {"title": "Album One", "url": "https://catalog.example/a/1"}),
        ("post", "/api/profile-hub/metadata", {"items": [{"url": "https://portal.example/creators/one", "kind": "video"}]}),
        ("post", "/api/profile-hub/scan", {"url": "https://portal.example/creators/one"}),
        ("post", "/api/profile-hub/recent", {"url": "https://portal.example/creators/one"}),
        ("post", "/api/profile-hub/album-photos", {"url": "https://catalog.example/a/1"}),
        ("post", "/api/profile-hub/playlist-videos", {"url": "https://portal.example/fav/1"}),
        ("post", "/api/profile-directory/resolve", {"url": "https://portal.example/creators/one"}),
        ("post", "/api/profile-directory/discover", {"url": "https://portal.example/channels"}),
        ("get", "/api/profile-directory/site-icon?origin=https://portal.example/", None),
        ("post", "/api/profile-hub/timeline/browse", {"source": "vp_nsfw", "category": "recent"}),
        ("get", "/api/profile-hub/timeline/directory?source=cat_nsfw", None),
        ("get", "/api/profile-hub/timeline/forum-boards?source=for_nsfw", None),
        ("post", "/api/profile-hub/timeline/thread-view", {"url": "https://board.example/t/1"}),
        ("post", "/api/profile-hub/timeline/gallery-detail", {"url": "https://catalog.example/g/1"}),
        ("get", "/api/profile-hub/timeline/connectors/export", None),
    ]
    for method, path, body in blocked_calls:
        resp = client.post(path, json=body) if method == "post" else client.get(path)
        assert resp.status_code == 403, f"Expected 403 for {method.upper()} {path}, got {resp.status_code}: {resp.text}"
        assert resp.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    # integrate-url rejects NSFW domains with safe_mode_blocked or 403
    r_int = client.post("/api/profile-hub/timeline/integrate-url", json={"url": "https://portal.example/creators/one"})
    assert r_int.status_code == 403 or (r_int.status_code == 200 and r_int.json().get("ok") is False)


def test_browse_and_search_sources_hide_nsfw_and_strict_unrated_policy(safety_gate_env):
    client, svc, _ = safety_gate_env
    svc.toggle(True)

    browse_ids = {s["source_id"] for s in client.get("/api/profile-hub/timeline/browse-sources").json()["sources"]}
    assert "cat_nsfw" not in browse_ids
    assert "for_nsfw" not in browse_ids
    assert "vp_nsfw" not in browse_ids
    assert "cat_sfw" in browse_ids
    assert "cat_auto" in browse_ids

    search_ids = {s["id"] for s in client.get("/api/profile-hub/timeline/search-sources").json()["sources"]}
    assert "cat_nsfw" not in search_ids
    assert "cat_sfw" in search_ids

    local_ids = {c["id"] for c in client.get("/api/profile-hub/timeline/connectors").json()["connectors"]}
    assert "cat_nsfw" not in local_ids
    assert "cat_sfw" in local_ids

    # Flipping strictUnratedConnectors=True hides cat_auto as well
    svc.update_config(policies={"strictUnratedConnectors": True})
    browse_strict = {s["source_id"] for s in client.get("/api/profile-hub/timeline/browse-sources").json()["sources"]}
    assert "cat_auto" not in browse_strict
    assert client.post("/api/profile-hub/timeline/browse", json={"source": "cat_auto", "category": "recent"}).status_code == 403


def test_mixed_platform_flags_and_rta_unknown_site_auto_learned(safety_gate_env):
    _client, svc, _ = safety_gate_env
    svc.toggle(True)

    # Mixed X / Imgur / yt-dlp flag extraction
    vx_sensitive = _parse_vxtwitter_tweet(
        {
            "tweetID": "111",
            "user_screen_name": "creator",
            "user_name": "Creator",
            "text": "Photo",
            "possibly_sensitive": True,
            "media_extended": [{"type": "image", "url": "https://pbs.twimg.com/media/1.jpg"}],
        }
    )
    assert vx_sensitive is None or vx_sensitive.get("isSensitive") is True

    # Inspect unknown host HTML with RTA meta -> raises SafeModeBlockedError & learns domain
    sig = svc.inspect_and_record_html(
        "https://unknown-adult.example/watch/1",
        '<html><head><meta name="rating" content="RTA-5042-1996-1400-1577-RTA"></head></html>',
    )
    assert sig.is_nsfw is True
    with pytest.raises(SafeModeBlockedError):
        svc.assert_url_allowed("https://unknown-adult.example/watch/2")
