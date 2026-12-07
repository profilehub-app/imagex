"""Regression tests for Pornhub JS challenge patching, Xvideos badge filtering, and avatar fallbacks."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, patch

import pytest

from src.server.challenge_solver import (
    HeadlessChromePhantomWrapper,
    apply_ytdlp_challenge_patch,
    solve_challenge_cookie_with_runtime,
)
from src.server.connector_autodiscover import synthesize_descriptor_from_html
from src.server.connector_registry import get_connector_descriptor, load_connector_bundle
from src.server.profile_directory_transport import solve_js_challenge
from src.server.profile_hub_recent import _read_recent_video_portal
from src.server.video_portal_engine import _is_non_title_badge_text, parse_portal_video_cards


def test_challenge_solvers_skip_leading_scripts():
    html = (
        "<html><head><script>window.analytics = true;</script></head>"
        "<body><script>function leastFactor(n){return n;} "
        "function go(){document.cookie='RNKEY=abc123; path=/';} go();</script></body></html>"
    )
    with patch("src.server.profile_cookie_runtime.calculate_cookie_script", return_value={"RNKEY": "abc123"}) as mock_calc:
        assert solve_challenge_cookie_with_runtime(html) == {"RNKEY": "abc123"}
        assert solve_js_challenge(html) == {"RNKEY": "abc123"}
        assert mock_calc.call_count == 2


def test_apply_ytdlp_challenge_patch_patches_pornhub_extractor():
    import yt_dlp.extractor.pornhub as ph_module

    apply_ytdlp_challenge_patch()
    assert ph_module.PhantomJSwrapper is HeadlessChromePhantomWrapper


def test_badge_filter_rejects_resolution_plus_cc():
    assert _is_non_title_badge_text("1080p") is True
    assert _is_non_title_badge_text("1080p CC") is True
    assert _is_non_title_badge_text("720p CC") is True
    assert _is_non_title_badge_text("Real Descriptive Video Title") is False


def _load_vp(tmp_path, monkeypatch, raw_dict):
    cfg = tmp_path / "connectors.json"
    cfg.write_text(json.dumps({"videoPortals": [raw_dict]}), encoding="utf-8")
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    load_connector_bundle(force_reload=True)
    return get_connector_descriptor(raw_dict["id"])


def test_xvideos_card_selector_extracts_real_title_and_author(tmp_path, monkeypatch):
    desc = _load_vp(
        tmp_path,
        monkeypatch,
        {
            "id": "xvideos_com",
            "displayName": "XVIDEOS.COM",
            "domains": ["xvideos.com"],
            "routing": {
                "videoIdRegex": r"/(?:video|videos|watch|clip|clips)[./]([A-Za-z0-9_-]+)",
                "videoPathPrefixes": ["/video.", "/video/", "/videos/"],
                "creatorPrefixes": ["/profiles/"],
            },
            "videoCards": {
                "cardSelector": "div.thumb-block",
                "titleLinkSelector": '.thumb-under p.title a, .thumb-under a[href*="/video"], a[href]',
                "authorSelector": ".thumb-under .metadata a[href], .thumb-under span.name",
                "thumbSelector": "img",
                "thumbSrcAttrs": ["data-src", "src"],
            },
        },
    )
    html = """
    <div class="thumb-block">
      <div class="thumb-inside">
        <div class="thumb">
          <a href="/video.ucmdhko1234/angel_wicky">
            <img data-src="https://cdn.example/1.jpg" />
            <span class="video-hd-mark">1080p CC</span>
          </a>
        </div>
      </div>
      <div class="thumb-under">
        <p class="title"><a href="/video.ucmdhko1234/angel_wicky">Angel Wicky Real Title</a></p>
        <p class="metadata"><a href="/profiles/angel-wicky2"><span class="name">Angel Wicky</span></a></p>
      </div>
    </div>
    """
    cards = parse_portal_video_cards(html, "https://www.xvideos.com/", desc)
    assert len(cards) == 1
    assert cards[0]["title"] == "Angel Wicky Real Title"
    assert cards[0]["authorName"] == "Angel Wicky"


def test_recent_video_portal_does_not_fallback_avatar_to_first_video_thumbnail(tmp_path, monkeypatch):
    desc = _load_vp(
        tmp_path,
        monkeypatch,
        {
            "id": "xvideos_com",
            "displayName": "XVIDEOS.COM",
            "domains": ["xvideos.com"],
            "routing": {
                "videoIdRegex": r"/(?:video|videos|watch|clip|clips)[./]([A-Za-z0-9_-]+)",
                "creatorPrefixes": ["/profiles/"],
            },
            "videoCards": {
                "cardSelector": "div.thumb-block",
                "titleLinkSelector": ".thumb-under p.title a",
                "thumbSelector": "img",
                "thumbSrcAttrs": ["data-src", "src"],
            },
        },
    )
    profile_html = """
    <html><body>
      <h1>Angel Wicky</h1>
      <div class="thumb-block">
        <div class="thumb"><a href="/video.abc123/scene"><img data-src="https://cdn.example/video_thumb.jpg"/></a></div>
        <div class="thumb-under"><p class="title"><a href="/video.abc123/scene">First Video Title</a></p></div>
      </div>
    </body></html>
    """

    class FakeResp:
        status_code = 200
        url = "https://www.xvideos.com/profiles/angel-wicky2"
        text = profile_html

        def raise_for_status(self):
            return None

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, *args, **kwargs):
            return FakeResp()

    with patch("src.server.profile_hub_recent.httpx.AsyncClient", FakeClient):
        result = asyncio.run(_read_recent_video_portal("https://www.xvideos.com/profiles/angel-wicky2", desc))

    assert result["profile_data"]["avatarUrl"] == ""
    assert len(result["canonical_videos"]) == 1


def test_autodiscover_video_id_regex_supports_dot_and_slash():
    html = """
    <html><body>
      <div class="thumb-block"><a href="/video.abc123/one"><img src="https://cdn.example/1.jpg"/><span>10:00</span></a><p class="title"><a href="/video.abc123/one">First sample video title</a></p></div>
      <div class="thumb-block"><a href="/video.def456/two"><img src="https://cdn.example/2.jpg"/><span>12:00</span></a><p class="title"><a href="/video.def456/two">Second sample video title</a></p></div>
      <div class="thumb-block"><a href="/video.ghi789/three"><img src="https://cdn.example/3.jpg"/><span>08:00</span></a><p class="title"><a href="/video.ghi789/three">Third sample video title</a></p></div>
    </body></html>
    """
    res = synthesize_descriptor_from_html(normalized_url="https://www.example-portal.com/", root_html=html)
    assert res is not None
    _, descriptor, _, _ = res
    assert "[./]" in descriptor["routing"]["videoIdRegex"]
