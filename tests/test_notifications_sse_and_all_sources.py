"""End-to-end tests for SSE payload parity, Imgur adapter, and Viper/Forum thread & subforum watchers."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.creator_watch_adapters import (
    HOST_BACKOFF,
    detect_creator_adapter,
    fetch_creator_recent_items,
    is_adapter_supported_url,
    normalize_forum_thread_url,
    parse_forum_subforum_threads_html,
    parse_forum_thread_posts_html,
    parse_imgur_json,
    parse_published_at,
)
from src.server.notifications_pollers import is_http_watchable_creator, poll_creator_watch
from src.server.notifications_router import create_notifications_router
from src.server.notifications_service import NotificationsService


def _make_service(tmp_path: Path) -> NotificationsService:
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "pt-BR"})
    return svc


def _u(host: str, path: str) -> str:
    return "https://" + host + path


@pytest.mark.parametrize(
    "host,path,source,expected_adapter",
    [
        ("www.youtube.com", "/@SpaceX", "youtube", "youtube_atom"),
        ("x.com", "/SpaceX", "x", "x_public"),
        ("br.pinterest.com", "/nasa/", "pinterest", "pinterest_rss"),
        ("imgur.com", "/user/sarah", "imgur", "imgur_public"),
        ("imgur.com", "/t/cats", "imgur", "imgur_public"),
        ("imgur.com", "/r/pics", "imgur", "imgur_public"),
        ("imgur.com", "/a/abc1234", "imgur", "imgur_public"),
        ("imgur.com", "/gallery/cool-post-xyz9876", "imgur", "imgur_public"),
        ("viper-board.example", "/threads/12345-Model-Collection/page3", "viper", "forum_thread"),
        ("viper-board.example", "/forums/42-Community-Section", "viper", "forum_subforum"),
        ("forum.example.com", "/threads/cool-topic.991/page-4", "xenforo", "forum_thread"),
        ("forum.example.com", "/forums/announcements.12/", "xenforo", "forum_subforum"),
        ("viper-board.example", "/showthread.php?t=555", "viper", "forum_thread"),
        ("viper-board.example", "/forumdisplay.php?f=77", "viper", "forum_subforum"),
    ],
)
def test_all_dedicated_adapters_watchable(host: str, path: str, source: str, expected_adapter: str) -> None:
    url = _u(host, path)
    assert detect_creator_adapter(url, source) == expected_adapter
    assert is_adapter_supported_url(url, source) is True
    assert is_http_watchable_creator({"url": url, "source": source}) is True


@pytest.mark.parametrize(
    "host,path",
    [
        ("imgur.com", "/"),
        ("imgur.com", "/search?q=cats"),
        ("i.imgur.com", "/abc1234.jpg"),
        ("viper-board.example", "/"),
    ],
)
def test_non_watchable_imgur_and_root_forum_urls_rejected(host: str, path: str) -> None:
    assert is_adapter_supported_url(_u(host, path)) is False


def test_normalize_forum_thread_url_strips_vbulletin_and_xenforo_pages() -> None:
    assert (
        normalize_forum_thread_url(_u("viper-board.example", "/threads/12345-Topic/page12#post_99"))
        == _u("viper-board.example", "/threads/12345-Topic")
    )
    assert (
        normalize_forum_thread_url(_u("forum.example.com", "/threads/my-topic.44/page-7#post-555"))
        == _u("forum.example.com", "/threads/my-topic.44")
    )


def test_parse_published_at_supports_forum_dates() -> None:
    now = datetime(2026, 12, 25, 20, 0, tzinfo=timezone.utc)
    today_dt = parse_published_at("Today, 18:30", now=now)
    assert today_dt is not None
    assert (today_dt.year, today_dt.month, today_dt.day, today_dt.hour, today_dt.minute) == (2026, 12, 25, 18, 30)

    yest_dt = parse_published_at("Yesterday, 09:15 PM", now=now)
    assert yest_dt is not None
    assert (yest_dt.day, yest_dt.hour, yest_dt.minute) == (24, 21, 15)

    dmy_dt = parse_published_at("25-12-2026, 14:05", now=now)
    assert dmy_dt == datetime(2026, 12, 25, 14, 5, tzinfo=timezone.utc)


@pytest.mark.asyncio
async def test_imgur_user_and_album_adapter_with_freshness_gate(tmp_path: Path) -> None:
    HOST_BACKOFF.clear()
    now = datetime(2026, 12, 25, 20, 0, tzinfo=timezone.utc)
    ts_old = int((now - timedelta(hours=2)).timestamp())
    ts_new = int((now - timedelta(minutes=2)).timestamp())

    scan_count = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("Authorization", "").startswith("Client-ID ")
        scan_count["n"] += 1
        items = [{"id": "old1", "title": "Old Post", "link": _u("imgur.com", "/gallery/old1"), "datetime": ts_old}]
        if scan_count["n"] >= 2:
            items.insert(
                0,
                {
                    "id": "new2",
                    "title": "Brand New Imgur Album",
                    "link": _u("imgur.com", "/gallery/new2"),
                    "datetime": ts_new,
                    "is_album": True,
                    "cover": "cov99",
                },
            )
        return httpx.Response(200, json={"data": items}, headers={"ETag": f'"v{scan_count["n"]}"'})

    svc = _make_service(tmp_path)
    profile = {"name": "Sarah Imgur", "url": _u("imgur.com", "/user/sarah"), "source": "imgur"}

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        async def _mock_fetch(url: str, **kw):
            return await fetch_creator_recent_items(url, client=client, **kw)

        with (
            patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[profile]),
            patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
            patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
            patch("src.server.notifications_pollers.fetch_creator_recent_items", new=_mock_fetch),
            patch.object(svc, "dispatch_to_channels", return_value={"desktopOsSent": True}),
        ):
            assert await poll_creator_watch(svc, now=now, delay_seconds=0) == 0
            assert svc.get_feed() == []

            assert await poll_creator_watch(svc, now=now + timedelta(minutes=3), delay_seconds=0) == 1
            feed = svc.get_feed()
            assert len(feed) == 1
            assert feed[0]["title"] == "Sarah Imgur"
            assert feed[0]["message"] == "Brand New Imgur Album"
            assert feed[0]["category"] == "creator"
            assert feed[0]["watchUrl"] == _u("imgur.com", "/gallery/new2")

    album_items = parse_imgur_json(
        {
            "title": "My Album",
            "media": [
                {"id": "m1", "url": _u("i.imgur.com", "/m1.jpg"), "created_at": "2026-12-25T19:00:00Z"},
                {"id": "m2", "url": _u("i.imgur.com", "/m2.jpg"), "created_at": "2026-12-25T19:55:00Z"},
            ],
        },
        "album",
        "alb42",
        now=now,
    )
    assert [i.item_id for i in album_items] == ["imgur:alb42:m2", "imgur:alb42:m1"]


@pytest.mark.asyncio
async def test_viper_thread_watcher_detects_new_reply_on_same_last_page_and_preserves_etag(tmp_path: Path) -> None:
    HOST_BACKOFF.clear()
    now = datetime(2026, 12, 25, 20, 0, tzinfo=timezone.utc)
    state = {"has_reply": False}

    page1_html = """
    <html><body>
      <div class="pagination">
        <span>Page 1 of 2</span>
        <a href="/threads/12345-Model-Set/page2">2</a>
      </div>
      <li class="postbitlegacy" id="post_100"><a class="username">OP</a><span class="date">20-12-2026, 10:00</span><blockquote class="postcontent">Opening post</blockquote></li>
    </body></html>
    """

    def page2_html() -> str:
        extra = ""
        if state["has_reply"]:
            extra = (
                '<li class="postbitlegacy" id="post_202">'
                '<a class="username">UploaderX</a>'
                '<span class="date">Today, 19:58</span>'
                '<blockquote class="postcontent">New 4K gallery set uploaded!</blockquote>'
                "</li>"
            )
        return f"""
        <html><body>
          <li class="postbitlegacy" id="post_201">
            <a class="username">MemberA</a>
            <span class="date">Today, 18:00</span>
            <blockquote class="postcontent">Earlier reply</blockquote>
          </li>
          {extra}
        </body></html>
        """

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/page2"):
            etag = '"p2-v2"' if state["has_reply"] else '"p2-v1"'
            if request.headers.get("If-None-Match") == etag:
                return httpx.Response(304, headers={"ETag": etag})
            return httpx.Response(200, text=page2_html(), headers={"ETag": etag})
        assert "If-None-Match" not in request.headers
        return httpx.Response(200, text=page1_html, headers={"ETag": '"p1-static"'})

    svc = _make_service(tmp_path)
    profile = {
        "name": "Model Set Thread",
        "url": _u("viper-board.example", "/threads/12345-Model-Set"),
        "source": "viper",
    }

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        async def _mock_fetch(url: str, **kw):
            return await fetch_creator_recent_items(url, client=client, **kw)

        with (
            patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[profile]),
            patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
            patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
            patch("src.server.notifications_pollers.fetch_creator_recent_items", new=_mock_fetch),
            patch.object(svc, "dispatch_to_channels", return_value={"desktopOsSent": True}),
        ):
            assert await poll_creator_watch(svc, now=now, delay_seconds=0) == 0
            assert svc.get_feed() == []

            assert await poll_creator_watch(svc, now=now + timedelta(minutes=1), delay_seconds=0) == 0

            state["has_reply"] = True
            assert await poll_creator_watch(svc, now=now + timedelta(minutes=2), delay_seconds=0) == 1
            feed = svc.get_feed()
            assert len(feed) == 1
            assert feed[0]["title"] == "Model Set Thread"
            assert "UploaderX" in feed[0]["message"]
            assert feed[0]["watchUrl"].endswith("/page2#post_202")


def test_xenforo_thread_and_subforum_html_parsers_skip_stickies() -> None:
    now = datetime(2026, 12, 25, 20, 0, tzinfo=timezone.utc)
    xf_thread_html = """
    <article class="message message--post" data-content="post-501" data-author="Alice">
      <time class="u-dt" datetime="2026-12-25T19:00:00Z"></time>
      <div class="message-body"><div class="bbWrapper">First post</div></div>
    </article>
    <article class="message message--post" data-content="post-502" data-author="Bob">
      <time class="u-dt" datetime="2026-12-25T19:55:00Z"></time>
      <div class="message-body"><div class="bbWrapper">Fresh reply</div></div>
    </article>
    """
    posts = parse_forum_thread_posts_html(xf_thread_html, _u("forum.example.com", "/threads/t.1/page-2"), now=now)
    assert [p.item_id for p in posts] == ["post-502", "post-501"]
    assert posts[0].kind == "forum_post"
    assert posts[0].published_at == datetime(2026, 12, 25, 19, 55, tzinfo=timezone.utc)

    xf_subforum_html = """
    <div class="structItem structItem--thread is-sticky">
      <div class="structItem-title"><a href="/threads/rules.1/">Forum Rules</a></div>
    </div>
    <div class="structItem structItem--thread">
      <div class="structItem-title"><a href="/threads/new-release.777/">New Release 2026</a></div>
      <div class="structItem-startDate"><time class="u-dt" datetime="2026-12-25T19:50:00Z"></time></div>
    </div>
    """
    threads = parse_forum_subforum_threads_html(xf_subforum_html, _u("forum.example.com", "/forums/comm.10/"), now=now)
    assert len(threads) == 1
    assert threads[0].item_id == "thread-777"
    assert threads[0].title == "New Release 2026"
    assert threads[0].kind == "forum_thread"


def test_sse_stream_emits_notification_key_and_feed_persists(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc))

    queue = svc.subscribe_sse()
    try:
        stored = svc.add_notification(
            {
                "title": "SpaceX",
                "message": "Starship Flight 17",
                "category": "creator",
                "type": "info",
                "linkViewId": "profile-hub",
                "creatorUrl": _u("www.youtube.com", "/@SpaceX"),
                "isNsfw": False,
            }
        )
        msg = queue.get_nowait()
        assert msg["event"] == "notification"
        data = msg["data"]
        assert "notification" in data
        candidate = data.get("notification") or data.get("item") or data
        assert candidate["id"] == stored["id"]
        assert candidate["title"] == "SpaceX"
        assert candidate["category"] == "creator"
    finally:
        svc.unsubscribe_sse(queue)

    client = TestClient(app)
    resp = client.get("/api/notifications/feed")
    assert resp.status_code == 200
    notifs = resp.json()["notifications"]
    assert len(notifs) == 1
    assert notifs[0]["id"] == stored["id"]
