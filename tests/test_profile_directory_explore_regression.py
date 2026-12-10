"""Sanitized regression tests for profile directory Explore routing, pagination, and native adapters."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
from bs4 import BeautifulSoup
from selectolax.lexbor import LexborHTMLParser

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.test_video_portal_engine import _write_synthetic_portal_config


def _configure_explore_portal(tmp_path: Path, *, page_base_zero: bool = True) -> Path:
    cfg_path = _write_synthetic_portal_config(tmp_path)
    payload = json.loads(cfg_path.read_text(encoding="utf-8"))
    vp = payload["videoPortals"][0]
    vp["routing"]["creatorPrefixes"] = ["/profiles/", "/models/", "/creators/"]
    vp["routing"]["directoryPrefixes"] = ["/categories", "/channels", "/models", "/tags", "/creators"]
    page_token = "{page_zero}" if page_base_zero else "{page}"
    vp["browse"]["pageBaseZero"] = page_base_zero
    vp["browse"]["directories"] = {
        "artists": {
            "pathTemplate": f"/models/{page_token}",
            "cardSelector": ".portal-dir-card",
            "linkSelector": ".profile-name a[href], .thumb-under a[href]",
            "titleSelector": ".profile-name",
            "rankSelector": ".profile-name strong",
            "thumbSelector": "img",
            "countSelector": ".with-sub",
            "pageBaseZero": page_base_zero,
        },
        "creators": {
            "pathTemplate": f"/creators/{page_token}",
            "cardSelector": ".portal-dir-card",
            "linkSelector": ".profile-name a[href]",
            "titleSelector": ".profile-name",
            "pageBaseZero": page_base_zero,
        },
        "categories": {
            "pathTemplate": "/c",
            "cardSelector": ".portal-dir-card",
            "linkSelector": "a[href]",
            "titleSelector": ".profile-name",
            "pageBaseZero": page_base_zero,
        },
        "tags": {
            "pathTemplate": "/tags",
            "cardSelector": ".portal-dir-card",
            "linkSelector": "a[href]",
            "titleSelector": ".profile-name",
            "pageBaseZero": page_base_zero,
        },
    }
    payload["nativeAdapters"] = [
        {
            "id": "portal_grid",
            "displayName": "Portal Grid",
            "originUrl": "https://www.portal-grid.example",
            "canonicalHost": "www.portal-grid.example",
            "domains": ["portal-grid.example", "www.portal-grid.example"],
            "mediaDomains": ["media.portal-grid-cdn.example"],
        },
        {
            "id": "portal_tube",
            "displayName": "Portal Tube",
            "originUrl": "https://www.portal-tube.example",
            "canonicalHost": "www.portal-tube.example",
            "domains": ["portal-tube.example", "www.portal-tube.example"],
            "mediaDomains": ["media.portal-tube-cdn.example"],
        },
        {
            "id": "portal_state",
            "displayName": "Portal State",
            "originUrl": "https://portal-state.example",
            "canonicalHost": "portal-state.example",
            "domains": ["portal-state.example", "www.portal-state.example"],
            "mediaDomains": ["media.portal-state-cdn.example"],
        },
    ]
    cfg_path.write_text(json.dumps(payload), encoding="utf-8")
    return cfg_path


@pytest.mark.parametrize(
    ("url", "expected_kind", "expected_entity"),
    [
        ("https://portal.example/creators", "directory", "directory"),
        ("https://portal.example/channels", "directory", "directory"),
        ("https://portal.example/creators/2", "directory", "directory"),
        ("https://portal.example/models", "directory", "directory"),
        ("https://portal.example/models/4", "directory", "directory"),
        ("https://portal.example/models/alice-one", "profile", "creator"),
        ("https://portal.example/creators/alice-one?page=2", "profile", "creator"),
        ("https://portal.example/creators/alice-one/2", "profile", "creator"),
        ("https://portal.example/c/cinema-hd", "profile", "category"),
        ("https://portal.example/tags/hdr-clips", "profile", "tag"),
        ("https://portal.example/profiles/alice-one", "profile", "creator"),
        ("https://portal.example/channels/studio-alpha", "profile", "channel"),
    ],
)
def test_dynamic_portal_directory_vs_profile_matrix(tmp_path, monkeypatch, url, expected_kind, expected_entity):
    cfg_path = _configure_explore_portal(tmp_path)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
    from src.server.profile_directory_manifest import DynamicVideoPortalDirectoryAdapter
    from src.server.video_portal_engine import detect_portal_entity_kind

    load_connector_bundle(force_reload=True)
    desc = get_connector_descriptor("vid_portal")
    adapter = DynamicVideoPortalDirectoryAdapter(desc)

    assert detect_portal_entity_kind(url, desc) == expected_entity
    assert adapter.recognize(url) == expected_kind


@pytest.mark.parametrize(
    ("url", "expected_adapter", "expected_kind"),
    [
        ("https://portal-grid.example/pornstar-list/", "portal_grid", "directory"),
        ("https://portal-grid.example/pornstar-list/shemale/", "portal_grid", "directory"),
        ("https://portal-grid.example/pornstar/alice-one/", "portal_grid", "profile"),
        ("https://portal-state.example/models/2", "portal_state", "directory"),
        ("https://portal-state.example/models/alice-one", "portal_state", "profile"),
        ("https://portal-state.example/channels/2", "portal_state", "directory"),
        ("https://portal-state.example/channels/studio-alpha", "portal_state", "profile"),
        ("https://portal-tube.example/channels", "portal_tube", "directory"),
        ("https://portal-tube.example/channels/studio-alpha", "portal_tube", "profile"),
    ],
)
def test_native_adapters_directory_vs_profile_matrix(tmp_path, monkeypatch, url, expected_adapter, expected_kind):
    cfg_path = _configure_explore_portal(tmp_path)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import load_connector_bundle
    from src.server.profile_directory_manifest import recognize_profile_input

    load_connector_bundle(force_reload=True)
    adapter, kind = recognize_profile_input(url)
    assert adapter.adapter_id == expected_adapter
    assert kind == expected_kind


def test_dynamic_adapter_pagination_through_last_page_and_filters(tmp_path, monkeypatch):
    cfg_path = _configure_explore_portal(tmp_path, page_base_zero=True)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
    from src.server.profile_directory_manifest import DynamicVideoPortalDirectoryAdapter

    load_connector_bundle(force_reload=True)
    desc = get_connector_descriptor("vid_portal")
    adapter = DynamicVideoPortalDirectoryAdapter(desc)

    # Page 1 normalization (zero-based path suffix /0 and ?page=0 / ?p=0; ?p=1 / ?page=1 is page 2!)
    assert adapter.normalize_url("https://portal.example/models/0") == "https://portal.example/models"
    assert adapter.normalize_url("https://portal.example/models?page=0") == "https://portal.example/models"
    assert adapter.normalize_url("https://portal.example/models?p=0&sort=top") == "https://portal.example/models?sort=top"
    assert adapter.normalize_url("https://portal.example/models?p=1") == "https://portal.example/models?p=1"
    assert adapter.normalize_url("https://portal.example/models?page=1&sort=top") == "https://portal.example/models?page=1&sort=top"
    assert adapter.page_number("https://portal.example/models?p=1") == 2
    assert adapter.page_number(adapter.normalize_url("https://portal.example/models?p=1")) == 2
    assert adapter.normalize_url("https://portal.example/models/1") == "https://portal.example/models/1"

    # Context URL preserves sorted non-pagination filter params
    assert (
        adapter.context_url("https://portal.example/models/4?sort=top&country=br&page=5")
        == "https://portal.example/models?country=br&sort=top"
    )
    assert (
        adapter.context_url("https://portal.example/models?country=br&p=3&sort=top")
        == "https://portal.example/models?country=br&sort=top"
    )

    def _page_html(page_idx_1based: int, total_pages: int = 5) -> str:
        name = "Zara LastPage" if page_idx_1based == total_pages else f"Model Page {page_idx_1based}"
        slug = "zara-lastpage" if page_idx_1based == total_pages else f"model-page-{page_idx_1based}"
        nav_parts = []
        if page_idx_1based > 1:
            prev_href = "/models" if page_idx_1based == 2 else f"/models/{page_idx_1based - 2}"
            nav_parts.append(f'<a rel="prev" href="{prev_href}">Prev</a>')
        for p in range(1, total_pages + 1):
            if p == page_idx_1based:
                nav_parts.append(f'<span class="active">{p}</span>')
            else:
                href = "/models" if p == 1 else f"/models/{p - 1}"
                nav_parts.append(f'<a href="{href}">{p}</a>')
        if page_idx_1based < total_pages:
            nav_parts.append(f'<a rel="next" href="/models/{page_idx_1based}">Next</a>')
        # Include an out-of-context link that must be filtered out
        nav_parts.append('<a href="/creators/2">Other Context</a>')
        return f"""
        <div class="portal-grid">
          <div class="portal-dir-card">
            <img src="https://cdn.portal.example/{slug}.jpg" />
            <div class="thumb-under">
              <p class="profile-name"><strong>#{page_idx_1based}</strong> <a href="/models/{slug}">{name}</a></p>
              <span class="with-sub">{10 * page_idx_1based} videos</span>
            </div>
          </div>
        </div>
        <nav class="pagination">{''.join(nav_parts)}</nav>
        """

    # Walk pages 1 -> 5
    current_url = "https://portal.example/models"
    visited_pages = []
    for expected_page in range(1, 6):
        page = adapter.parse(current_url, _page_html(expected_page))
        visited_pages.append((page.pagination.current_page, page.items[0].name))
        assert page.pagination.current_page == expected_page
        assert page.pagination.reported_total == 5
        assert page.source_url == "https://portal.example/models"
        assert page.capabilities.all_url == "https://portal.example/models"
        assert page.capabilities.query_url == "https://portal.example/models"
        assert all("/creators" not in link.url for link in page.pagination.links)
        assert all(link.url != page.page_url for link in page.pagination.links)
        if expected_page == 1:
            assert page.pagination.previous_url is None
            assert page.pagination.next_url == "https://portal.example/models/1"
            assert page.pagination.has_more is True
            assert page.directory_complete is False
        elif expected_page < 5:
            expected_prev = "https://portal.example/models" if expected_page == 2 else f"https://portal.example/models/{expected_page - 2}"
            assert page.pagination.previous_url == expected_prev
            assert page.pagination.next_url == f"https://portal.example/models/{expected_page}"
            assert page.pagination.has_more is True
            assert page.directory_complete is False
        else:
            assert page.items[0].name == "Zara LastPage"
            assert page.pagination.previous_url == "https://portal.example/models/3"
            assert page.pagination.next_url is None
            assert page.pagination.has_more is False
            assert page.directory_complete is False
        if page.pagination.next_url:
            current_url = page.pagination.next_url

    assert visited_pages == [
        (1, "Model Page 1"),
        (2, "Model Page 2"),
        (3, "Model Page 3"),
        (4, "Model Page 4"),
        (5, "Zara LastPage"),
    ]


def test_dynamic_adapter_one_based_query_page_regex(tmp_path, monkeypatch):
    cfg_path = _configure_explore_portal(tmp_path, page_base_zero=False)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
    from src.server.profile_directory_manifest import DynamicVideoPortalDirectoryAdapter

    load_connector_bundle(force_reload=True)
    desc = get_connector_descriptor("vid_portal")
    # Clear videoCards.pageHrefRegex so default regex in parse_portal_directory_items is exercised
    desc.video_cards.pop("pageHrefRegex", None)
    adapter = DynamicVideoPortalDirectoryAdapter(desc)

    assert adapter.normalize_url("https://portal.example/models/1") == "https://portal.example/models"
    assert adapter.page_number("https://portal.example/models?page=3&sort=top") == 3

    html = """
    <div class="portal-grid">
      <div class="portal-dir-card">
        <p class="profile-name"><a href="/models/alice-one">Alice One</a></p>
      </div>
    </div>
    <div class="pagination">
      <a href="/models?page=2&sort=top">2</a>
      <a href="/models?page=4&sort=top">4</a>
    </div>
    """
    page = adapter.parse("https://portal.example/models?page=3&sort=top", html)
    assert page.pagination.current_page == 3
    assert page.pagination.previous_url == "https://portal.example/models?page=2&sort=top"
    assert page.pagination.next_url == "https://portal.example/models?page=4&sort=top"
    assert page.pagination.reported_total == 4
    assert page.source_url == "https://portal.example/models"
    assert page.capabilities.all_url == "https://portal.example/models"
    assert page.capabilities.query_url == "https://portal.example/models?sort=top"


def test_portal_state_route_filters_and_native_media_domains(tmp_path, monkeypatch):
    cfg_path = _configure_explore_portal(tmp_path)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import load_connector_bundle
    from src.server.profile_directory_manifest import (
        PortalGridDirectoryAdapter,
        PortalStateDirectoryAdapter,
        PortalTubeDirectoryAdapter,
    )

    load_connector_bundle(force_reload=True)

    # 1. PortalStateDirectoryAdapter route filter links + mediaDomains _image
    state_adapter = PortalStateDirectoryAdapter()
    state_html = """
    <html><body>
      <a href="/pornstars/all/categories/hd-stars">HD Stars</a>
      <div data-name="Alice State">
        <a data-role="pornstar-link" href="/pornstars/alice-state">Alice State</a>
        <img data-src="https://media.portal-state-cdn.example/avatars/alice.jpg" />
      </div>
      <nav class="desktop-pagination"><a href="/pornstars/2">2</a></nav>
    </body></html>
    """
    state_page = state_adapter.parse("https://portal-state.example/pornstars", state_html)
    assert state_page.items[0].image_url == "https://media.portal-state-cdn.example/avatars/alice.jpg"

    cats = state_page.capabilities.category_links
    assert cats["categories/hd-stars"] == "https://portal-state.example/pornstars/all/categories/hd-stars"
    for code in ("us", "br", "jp", "gb", "ru", "de", "fr", "it", "es", "cz", "ca", "co", "mx", "au", "hu", "nl", "pl", "ar", "ve"):
        assert cats[f"country_{code}"] == f"https://portal-state.example/pornstars/all/countries/{code}"
    assert cats["format_4k"] == "https://portal-state.example/pornstars/all/4k"
    assert cats["format_vr"] == "https://portal-state.example/pornstars/all/vr"
    assert cats["pornstars"] == "https://portal-state.example/pornstars"
    assert cats["top_br"] == "https://portal-state.example/pornstars/top/br"
    assert cats["creators"] == "https://portal-state.example/creators"
    assert cats["celebrities"] == "https://portal-state.example/celebrities"

    # Untrusted image host still rejected
    evil_state_card = LexborHTMLParser('<div><img src="https://evil.example/x.jpg" /></div>').css_first("div")
    assert state_adapter._image("https://portal-state.example/pornstars", evil_state_card) is None

    # 2. PortalTubeDirectoryAdapter _image with mediaDomains
    tube_adapter = PortalTubeDirectoryAdapter()
    tube_card = LexborHTMLParser(
        '<li class="performerCard"><img data-thumb_url="https://media.portal-tube-cdn.example/p/1.jpg" /></li>'
    ).css_first("li")
    assert tube_adapter._image("https://www.portal-tube.example/pornstars", tube_card) == "https://media.portal-tube-cdn.example/p/1.jpg"
    evil_tube_card = LexborHTMLParser('<li><img src="https://evil.example/x.jpg" /></li>').css_first("li")
    assert tube_adapter._image("https://www.portal-tube.example/pornstars", evil_tube_card) is None

    # 3. PortalGridDirectoryAdapter shemale category + _image with mediaDomains
    grid_adapter = PortalGridDirectoryAdapter()
    grid_html = """
    <div class="pornstar-list-results">
      <div class="mbprofile">
        <a href="/pornstar/nova-star/"><img data-src="https://media.portal-grid-cdn.example/t/nova.jpg" /></a>
        <div class="mbtit">Nova Star</div>
      </div>
    </div>
    """
    grid_page = grid_adapter.parse("https://portal-grid.example/pornstar-list/shemale/", grid_html)
    assert grid_page.capabilities.active_category == "shemale"
    assert grid_page.items[0].gender == "trans"
    assert grid_page.items[0].image_url == "https://media.portal-grid-cdn.example/t/nova.jpg"
    evil_grid_card = BeautifulSoup('<div><img src="https://evil.example/x.jpg" /></div>', "html.parser").div
    assert grid_adapter._image("https://www.portal-grid.example/pornstar-list/", evil_grid_card) is None


def test_dynamic_adapter_zero_based_query_pagination_and_query_template(tmp_path, monkeypatch):
    cfg_path = _configure_explore_portal(tmp_path, page_base_zero=True)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
    from src.server.profile_directory_manifest import DynamicVideoPortalDirectoryAdapter

    load_connector_bundle(force_reload=True)
    desc = get_connector_descriptor("vid_portal")
    desc.video_cards.pop("pageHrefRegex", None)
    desc.browse["directories"]["artists"]["pathTemplate"] = "/models?p={page_zero}"
    adapter = DynamicVideoPortalDirectoryAdapter(desc)

    assert adapter._match_dir_kind("/models") == "artists"
    assert adapter.normalize_url("https://portal.example/models?p=0") == "https://portal.example/models"
    assert adapter.normalize_url("https://portal.example/models?p=1") == "https://portal.example/models?p=1"

    html_p1 = '''
    <div class="portal-grid">
      <div class="portal-dir-card"><p class="profile-name"><a href="/models/alpha-one">Alpha One</a></p></div>
    </div>
    <nav class="pagination">
      <a href="/models?p=1">2</a>
      <a href="/models?p=2">3</a>
      <a rel="next" href="/models?p=1">Next</a>
    </nav>
    '''
    page1 = adapter.parse("https://portal.example/models", html_p1)
    assert page1.pagination.current_page == 1
    assert page1.pagination.next_url == "https://portal.example/models?p=1"
    assert [link.page for link in page1.pagination.links] == [2, 3]
    assert page1.pagination.reported_total == 3

    html_p2 = '''
    <div class="portal-grid">
      <div class="portal-dir-card"><p class="profile-name"><a href="/models/beta-two">Beta Two</a></p></div>
    </div>
    <nav class="pagination">
      <a rel="prev" href="/models?p=0">Prev</a>
      <a href="/models?p=0">1</a>
      <a href="/models?p=2">3</a>
      <a rel="next" href="/models?p=2">Next</a>
    </nav>
    '''
    page2 = adapter.parse(page1.pagination.next_url, html_p2)
    assert page2.pagination.current_page == 2
    assert page2.pagination.previous_url == "https://portal.example/models"
    assert page2.pagination.next_url == "https://portal.example/models?p=2"


def test_dynamic_adapter_filtered_query_preserves_filter_on_pagination_and_rejects_foreign_links(
    tmp_path, monkeypatch
):
    cfg_path = _configure_explore_portal(tmp_path, page_base_zero=True)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
    from src.server.profile_directory_manifest import DynamicVideoPortalDirectoryAdapter

    load_connector_bundle(force_reload=True)
    desc = get_connector_descriptor("vid_portal")
    desc.video_cards.pop("pageHrefRegex", None)
    adapter = DynamicVideoPortalDirectoryAdapter(desc)

    def _html_for_page(page_1based: int) -> str:
        name = "Zara FilteredLast" if page_1based == 3 else f"Model Filtered {page_1based}"
        slug = "zara-filtered-last" if page_1based == 3 else f"model-filtered-{page_1based}"
        nav_links = []
        if page_1based == 1:
            nav_links.append('<span class="active">1</span>')
            nav_links.append('<a rel="next" href="/models?page=1">2</a>')
            nav_links.append('<a href="/models?page=2">3</a>')
        elif page_1based == 2:
            nav_links.append('<a rel="prev" href="/models?page=0">1</a>')
            nav_links.append('<span class="active">2</span>')
            nav_links.append('<a rel="next" href="/models?page=2">3</a>')
        else:
            nav_links.append('<a href="/models?page=0">1</a>')
            nav_links.append('<a rel="prev" href="/models?page=1">2</a>')
            nav_links.append('<span class="active">3</span>')
        # Forbidden links that must be strictly rejected
        nav_links.append('<a href="/creators?page=1">Other Section</a>')
        nav_links.append('<a href="https://evil.example/models?page=1">Other Origin</a>')
        nav_links.append('<a href="/models?sort=new&page=1">Conflicting Filter</a>')
        return f"""
        <div class="portal-grid">
          <div class="portal-dir-card">
            <img src="https://cdn.portal.example/{slug}.jpg" />
            <div class="thumb-under">
              <p class="profile-name"><a href="/models/{slug}">{name}</a></p>
            </div>
          </div>
        </div>
        <nav class="pagination">{''.join(nav_links)}</nav>
        """

    # 1. Filtered walk: /models?gender=female -> page 1 -> page 2 -> page 3
    p1 = adapter.parse("https://portal.example/models?gender=female", _html_for_page(1))
    assert p1.pagination.current_page == 1
    assert p1.pagination.previous_url is None
    assert p1.pagination.next_url == "https://portal.example/models?gender=female&page=1"
    assert [(l.page, l.url) for l in p1.pagination.links] == [
        (2, "https://portal.example/models?gender=female&page=1"),
        (3, "https://portal.example/models?gender=female&page=2"),
    ]
    assert p1.pagination.has_more is True
    assert p1.capabilities.all_url == "https://portal.example/models"
    assert p1.capabilities.query_url == "https://portal.example/models?gender=female"

    p2 = adapter.parse(p1.pagination.next_url, _html_for_page(2))
    assert p2.pagination.current_page == 2
    assert p2.pagination.previous_url == "https://portal.example/models?gender=female"
    assert p2.pagination.next_url == "https://portal.example/models?gender=female&page=2"
    assert [(l.page, l.url) for l in p2.pagination.links] == [
        (1, "https://portal.example/models?gender=female"),
        (3, "https://portal.example/models?gender=female&page=2"),
    ]
    assert p2.pagination.has_more is True

    p3 = adapter.parse(p2.pagination.next_url, _html_for_page(3))
    assert p3.pagination.current_page == 3
    assert p3.items[0].name == "Zara FilteredLast"
    assert p3.pagination.previous_url == "https://portal.example/models?gender=female&page=1"
    assert p3.pagination.next_url is None
    assert [(l.page, l.url) for l in p3.pagination.links] == [
        (1, "https://portal.example/models?gender=female"),
        (2, "https://portal.example/models?gender=female&page=1"),
    ]
    assert p3.pagination.has_more is False
    assert p3.pagination.reported_total == 3

    for page in (p1, p2, p3):
        urls = [l.url for l in page.pagination.links]
        assert all("/creators" not in u for u in urls)
        assert all("evil.example" not in u for u in urls)
        assert all("sort=new" not in u for u in urls)

    # 2. Same HTML without filter: /models -> page 1 -> page 2 -> page 3
    u1 = adapter.parse("https://portal.example/models", _html_for_page(1))
    assert u1.pagination.current_page == 1
    assert u1.pagination.previous_url is None
    assert u1.pagination.next_url == "https://portal.example/models?page=1"
    assert [(l.page, l.url) for l in u1.pagination.links] == [
        (2, "https://portal.example/models?page=1"),
        (3, "https://portal.example/models?page=2"),
    ]

    u2 = adapter.parse(u1.pagination.next_url, _html_for_page(2))
    assert u2.pagination.current_page == 2
    assert u2.pagination.previous_url == "https://portal.example/models"
    assert u2.pagination.next_url == "https://portal.example/models?page=2"

    u3 = adapter.parse(u2.pagination.next_url, _html_for_page(3))
    assert u3.pagination.current_page == 3
    assert u3.items[0].name == "Zara FilteredLast"
    assert u3.pagination.previous_url == "https://portal.example/models?page=1"
    assert u3.pagination.next_url is None
    assert u3.pagination.has_more is False
    assert u3.pagination.reported_total == 3
