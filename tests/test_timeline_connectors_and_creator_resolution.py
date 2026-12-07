"""Anti-regression tests for Phase 1: domain deduplication, display name sanitization, and watch creator resolution."""
from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest


def test_sanitize_connector_display_name_rejects_seo_and_raw_hosts():
    from src.server.connector_registry import sanitize_connector_display_name

    assert sanitize_connector_display_name("StreamHub", "streamhub.example") == "StreamHub"
    assert sanitize_connector_display_name("Demo Portal", "demo.example") == "Demo Portal"
    assert sanitize_connector_display_name("STREAMHUB.COM", "streamhub.example") == "Streamhub"
    assert sanitize_connector_display_name("Free Videos, Clips & XXX Categories", "clipvault.example") == "Clipvault"
    assert sanitize_connector_display_name("Photo Pics, Free Images & Galleries", "photowall.example") == "Photowall"
    assert sanitize_connector_display_name("", "my-studio.example") == "My Studio"


def test_domain_deduplication_suppresses_shadowed_autodiscovered_connector(tmp_path: Path, monkeypatch):
    from src.server import connector_registry, integrated_sources_service, profile_favorites_service

    cfg_path = tmp_path / "connectors.local.json"
    cfg_path.write_text(
        json.dumps(
            {
                "nativeAdapters": [
                    {
                        "id": "native_portal",
                        "displayName": "Native Portal",
                        "aliases": ["nativeportal"],
                        "originUrl": "https://portal.example",
                        "canonicalHost": "portal.example",
                        "domains": ["portal.example"],
                        "profilePaths": ["/(?:profile|model|pornstar|channel)/[^/?#\\s]+/?"],
                        "extractor": "",
                        "contentRating": "sfw",
                    }
                ],
                "videoPortals": [
                    {
                        "id": "portal_example",
                        "displayName": "PORTAL.EXAMPLE",
                        "domains": ["portal.example"],
                        "canonicalOrigin": "https://portal.example",
                        "autoDiscovered": True,
                        "contentRating": "sfw",
                    },
                    {
                        "id": "other_portal",
                        "displayName": "Free Videos, Clips & Categories",
                        "domains": ["other-studio.example"],
                        "canonicalOrigin": "https://other-studio.example",
                        "autoDiscovered": True,
                        "contentRating": "sfw",
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    monkeypatch.setenv("IMAGEX_BUNDLED_CONNECTORS_FILE", str(tmp_path / "missing.json"))
    connector_registry.clear_connector_cache()

    bundle = connector_registry.load_connector_bundle(force_reload=True)
    portal_ids = [vp.id for vp in bundle.video_portals]
    assert "portal_example" not in portal_ids
    assert "other_portal" in portal_ids
    other_desc = connector_registry.get_connector_descriptor("other_portal")
    assert other_desc is not None and other_desc.display_name == "Other Studio"

    # Integrated sources service should deduplicate same-domain records and canonicalize to NativeAdapter
    int_file = tmp_path / "integrated_sources.json"
    int_file.write_text(
        json.dumps(
            {
                "version": 1,
                "sources": [
                    {
                        "id": "portal_example",
                        "displayName": "PORTAL.EXAMPLE",
                        "originUrl": "https://portal.example",
                        "domains": ["portal.example"],
                        "kind": "connector",
                    },
                    {
                        "id": "other_portal",
                        "displayName": "Free Videos, Clips & Categories",
                        "originUrl": "https://other-studio.example",
                        "domains": ["other-studio.example"],
                        "kind": "connector",
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_INTEGRATED_SOURCES_FILE", str(int_file))
    monkeypatch.setattr(profile_favorites_service, "FAVORITES_FILE", tmp_path / "favorite_profiles.json")

    loaded = integrated_sources_service.load_integrated_sources()
    ids = [row["id"] for row in loaded]
    names = {row["id"]: row["displayName"] for row in loaded}
    assert ids == ["native_portal", "other_portal"]
    assert names["native_portal"] == "Native Portal"
    assert names["other_portal"] == "Other Studio"


@pytest.mark.asyncio
async def test_autodiscover_skips_writing_duplicate_when_native_adapter_matches(tmp_path: Path, monkeypatch):
    from src.server import connector_autodiscover, connector_registry

    cfg_path = tmp_path / "connectors.local.json"
    cfg_path.write_text(
        json.dumps(
            {
                "nativeAdapters": [
                    {
                        "id": "native_portal",
                        "displayName": "Native Portal",
                        "aliases": [],
                        "originUrl": "https://portal.example",
                        "canonicalHost": "portal.example",
                        "domains": ["portal.example"],
                        "profilePaths": ["/model/[^/?#\\s]+/?"],
                        "extractor": "",
                        "contentRating": "sfw",
                    }
                ],
                "videoPortals": [],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    monkeypatch.setenv("IMAGEX_BUNDLED_CONNECTORS_FILE", str(tmp_path / "missing.json"))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    connector_registry.clear_connector_cache()

    res = await connector_autodiscover.autodiscover_connector_for_url(
        "https://portal.example/model/alice",
        transport=httpx.MockTransport(lambda req: httpx.Response(500)),
    )
    assert res["ok"] is True
    assert res["autoDiscovered"] is False
    assert res["sourceId"] == "native_portal"
    assert res["level"] == "profile"
    assert res["suggestedHandle"] == "@alice"
    saved = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert saved["videoPortals"] == []


def test_autodiscovered_video_portal_allows_standard_creator_routes_in_normalize_author_url(tmp_path: Path, monkeypatch):
    from src.server import connector_registry, profile_hub_providers

    cfg_path = tmp_path / "connectors.local.json"
    cfg_path.write_text(
        json.dumps(
            {
                "videoPortals": [
                    {
                        "id": "auto_portal",
                        "displayName": "AutoPortal",
                        "domains": ["autoportal.example"],
                        "canonicalOrigin": "https://autoportal.example",
                        "autoDiscovered": True,
                        "routing": {
                            "videoIdRegex": "/(?:video|watch)/([A-Za-z0-9_-]+)",
                            "videoPathPrefixes": ["/video/", "/watch/"],
                            "creatorPrefixes": ["/creators/", "/users/"],
                            "channelPrefixes": ["/channels/"],
                        },
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    monkeypatch.setenv("IMAGEX_BUNDLED_CONNECTORS_FILE", str(tmp_path / "missing.json"))
    connector_registry.clear_connector_cache()

    watch_url = "https://autoportal.example/watch/clip123"
    for valid_author in (
        "/profile/alice/",
        "/model/bob",
        "/pornstar/carol",
        "/channel/studio-one/",
        "/users/profiles/dave",
        "/@eve",
    ):
        assert profile_hub_providers.normalize_source_author_url({"author_url": valid_author}, watch_url) is not None

    for invalid_author in ("/watch/other123", "/video/other123", "/search?q=alice", "https://evil.example/profile/alice"):
        assert profile_hub_providers.normalize_source_author_url({"author_url": invalid_author}, watch_url) is None


def test_extract_portal_watch_data_jsonld_and_semantic_author_fallbacks():
    from src.server.connector_registry import VideoPortalDescriptor
    from src.server.video_portal_engine import extract_portal_watch_data

    desc = VideoPortalDescriptor(
        id="generic_vp",
        display_name="GenericVP",
        canonical_origin="https://vp.example",
        domains=("vp.example",),
        auto_discovered=True,
        routing={
            "videoIdRegex": r"/watch/([A-Za-z0-9_-]+)",
            "videoPathPrefixes": ["/watch/"],
            "creatorPrefixes": ["/profile/", "/model/", "/creators/"],
            "channelPrefixes": ["/channels/"],
        },
        watch={"jsonLdSelector": 'script[type="application/ld+json"]', "titleSelector": "h1"},
    )

    # 1. JSON-LD dict author with name + relative url + avatar
    html_ld_dict = """
    <html><head>
      <script type="application/ld+json">
        {
          "@type": "VideoObject",
          "name": "Studio Lighting Demo",
          "author": {
            "@type": "Person",
            "name": "Clara Motion",
            "url": "/model/clara-motion",
            "image": "https://cdn.vp.example/avatars/clara.jpg"
          }
        }
      </script>
    </head><body><h1>Studio Lighting Demo</h1></body></html>
    """
    res1 = extract_portal_watch_data(html_ld_dict, "https://vp.example/watch/v1", desc)
    assert res1["details"]["author_name"] == "Clara Motion"
    assert res1["details"]["author_url"] == "https://vp.example/model/clara-motion"
    assert res1["details"]["author_avatar_url"] == "https://cdn.vp.example/avatars/clara.jpg"

    # 2. JSON-LD string author (no URL) -> preserves name instead of dropping to Unknown creator
    html_ld_str = """
    <html><head>
      <script type="application/ld+json">
        {"@type": "VideoObject", "name": "Clip Two", "author": "Independent Artist"}
      </script>
    </head><body><h1>Clip Two</h1></body></html>
    """
    res2 = extract_portal_watch_data(html_ld_str, "https://vp.example/watch/v2", desc)
    assert res2["details"]["author_name"] == "Independent Artist"
    assert res2["details"]["author_url"] is None

    # 3. Semantic HTML author fallback outside <header>/<nav>
    html_semantic = """
    <html><body>
      <header><a href="/profile/header-noise">Header Link</a></header>
      <main>
        <h1>Clip Three</h1>
        <div class="meta" itemprop="author">
          <a href="/profile/semantic-creator"><img src="https://cdn.vp.example/av3.jpg" /><span>Semantic Creator</span></a>
        </div>
      </main>
    </body></html>
    """
    res3 = extract_portal_watch_data(html_semantic, "https://vp.example/watch/v3", desc)
    assert res3["details"]["author_name"] == "Semantic Creator"
    assert res3["details"]["author_url"] == "https://vp.example/profile/semantic-creator"
    assert res3["details"]["author_avatar_url"] == "https://cdn.vp.example/av3.jpg"
