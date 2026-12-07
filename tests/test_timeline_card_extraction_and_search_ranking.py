"""Anti-regression tests for Phase 2 & Phase 3: real card extraction, no thumbnail-as-avatar, and BM25 search ranking."""
from __future__ import annotations

from selectolax.lexbor import LexborHTMLParser


def test_infer_card_selector_climbs_out_of_inner_thumbnail_wrapper():
    from src.server.connector_autodiscover import _infer_card_selector

    html = """
    <html><body>
      <div class="grid">
        <div class="video-card">
          <div class="thumb-wrap"><a href="/watch/v1"><img src="https://cdn.portal.example/1.jpg" /><span>12:14</span></a></div>
          <h3><a href="/watch/v1">Studio Lighting Setup Tutorial</a></h3>
          <a href="/profile/clara">Clara Motion</a>
        </div>
        <div class="video-card">
          <div class="thumb-wrap"><a href="/watch/v2"><img src="https://cdn.portal.example/2.jpg" /><span>06:43</span></a></div>
          <h3><a href="/watch/v2">Modular Synthwave Jam Session</a></h3>
          <a href="/profile/lucas">Lucas Synth</a>
        </div>
      </div>
    </body></html>
    """
    sel, total_imgs, dur_cards = _infer_card_selector(LexborHTMLParser(html))
    assert sel == "div.video-card"
    assert total_imgs == 2
    assert dur_cards == 2


def test_parse_portal_video_cards_never_uses_duration_as_title_and_extracts_generic_creator():
    from src.server.connector_registry import VideoPortalDescriptor
    from src.server.video_portal_engine import parse_portal_video_cards

    desc = VideoPortalDescriptor(
        id="auto_portal",
        display_name="StreamHub",
        canonical_origin="https://streamhub.example",
        domains=("streamhub.example",),
        auto_discovered=True,
        routing={
            "videoIdRegex": r"/watch/([A-Za-z0-9_-]+)",
            "videoPathPrefixes": ["/watch/"],
            "creatorPrefixes": ["/profile/", "/model/"],
            "channelPrefixes": ["/channels/"],
        },
        video_cards={
            "cardSelector": "div.video-card",
            "titleLinkSelector": "a[href]",
            "thumbSelector": "img",
            "thumbSrcAttrs": ["data-src", "src"],
        },
    )

    html = """
    <html><body>
      <div class="video-card">
        <div class="thumb-wrap">
          <a href="/watch/v101"><img data-src="https://cdn.streamhub.example/t101.jpg" alt="Sunset Color Grading" /><span>12:14</span><span>720p</span></a>
        </div>
        <div class="meta">
          <h4><a href="/watch/v101">Sunset Color Grading Breakdown</a></h4>
          <a href="/profile/clara-motion"><img src="https://cdn.streamhub.example/av-clara.jpg" />Clara Motion</a>
        </div>
      </div>
      <div class="video-card">
        <div class="thumb-wrap">
          <a href="/watch/v102/analog-synth-night-session"><img data-src="https://cdn.streamhub.example/t102.jpg" /><span>06:43</span></a>
        </div>
      </div>
    </body></html>
    """
    cards = parse_portal_video_cards(html, "https://streamhub.example/", desc)
    assert len(cards) == 2

    c1 = cards[0]
    assert c1["title"] == "Sunset Color Grading Breakdown"
    assert c1["duration"] == "12:14"
    assert c1["resolution"] == "720p"
    assert c1["authorName"] == "Clara Motion"
    assert c1["authorUrl"] == "https://streamhub.example/profile/clara-motion"
    assert c1["authorAvatar"] == "https://cdn.streamhub.example/av-clara.jpg"

    c2 = cards[1]
    assert c2["title"] != "06:43"
    assert "Analog Synth" in c2["title"]
    assert c2["duration"] == "6:43"
    assert c2["authorAvatar"] == ""


def test_make_item_entry_never_copies_thumbnail_into_creator_avatar():
    from src.server.timeline_search_providers import make_item_entry

    source_only = make_item_entry(
        source_id="auto_portal",
        item_id="auto_portal:1",
        item_type="video",
        title="Real Video Title",
        original_url="https://streamhub.example/watch/1",
        thumbnail="https://cdn.streamhub.example/thumb1.jpg",
        creator_name="",
        creator_avatar="",
        neutral_label="StreamHub",
    )
    assert source_only["creatorAvatar"] == ""
    assert source_only["creatorAvatar"] != source_only["thumbnail"]
    assert source_only["creatorAttribution"] == "source_only"
    assert source_only["creatorHandle"] == ""

    verified = make_item_entry(
        source_id="auto_portal",
        item_id="auto_portal:2",
        item_type="video",
        title="Real Video Title 2",
        original_url="https://streamhub.example/watch/2",
        thumbnail="https://cdn.streamhub.example/thumb2.jpg",
        creator_name="Clara Motion",
        creator_avatar="https://cdn.streamhub.example/av2.jpg",
        source_page="https://streamhub.example/profile/clara",
    )
    assert verified["creatorAvatar"] == "https://cdn.streamhub.example/av2.jpg"
    assert verified["creatorAttribution"] == "verified"
    assert verified["creatorHandle"] == "@claramotion"


def test_bm25_lexical_ranking_beats_partial_and_zero_match_items():
    from src.server.timeline_search_ranking import score_search_item_relevance

    exact_title = {
        "id": "v1",
        "title": "Analog Synth Color Grading Workshop",
        "creatorName": "Clara Motion",
        "thumbnail": "https://cdn.streamhub.example/v1.jpg",
    }
    slug_only = {
        "id": "v2",
        "title": "Studio Lighting Overview",
        "originalUrl": "https://streamhub.example/watch/analog-synth",
        "creatorName": "Lucas",
        "thumbnail": "https://cdn.streamhub.example/v2.jpg",
    }
    unrelated_rich = {
        "id": "v3",
        "title": "Cooking Sourdough Bread in 10 Minutes",
        "creatorName": "Verified Baker",
        "creatorAttribution": "verified",
        "thumbnail": "https://cdn.streamhub.example/v3.jpg",
        "creatorAvatar": "https://cdn.streamhub.example/av3.jpg",
    }

    s1 = score_search_item_relevance(exact_title, "analog synth")
    s2 = score_search_item_relevance(slug_only, "analog synth")
    s3 = score_search_item_relevance(unrelated_rich, "analog synth")

    assert s1 > s2 > 0.0
    assert s3 == 0.0


def test_anti_noise_filter_drops_homepage_fallback_dump_and_preserves_matches():
    from src.server.timeline_search_ranking import filter_and_rank_search_items

    items_by_source = {
        "noisy_portal": [
            {"id": f"n{i}", "title": f"Trending Homepage Clip {i}", "originalUrl": f"https://portal.example/w/{i}"}
            for i in range(5)
        ],
        "good_portal": [
            {"id": "g1", "title": "Synthwave Analog Session", "originalUrl": "https://streamhub.example/w/g1"},
            {"id": "g2", "title": "Random Offtopic Video", "originalUrl": "https://streamhub.example/w/g2"},
        ],
    }

    ranked, filtered_noise = filter_and_rank_search_items(items_by_source, "synthwave")
    assert [item["id"] for item in ranked] == ["g1"]
    assert filtered_noise == 6
    assert ranked[0]["relevanceScore"] > 0.0

    dump_only = {
        "noisy_only": [
            {"id": f"d{i}", "title": f"Generic Homepage Entry {i}", "originalUrl": f"https://portal.example/w/d{i}"}
            for i in range(5)
        ]
    }
    ranked_dump, filtered_dump = filter_and_rank_search_items(dump_only, "synthwave")
    assert ranked_dump == []
    assert filtered_dump == 5


def test_search_ranking_sort_modes_and_source_diversity_interleaving():
    from src.server.timeline_search_ranking import filter_and_rank_search_items

    items_by_source = {
        "src_a": [
            {"id": "a1", "title": "Lunar Eclipse Guide", "publishedAt": 1700000100, "views": 1200},
            {"id": "a2", "title": "Lunar Eclipse Guide Part 2", "publishedAt": 1700000500, "views": "4.5K"},
        ],
        "src_b": [
            {"id": "b1", "title": "Lunar Eclipse Guide Mix", "publishedAt": 1700000300, "views": 9000},
        ],
    }

    rel_ranked, _ = filter_and_rank_search_items(items_by_source, "lunar eclipse guide", sort_by="relevance")
    assert [item["id"] for item in rel_ranked[:2]] == ["a1", "b1"]

    recent_ranked, _ = filter_and_rank_search_items(items_by_source, "lunar eclipse guide", sort_by="recent")
    assert [item["id"] for item in recent_ranked] == ["a2", "b1", "a1"]

    popular_ranked, _ = filter_and_rank_search_items(items_by_source, "lunar eclipse guide", sort_by="popular")
    assert [item["id"] for item in popular_ranked] == ["b1", "a2", "a1"]


def test_omni_search_endpoint_filters_noise_annotates_score_and_sorts_recent(monkeypatch):
    from fastapi.testclient import TestClient
    from src.server import server as server_mod
    from src.server import timeline_omni_service as omni_mod
    from src.server.timeline_search_providers import SearchPageResult, SearchProviderCapabilities

    class _RankingMockProvider:
        def __init__(self, source_id: str, items: list[dict]):
            self.capabilities = SearchProviderCapabilities(
                source_id=source_id,
                display_name=source_id.title(),
                categories=("videos",),
                supports_live_connector=False,
            )
            self._items = items

        def available(self) -> bool:
            return True

        async def search(self, client, query, category, cursor=None, options=None):
            return SearchPageResult(
                source_id=self.capabilities.source_id,
                category=category,
                items=list(self._items),
                next_cursor=None,
                has_more=False,
            )

    omni_mod._OMNI_SEARCH_CACHE.clear()
    providers = [
        _RankingMockProvider(
            "noisy_src",
            [
                {
                    "id": f"noisy_src:n{i}",
                    "type": "video",
                    "source": "noisy_src",
                    "title": f"Unrelated Trending Clip {i}",
                    "originalUrl": f"https://catalog.example/n/{i}",
                    "thumbnail": f"https://cdn.catalog.example/n{i}.jpg",
                }
                for i in range(4)
            ],
        ),
        _RankingMockProvider(
            "clean_src",
            [
                {
                    "id": "clean_src:old",
                    "type": "video",
                    "source": "clean_src",
                    "title": "Aurora Timelapse 4K",
                    "originalUrl": "https://streamhub.example/w/old",
                    "thumbnail": "https://cdn.streamhub.example/old.jpg",
                    "publishedAt": 1700000100,
                },
                {
                    "id": "clean_src:new",
                    "type": "video",
                    "source": "clean_src",
                    "title": "Aurora Timelapse Night Sky",
                    "originalUrl": "https://streamhub.example/w/new",
                    "thumbnail": "https://cdn.streamhub.example/new.jpg",
                    "publishedAt": 1700000900,
                },
            ],
        ),
    ]
    monkeypatch.setattr(omni_mod, "_available_timeline_search_providers", lambda: providers)

    client = TestClient(server_mod.app)
    resp = client.post(
        "/api/profile-hub/timeline/omni-search",
        json={"query": "aurora timelapse", "source": "all", "category": "all", "options": {"sortBy": "recent"}},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["sortBy"] == "recent"
    assert body["filteredNoise"] == 4
    assert [p["id"] for p in body["posts"]] == ["clean_src:new", "clean_src:old"]
    assert all(p["relevanceScore"] > 0 for p in body["posts"])
    assert body["sourceStatus"]["noisy_src"]["count"] == 0
    assert body["sourceStatus"]["clean_src"]["count"] == 2
