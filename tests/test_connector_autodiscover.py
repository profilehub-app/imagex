from __future__ import annotations

import json
from pathlib import Path
import httpx
import pytest

from src.server import connector_autodiscover, connector_registry, integrated_sources_service


VIDEO_PORTAL_ROOT_HTML = """
<!doctype html>
<html>
<head>
  <title>Stream Hub - Portal</title>
  <meta property="og:site_name" content="StreamHub" />
  <meta name="theme-color" content="#e11d48" />
</head>
<body>
  <form action="/search" method="get"><input type="search" name="q" /></form>
  <div class="video-card"><a href="/video/abc1"><img data-src="https://portal.example/t1.jpg" /><span>Clip One</span><span>12:34</span></a></div>
  <div class="video-card"><a href="/video/abc2"><img data-src="https://portal.example/t2.jpg" /><span>Clip Two</span><span>05:10</span></a></div>
  <div class="video-card"><a href="/video/abc3"><img data-src="https://portal.example/t3.jpg" /><span>Clip Three</span><span>08:22</span></a></div>
  <nav class="pagination"><a rel="next" href="/?page=2">Next</a></nav>
</body>
</html>
"""

VIDEO_WATCH_HTML = """
<!doctype html>
<html>
<head>
  <title>Clip One - StreamHub</title>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"VideoObject","name":"Clip One"}</script>
</head>
<body>
  <h1>Clip One</h1>
  <video src="https://portal.example/media/abc1.mp4"></video>
</body>
</html>
"""

GALLERY_ROOT_HTML = """
<!doctype html>
<html>
<head>
  <title>Photo Wall</title>
  <meta property="og:site_name" content="PhotoWall" />
</head>
<body>
  <div class="album-item"><a href="/album/1"><img data-src="https://gallery.example/1.jpg" /></a></div>
  <div class="album-item"><a href="/album/2"><img data-src="https://gallery.example/2.jpg" /></a></div>
  <div class="album-item"><a href="/album/3"><img data-src="https://gallery.example/3.jpg" /></a></div>
  <div class="album-item"><a href="/album/4"><img data-src="https://gallery.example/4.jpg" /></a></div>
</body>
</html>
"""

FORUM_ROOT_HTML = """
<!doctype html>
<html>
<head>
  <title>Media Board</title>
  <meta property="og:site_name" content="MediaBoard" />
</head>
<body>
  <a href="/forums/10-photos/">Photos</a>
  <a href="/threads/101-set-one/">Set One</a>
  <a href="/threads/102-set-two/">Set Two</a>
  <a href="/threads/103-set-three/">Set Three</a>
</body>
</html>
"""


def test_validate_discovery_url_blocks_ssrf_and_http_in_prod(monkeypatch):
    monkeypatch.delenv("IMAGEX_TEST_ALLOW_LOCALHOST", raising=False)
    url, err = connector_autodiscover.validate_discovery_url("http://portal.example/")
    assert url is None and err == "https_required"

    url2, err2 = connector_autodiscover.validate_discovery_url("https://127.0.0.1/test")
    assert url2 is None and err2 == "blocked_private_host"

    url3, err3 = connector_autodiscover.validate_discovery_url("https://192.168.1.5/test")
    assert url3 is None and err3 == "blocked_private_host"


@pytest.mark.asyncio
async def test_autodiscover_video_portal_deep_item_url_and_persist(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "connectors.local.json"
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    connector_registry.clear_connector_cache()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/video/abc1":
            return httpx.Response(200, text=VIDEO_WATCH_HTML)
        return httpx.Response(200, text=VIDEO_PORTAL_ROOT_HTML)

    transport = httpx.MockTransport(handler)
    res = await connector_autodiscover.autodiscover_connector_for_url(
        "https://portal.example/video/abc1",
        transport=transport,
    )
    assert res["ok"] is True
    assert res["autoDiscovered"] is True
    assert res["bundleKey"] == "videoPortals"
    assert res["level"] == "item"
    assert cfg.is_file()

    found = connector_registry.find_connector_for_url("https://portal.example/video/abc1")
    assert found is not None
    assert found.display_name == "StreamHub"
    assert found.search["videosPathTemplate"] == "/search?q={query}&page={page}"


@pytest.mark.asyncio
async def test_autodiscover_gallery_and_forum_archetypes(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "connectors.local.json"
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    connector_registry.clear_connector_cache()

    gal_transport = httpx.MockTransport(lambda req: httpx.Response(200, text=GALLERY_ROOT_HTML))
    gal = await connector_autodiscover.autodiscover_connector_for_url(
        "https://gallery.example/",
        transport=gal_transport,
    )
    assert gal["ok"] is True
    assert gal["bundleKey"] == "catalogs"
    assert gal["level"] == "network"

    forum_transport = httpx.MockTransport(lambda req: httpx.Response(200, text=FORUM_ROOT_HTML))
    forum = await connector_autodiscover.autodiscover_connector_for_url(
        "https://board.example/",
        transport=forum_transport,
    )
    assert forum["ok"] is True
    assert forum["bundleKey"] == "forums"
    assert forum["level"] == "network"


def test_connector_bundle_import_export_delete_and_validation(tmp_path: Path, monkeypatch):
    cfg = tmp_path / "connectors.local.json"
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    connector_registry.clear_connector_cache()

    sample_bundle = {
        "videoPortals": [
            {
                "id": "demo_portal",
                "displayName": "Demo Portal",
                "domains": ["demo.example"],
                "canonicalOrigin": "https://demo.example",
            }
        ]
    }
    imported = connector_autodiscover.import_connector_bundle(sample_bundle)
    assert imported["ok"] is True
    assert imported["importedIds"] == ["demo_portal"]

    exported = connector_autodiscover.export_connector_bundle()
    assert len(exported["videoPortals"]) == 1

    with pytest.raises(ValueError, match="invalid_bundle_schema"):
        connector_autodiscover.import_connector_bundle({"unexpectedKey": []})

    deleted = connector_autodiscover.delete_local_connector("demo_portal")
    assert deleted["removed"] is True
    assert connector_autodiscover.list_local_connectors_summary() == []


def test_builtin_platforms_exclude_slack_and_instagram():
    ids = {item["id"] for item in integrated_sources_service._BUILTIN_PLATFORMS}
    assert ids == {"youtube", "x", "pinterest", "imgur"}


@pytest.mark.asyncio
@pytest.mark.parametrize("frozen", [False, True], ids=["source", "packaged"])
async def test_clean_install_discovers_public_deep_link_without_home(
    tmp_path: Path, monkeypatch, frozen: bool
):
    import sys
    from src.core import runtime_paths

    app_dir = tmp_path / "app"
    monkeypatch.setattr(runtime_paths, "get_app_base_dir", lambda: app_dir)
    monkeypatch.setattr(sys, "frozen", frozen, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path / "empty-bundle"), raising=False)
    monkeypatch.delenv("IMAGEX_CONNECTORS_FILE", raising=False)
    monkeypatch.delenv("IMAGEX_BUNDLED_CONNECTORS_FILE", raising=False)
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    monkeypatch.setattr(connector_autodiscover, "check_ytdlp_runtime_support", lambda _: False)
    connector_registry.clear_connector_cache()
    url = "https://portal.example/video/abc1"
    assert connector_registry.find_connector_for_url(url) is None

    def fetch(request):
        if request.url.path == "/":
            return httpx.Response(404)
        return httpx.Response(200, text=VIDEO_WATCH_HTML)

    result = await connector_autodiscover.autodiscover_connector_for_url(
        url, transport=httpx.MockTransport(fetch)
    )
    assert result["ok"] is True
    assert result["level"] == "item"
    assert (app_dir / "config" / "connectors.local.json").is_file()
    assert connector_registry.find_connector_for_url(url).display_name


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 403, 429])
async def test_access_restriction_does_not_register_a_connector(tmp_path: Path, monkeypatch, status):
    config = tmp_path / "connectors.local.json"
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(config))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    calls = []

    def fetch(request):
        calls.append(request.url.path)
        return httpx.Response(status)

    result = await connector_autodiscover.autodiscover_connector_for_url(
        "https://portal.example/video/abc1", transport=httpx.MockTransport(fetch)
    )
    assert result["ok"] is False
    assert calls == ["/"]
    assert not config.exists()


@pytest.mark.asyncio
async def test_discovery_does_not_follow_redirects_to_another_site(tmp_path: Path, monkeypatch):
    config = tmp_path / "connectors.local.json"
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(config))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    visited = []

    def fetch(request):
        visited.append(request.url.host)
        return httpx.Response(302, headers={"location": "https://other.example/"})

    result = await connector_autodiscover.autodiscover_connector_for_url(
        "https://portal.example/", transport=httpx.MockTransport(fetch)
    )
    assert result["ok"] is False
    assert visited == ["portal.example"]
    assert not config.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(("path", "level"), [("/video/abc1", "item"), ("/pornstar/creator", "profile")])
async def test_timeline_pasted_link_registers_clean_install_source(tmp_path: Path, monkeypatch, path, level):
    from fastapi import FastAPI
    from src.server import profile_favorites_service, timeline_omni_service
    from src.server.video_portal_engine import browse_video_portal

    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(tmp_path / "connectors.local.json"))
    monkeypatch.setenv("IMAGEX_INTEGRATED_SOURCES_FILE", str(tmp_path / "sources.json"))
    monkeypatch.setattr(profile_favorites_service, "FAVORITES_FILE", tmp_path / "favorites.json")
    monkeypatch.delenv("IMAGEX_BUNDLED_CONNECTORS_FILE", raising=False)
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    monkeypatch.setattr(connector_autodiscover, "check_ytdlp_runtime_support", lambda _: False)
    connector_registry.clear_connector_cache()

    def fetch(request):
        if request.url.path == "/":
            return httpx.Response(200, text=VIDEO_PORTAL_ROOT_HTML)
        return httpx.Response(200, text=VIDEO_WATCH_HTML)

    async def discover(url):
        return await connector_autodiscover.autodiscover_connector_for_url(
            url, transport=httpx.MockTransport(fetch)
        )

    monkeypatch.setattr(timeline_omni_service, "autodiscover_connector_for_url", discover)
    app = FastAPI()
    app.include_router(timeline_omni_service.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        before = (await client.get("/api/profile-hub/timeline/integrated-sources")).json()["sources"]
        assert before == []
        response = await client.post(
            "/api/profile-hub/timeline/integrate-url", json={"url": f"https://portal.example{path}"}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["ok"] is True
        assert data["integration"]["autoDiscovered"] is True
        assert data["integration"]["level"] == level
        if level == "profile":
            assert data["integration"]["suggestedHandle"] == "@creator"
        sources = (await client.get("/api/profile-hub/timeline/integrated-sources")).json()["sources"]
        assert [row["id"] for row in sources] == [row["id"] for row in before] + [data["integration"]["sourceId"]]

    connector_registry.clear_connector_cache()
    descriptor = connector_registry.get_connector_descriptor(data["integration"]["sourceId"])
    assert descriptor is not None
    visited = []

    def browse_fetch(request):
        visited.append(str(request.url))
        return httpx.Response(200, text=VIDEO_PORTAL_ROOT_HTML, request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(browse_fetch)) as browser:
        result = await browse_video_portal(browser, descriptor, "recent")
    assert visited and all(httpx.URL(url).host == "portal.example" for url in visited)
    assert result.items
    assert any("portal.example/video/abc1" in json.dumps(item) for item in result.items)


@pytest.mark.asyncio
async def test_recent_refresh_discovers_saved_source_with_existing_integrations(tmp_path, monkeypatch):
    import asyncio
    from fastapi import FastAPI
    from src.server import profile_favorites_service, profile_hub_recent, timeline_omni_service

    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(tmp_path / "connectors.local.json"))
    monkeypatch.setenv("IMAGEX_INTEGRATED_SOURCES_FILE", str(tmp_path / "sources.json"))
    monkeypatch.setenv("IMAGEX_BUNDLED_CONNECTORS_FILE", str(tmp_path / "none.json"))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    monkeypatch.setattr(profile_favorites_service, "FAVORITES_FILE", tmp_path / "favorites.json")
    monkeypatch.setattr(connector_autodiscover, "check_ytdlp_runtime_support", lambda _: False)
    discover_original = connector_autodiscover.autodiscover_connector_for_url
    probes = []

    async def discover(url):
        probes.append(url)
        await asyncio.sleep(0)
        return await discover_original(url, transport=httpx.MockTransport(
            lambda _: httpx.Response(200, text=VIDEO_PORTAL_ROOT_HTML)
        ))

    async def read_visual(url, connector, **kwargs):
        return {"source_id": connector.id}

    monkeypatch.setattr(connector_autodiscover, "autodiscover_connector_for_url", discover)
    monkeypatch.setattr(profile_hub_recent, "_read_recent_visual_profile", read_visual)
    integrated_sources_service.integrate_url("https://x.com")
    first = "https://portal.example/users/first"
    second = "https://portal.example/users/second"
    profile_favorites_service.save_favorite_profiles([{"url": first}, {"url": second}, {"url": "https://youtube.com/@later"}])

    app = FastAPI()
    app.include_router(profile_hub_recent.router, prefix="/api/profile-hub")
    app.include_router(timeline_omni_service.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        async def recent(url):
            return await client.post("/api/profile-hub/recent", json={"url": url})

        response = await recent("https://unsaved.example/users/first")
        assert response.status_code == 422 and probes == []
        replies = await asyncio.gather(recent(first), recent(second))
        assert all(reply.status_code == 200 and reply.json()["source_id"] == "portal_example" for reply in replies)
        assert len(probes) == 1
        sources = await client.get("/api/profile-hub/timeline/integrated-sources")
        assert {row["id"] for row in sources.json()["sources"]} == {"x", "youtube", "portal_example"}
        await client.delete("/api/profile-hub/timeline/integrated-sources/portal_example")
        sources = await client.get("/api/profile-hub/timeline/integrated-sources")
        assert {row["id"] for row in sources.json()["sources"]} == {"x", "youtube"}


def test_repeated_thumbnail_links_identify_video_without_duration_labels():
    html = "".join(
        f'<article class="media-card"><a href="/video-{idx}/demo"><img src="/thumb.jpg">Demo</a></article>'
        for idx in range(4)
    )
    result = connector_autodiscover.synthesize_descriptor_from_html(
        normalized_url="https://portal.example/", root_html=html
    )
    assert result is not None
    assert result[0] == "videoPortals"
    assert result[1]["videoCards"]["cardSelector"] == "article.media-card"


@pytest.mark.asyncio
async def test_unconfigured_provider_is_not_advertised_or_queried(tmp_path: Path, monkeypatch):
    from fastapi import FastAPI
    from src.server import timeline_omni_service, timeline_search_providers as providers

    class Provider:
        capabilities = providers.SearchProviderCapabilities(
            source_id="sample_adapter", display_name="Sample", categories=("videos",), requires_configured_origin=True
        )
        async def search(self, *args, **kwargs):
            pytest.fail("An unconfigured provider must not be queried")

    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(tmp_path / "connectors.local.json"))
    monkeypatch.setenv("IMAGEX_BUNDLED_CONNECTORS_FILE", str(tmp_path / "missing.json"))
    connector_registry.clear_connector_cache()
    providers.register_search_provider(Provider())
    app = FastAPI()
    app.include_router(timeline_omni_service.router)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.get("/api/profile-hub/timeline/search-sources")
            assert "sample_adapter" not in [row["id"] for row in response.json()["sources"]]
            response = await client.post("/api/profile-hub/timeline/omni-search", json={"query": "sample", "source": "sample_adapter", "category": "videos", "cursors": {"sample_adapter:videos": "next"}})
            assert response.status_code == 200
            assert response.json()["posts"] == []
            config = tmp_path / "connectors.local.json"
            config.write_text(json.dumps({"videoPortals": [{"id": "sample_adapter", "canonicalOrigin": "https://portal.example", "domains": ["portal.example"]}]}), encoding="utf-8")
            connector_registry.clear_connector_cache()
            resolved = next(p for p in timeline_omni_service._available_timeline_search_providers() if p.capabilities.source_id == "sample_adapter")
            assert isinstance(resolved, providers.VideoPortalSearchProvider)
            assert providers.search_provider_available(resolved)
    finally:
        providers.unregister_search_provider("sample_adapter")


def test_video_links_on_another_site_do_not_classify_local_images_as_video():
    html = "".join(
        f'<article class="media-card"><a href="https://other.example/video-{idx}/demo">'
        '<img src="/thumb.jpg">Demo</a></article>'
        for idx in range(4)
    )
    result = connector_autodiscover.synthesize_descriptor_from_html(
        normalized_url="https://portal.example/", root_html=html
    )
    assert result is not None
    assert result[0] == "catalogs"
