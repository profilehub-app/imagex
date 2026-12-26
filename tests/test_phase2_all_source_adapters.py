"""Unit tests for Phase 2 creator, gallery, forum, Imgur, Pinterest, YouTube, and X adapters."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path

import httpx
import pytest

from src.server import connector_registry
from src.server import creator_watch_adapters as cwa
from src.server.host_quota_governor import HostQuotaGovernor
from src.server.notifications_store import NotificationsStore
from src.server import x_watch_adapter as xwa


NOW = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _reset_adapter_state():
    cwa.HOST_BACKOFF.clear()
    xwa.clear_passive_x_cache()
    yield
    cwa.HOST_BACKOFF.clear()
    xwa.clear_passive_x_cache()


@pytest.mark.asyncio
async def test_youtube_atom_known_channel_id_skips_html_and_separates_shorts():
    seen_urls: list[str] = []
    channel_id = "UC1234567890abcdefghij"
    atom_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom"
          xmlns:yt="http://www.youtube.com/xml/schemas/2015"
          xmlns:media="http://search.yahoo.com/mrss/">
      <entry>
        <yt:videoId>vidLong01</yt:videoId>
        <title>Long Video</title>
        <link rel="alternate" href="https://www.youtube.com/watch?v=vidLong01"/>
        <published>2026-12-25T16:00:00+00:00</published>
        <media:group><media:thumbnail url="https://i.ytimg.com/vi/vidLong01/hqdefault.jpg"/></media:group>
      </entry>
      <entry>
        <yt:videoId>vidShort01</yt:videoId>
        <title>Quick Short</title>
        <link rel="alternate" href="https://www.youtube.com/shorts/vidShort01"/>
        <published>2026-12-25T17:00:00+00:00</published>
      </entry>
    </feed>"""

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        assert "feeds/videos.xml" in str(request.url)
        return httpx.Response(200, content=atom_xml.encode("utf-8"), headers={"ETag": '"yt-e1"'})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_youtube_atom(
            "https://www.youtube.com/@SomeCreator",
            known_channel_id=channel_id,
            client=client,
        )

    # Persisted known_channel_id must skip HTML channel scraping completely
    assert seen_urls == [f"https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}"]
    assert res.adapter == "youtube_atom"
    assert res.tier == "tier_a"
    assert res.resolved_channel_id == channel_id
    assert res.section_orders == {"videos": "verified_latest", "shorts": "verified_latest"}
    by_id = {it.item_id: it for it in res.items}
    assert by_id["vidLong01"].kind == "video"
    assert by_id["vidLong01"].section == "videos"
    assert by_id["vidShort01"].kind == "short"
    assert by_id["vidShort01"].section == "shorts"


@pytest.mark.asyncio
async def test_pinterest_profile_and_board_rss_with_numeric_pin_id():
    seen_urls: list[str] = []
    rss_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <item>
          <title>Minimal Desk</title>
          <link>https://www.pinterest.com/pin/987654321012345/</link>
          <guid>https://www.pinterest.com/pin/987654321012345/</guid>
          <pubDate>Fri, 25 Dec 2026 16:30:00 GMT</pubDate>
          <media:thumbnail url="https://i.pinimg.com/236x/ab/cd/ef.jpg"/>
        </item>
      </channel>
    </rss>"""

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, content=rss_xml.encode("utf-8"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        prof = await cwa.fetch_pinterest_profile("https://www.pinterest.com/alice/", client=client, now=NOW)
        board = await cwa.fetch_pinterest_profile("https://www.pinterest.com/alice/my-desk-board/", client=client, now=NOW)

    assert seen_urls == [
        "https://www.pinterest.com/alice/feed.rss",
        "https://www.pinterest.com/alice/my-desk-board.rss",
    ]
    assert prof.tier == "tier_a"
    assert board.tier == "tier_a"
    assert prof.items[0].item_id == "987654321012345"
    assert prof.items[0].numeric_id == 987654321012345
    assert board.items[0].item_id == "987654321012345"
    assert board.items[0].numeric_id == 987654321012345


def test_imgur_quota_governor_floors_and_header_parsing(tmp_path: Path):
    store = NotificationsStore(tmp_path)
    gov = HostQuotaGovernor(store)

    # Parse X-RateLimit-* headers
    snap = gov.update_imgur_headers(
        {
            "X-RateLimit-ClientLimit": "1000",
            "X-RateLimit-ClientRemaining": "250",
            "X-RateLimit-UserReset": "1893456000",
        },
        now=NOW,
    )
    assert snap is not None
    assert snap["remaining"] == 250
    assert snap["limit_total"] == 1000

    # 25% remaining -> all lanes allowed
    assert gov.allow_imgur_request("low", now=NOW)[0] is True
    assert gov.allow_imgur_request("tier3", now=NOW)[0] is True
    assert gov.allow_imgur_request("high", now=NOW)[0] is True

    # 20% remaining -> LOW blocked, Tier-3 & high allowed
    gov.update_imgur_headers({"X-RateLimit-ClientLimit": "1000", "X-RateLimit-ClientRemaining": "200"}, now=NOW)
    assert gov.allow_imgur_request("low", now=NOW)[0] is False
    assert "imgur_low_floor" in gov.allow_imgur_request("low", now=NOW)[1]
    assert gov.allow_imgur_request("tier3", now=NOW)[0] is True
    assert gov.allow_imgur_request("high", now=NOW)[0] is True

    # 15% remaining -> LOW & Tier-3 blocked, high allowed
    gov.update_imgur_headers({"X-RateLimit-ClientLimit": "1000", "X-RateLimit-ClientRemaining": "150"}, now=NOW)
    assert gov.allow_imgur_request("low", now=NOW)[0] is False
    assert gov.allow_imgur_request("tier3", now=NOW)[0] is False
    assert "imgur_tier3_floor" in gov.allow_imgur_request("tier3", now=NOW)[1]
    assert gov.allow_imgur_request("high", now=NOW)[0] is True

    # 5% remaining -> emergency reserve blocks ALL lanes
    gov.update_imgur_headers({"X-RateLimit-ClientLimit": "1000", "X-RateLimit-ClientRemaining": "50"}, now=NOW)
    assert gov.allow_imgur_request("low", now=NOW)[0] is False
    assert gov.allow_imgur_request("tier3", now=NOW)[0] is False
    assert gov.allow_imgur_request("high", now=NOW)[0] is False
    assert "imgur_emergency_reserve" in gov.allow_imgur_request("high", now=NOW)[1]


@pytest.mark.asyncio
async def test_catalog_entity_parses_undated_albums_and_gifs_order_modes(tmp_path: Path, monkeypatch):
    cfg = {
        "catalogs": [
            {
                "id": "cat_test",
                "displayName": "Test Catalog",
                "baseUrl": "https://cat.example",
                "domains": ["cat.example", "cdn.cat.example"],
                "browse": {
                    "albumPathSegment": "/galleries/",
                    "artistPathSegment": "/artists/",
                    "thumbUpgrade": ["/460/", "/1280/"],
                },
                "selectors": {
                    "tile": "ul#tiles li.thumbwook",
                    "artistPrefixes": ["/artists/"],
                },
            }
        ],
        "forums": [],
        "imageHosts": [],
    }
    cfg_file = tmp_path / "connectors.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_file))
    connector_registry.clear_connector_cache()

    html_body = """
    <html><body>
      <ul id="tiles">
        <li class="thumbwook">
          <a href="https://cat.example/galleries/summer-set-12345/">
            <img src="https://cdn.cat.example/460/12345.jpg" alt="Summer Set" />
          </a>
        </li>
      </ul>
    </body></html>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, html=html_body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        unverified = await cwa.fetch_catalog_entity_head(
            "https://cat.example/artists/alice/",
            client=client,
            now=NOW,
        )
        verified = await cwa.fetch_catalog_entity_head(
            "https://cat.example/artists/alice/recent/",
            client=client,
            now=NOW,
        )

    assert unverified.adapter == "catalog_entity"
    assert unverified.section_orders == {"albums": "unverified_top", "gifs": "unverified_top"}
    assert len(unverified.items) == 1
    assert unverified.items[0].section == "albums"
    assert unverified.items[0].published_at is None
    assert unverified.items[0].numeric_id == 12345

    assert verified.section_orders == {"albums": "verified_latest", "gifs": "verified_latest"}


@pytest.mark.asyncio
async def test_forum_thread_single_hop_and_page_upgrade_with_thumbnail():
    requested: list[str] = []
    page_3_html = """
    <html><body>
      <a href="/threads/demo-topic.42/page-4">4</a>
      <article class="message--post" data-content="post-100" data-author="Alice">
        <time class="u-dt" datetime="2026-12-25T12:00:00+00:00"></time>
        <div class="message-body"><div class="bbWrapper">Old reply</div></div>
      </article>
    </body></html>
    """
    page_4_html = """
    <html><body>
      <article class="message--post" data-content="post-101" data-author="Bob">
        <time class="u-dt" datetime="2026-12-25T17:30:00+00:00"></time>
        <div class="message-body"><div class="bbWrapper">
          New reply with photo <img src="https://cdn.board.example/img/photo1.jpg" />
        </div></div>
      </article>
    </body></html>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested.append(url)
        if url.endswith("/page-3"):
            return httpx.Response(200, html=page_3_html)
        if url.endswith("/page-4"):
            return httpx.Response(200, html=page_4_html)
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_forum_thread(
            "https://board.example/threads/demo-topic.42/",
            last_known_page=3,
            client=client,
            now=NOW,
        )

    # Jumps straight to page-3 (never hits page 1), then upgrades to page-4 when discovered
    assert requested == [
        "https://board.example/threads/demo-topic.42/page-3",
        "https://board.example/threads/demo-topic.42/page-4",
    ]
    assert res.last_known_page == 4
    assert len(res.items) == 1
    assert res.items[0].item_id == "post-101"
    assert res.items[0].numeric_id == 101
    assert res.items[0].thumbnail_url == "https://cdn.board.example/img/photo1.jpg"


@pytest.mark.asyncio
async def test_forum_subforum_rss_first_and_bump_immune_no_stickies():
    requested: list[str] = []
    rss_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title>Fresh Thread</title>
        <link>https://viper.example/threads/555-Fresh-Thread</link>
        <guid>thread-555</guid>
        <pubDate>Fri, 25 Dec 2026 17:00:00 GMT</pubDate>
      </item>
    </channel></rss>"""

    def rss_handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url))
        if "external.php?type=rss2&forumids=10" in str(request.url):
            return httpx.Response(200, content=rss_xml.encode("utf-8"))
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(rss_handler)) as client:
        res = await cwa.fetch_forum_subforum(
            "https://viper.example/forumdisplay.php?f=10",
            client=client,
            now=NOW,
        )

    assert requested == ["https://viper.example/external.php?type=rss2&forumids=10"]
    assert res.tier == "tier_a"
    assert res.items[0].numeric_id == 555

    # HTML parser must ignore stickies and NOT use last-post bump dates
    subforum_html = """
    <html><body>
      <div class="structItem--thread is-sticky">
        <div class="structItem-title"><a href="/threads/rules.1/">Rules</a></div>
      </div>
      <div class="structItem--thread">
        <div class="structItem-title"><a href="/threads/bumped.20/">Bumped Old</a></div>
        <div class="structItem-latestDate"><time datetime="2026-12-25T17:59:00+00:00"></time></div>
      </div>
      <div class="structItem--thread">
        <div class="structItem-title"><a href="/threads/new-one.99/">Brand New</a></div>
        <div class="structItem-startDate"><time datetime="2026-12-25T17:00:00+00:00"></time></div>
      </div>
    </body></html>
    """
    parsed = cwa.parse_forum_subforum_threads_html(subforum_html, "https://forum.example/", now=NOW)
    assert [it.numeric_id for it in parsed] == [20, 99]
    assert parsed[0].published_at is None  # Bump date ignored!
    assert parsed[1].published_at is not None  # Creation date kept!


@pytest.mark.asyncio
async def test_forum_member_detects_login_wall_honestly():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, html="<html><body>You are not logged in or do not have permission.</body></html>")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_forum_member(
            "https://viper.example/members/12345-Uploader/",
            client=client,
            now=NOW,
        )

    assert res.adapter == "forum_member"
    assert res.auth_required is True
    assert res.items == []


@pytest.mark.asyncio
async def test_x_watch_adapter_passive_tap_pinned_and_public_tier_c_fallback():
    xwa.record_passive_x_posts(
        None,
        [
            {
                "id": "1871000000000000002",
                "handle": "AliceDev",
                "name": "Alice",
                "text": "Pinned intro post",
                "date": "2026-01-01T10:00:00+00:00",
                "socialContext": "Pinned",
                "photos": ["https://pbs.twimg.com/media/abc.jpg"],
            },
            {
                "id": "1871000000000000010",
                "handle": "AliceDev",
                "name": "Alice",
                "text": "Fresh post",
                "date": "2026-12-25T17:00:00+00:00",
            },
        ],
    )
    consumed = xwa.consume_passive_x_posts("@alicedev")
    assert len(consumed) == 2
    items, _, auth_req = await xwa.fetch_x_authenticated_profile("alicedev", now=NOW)
    assert auth_req is False
    by_id = {it.item_id: it for it in items}
    assert by_id["1871000000000000002"].is_pinned is True
    assert by_id["1871000000000000010"].is_pinned is False
    assert by_id["1871000000000000010"].numeric_id == 1871000000000000010

    # Dual-engine fallback to public syndication -> honestly tagged tier_c
    next_data = {
        "props": {
            "pageProps": {
                "timeline": {
                    "entries": [
                        {
                            "content": {
                                "tweet": {
                                    "id_str": "1871000000000000099",
                                    "full_text": "Public fallback tweet",
                                    "created_at": "Fri Dec 25 17:15:00 +0000 2026",
                                }
                            }
                        }
                    ]
                }
            }
        }
    }
    synd_html = f'<script id="__NEXT_DATA__">{json.dumps(next_data)}</script>'

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, html=synd_html)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_x_profile(
            "https://x.com/publiconly",
            x_authenticated=False,
            client=client,
            now=NOW,
        )

    assert res.adapter == "x_public"
    assert res.tier == "tier_c"
    assert len(res.items) == 1
    assert res.items[0].item_id == "1871000000000000099"
    assert res.items[0].numeric_id == 1871000000000000099
