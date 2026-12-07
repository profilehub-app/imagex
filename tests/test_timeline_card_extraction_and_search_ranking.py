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
