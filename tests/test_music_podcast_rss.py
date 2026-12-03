"""Unit & HTTP integration tests for Phase 7 (F3 / P1) RSS Podcasts provider."""
from __future__ import annotations

import json
import socket
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server.music_catalog_engine import MusicCatalogRegistry
from src.server.music_library import CURRENT_SCHEMA_VERSION, MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources.podcast_rss import (
    MAX_CHAPTERS_BYTES,
    MAX_FEED_BYTES,
    PodcastRssCatalogProvider,
    PodcastSecurityError,
    assert_safe_xml_bytes,
    derive_episode_id,
    derive_feed_id,
    parse_podcast_chapters_json,
    parse_rss_feed,
    sanitize_html_to_text,
    validate_public_https_url,
)


def _public_dns(host: str, port: int) -> list[Any]:
    if host in ("internal.corp", "evil-redirect.example"):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]
    if host == "lan-box.example":
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.50", port))]
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


SAMPLE_RSS_V1 = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
     xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
     xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Audio Engineering Deep Dive</title>
    <language>pt-BR</language>
    <description><![CDATA[<p>Conversas sobre <b>masterização</b> e <script>alert(1)</script>acústica.</p>]]></description>
    <itunes:author>IMAGEX Studio</itunes:author>
    <itunes:category text="Technology" />
    <item>
      <title>Episode 1: Mastering Loudness</title>
      <guid>guid-ep-001</guid>
      <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
      <itunes:duration>01:02:05</itunes:duration>
      <itunes:explicit>no</itunes:explicit>
      <description><![CDATA[<div>Entendendo <em>LUFS</em> e True Peak.<iframe src="https://bad"></iframe></div>]]></description>
      <enclosure url="https://cdn.example.com/audio/ep1-v1.mp3" length="12345" type="audio/mpeg" />
      <podcast:chapters url="https://cdn.example.com/chapters/ep1.json" type="application/json+chapters" />
    </item>
    <item>
      <title>Special Bonus</title>
      <guid>guid-ep-002</guid>
      <pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate>
      <itunes:duration>900</itunes:duration>
      <itunes:explicit>yes</itunes:explicit>
      <description>Bonus Q&amp;A</description>
      <enclosure url="https://cdn.example.com/audio/ep2.mp3" length="5000" type="audio/mpeg" />
    </item>
  </channel>
</rss>
""".encode("utf-8")

SAMPLE_RSS_V2_MOVED_URL = SAMPLE_RSS_V1.replace(
    b"https://cdn.example.com/audio/ep1-v1.mp3",
    b"https://cdn2.example.com/migrated/ep1-v2.mp3",
)

SECOND_SHOW_SAME_EP_TITLE_RSS = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Second Independent Show</title>
    <itunes:author>Another Publisher</itunes:author>
    <item>
      <title>Episode 1: Mastering Loudness</title>
      <guid>guid-ep-001</guid>
      <pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate>
      <itunes:duration>30:00</itunes:duration>
      <enclosure url="https://other.example.com/ep1.mp3" length="8000" type="audio/mpeg" />
    </item>
  </channel>
</rss>
""".encode("utf-8")

SAMPLE_CHAPTERS = json.dumps(
    {
        "version": "1.2.0",
        "chapters": [
            {"startTime": 0, "title": "Intro"},
            {"startTime": 125.5, "title": "LUFS vs RMS"},
            {"startTime": 600, "title": "True Peak Limiting"},
        ],
    }
).encode("utf-8")


def _make_mock_client_factory(handler):
    transport = httpx.MockTransport(handler)
    return lambda: httpx.Client(transport=transport, follow_redirects=False)


def test_xxe_doctype_and_entity_blocked_before_xml_parse():
    xxe_doctype = b'<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><title>&xxe;</title></channel></rss>'
    with pytest.raises(PodcastSecurityError) as exc:
        assert_safe_xml_bytes(xxe_doctype)
    assert exc.value.detail == "unsafe_xml_dtd"

    xxe_entity = b'<rss><!ENTITY lol "lol"><channel><title>X</title></channel></rss>'
    with pytest.raises(PodcastSecurityError) as exc2:
        parse_rss_feed(xxe_entity, feed_url="https://feeds.example.com/a.xml", dns_resolver=_public_dns)
    assert exc2.value.detail == "unsafe_xml_dtd"


def test_size_caps_and_html_sanitization():
    oversized = b"<rss>" + b"a" * (MAX_FEED_BYTES + 16) + b"</rss>"
    with pytest.raises(PodcastSecurityError) as exc:
        assert_safe_xml_bytes(oversized)
    assert exc.value.status_code == 413

    big_chapters = b"{" + b" " * (MAX_CHAPTERS_BYTES + 32) + b"}"
    assert parse_podcast_chapters_json(big_chapters) == []

    cleaned = sanitize_html_to_text("<p>Hello <b>World</b><script>evil()</script><iframe src='x'></iframe></p>")
    assert cleaned == "Hello World"


def test_ssrf_blocked_on_feed_redirect_and_enclosure():
    with pytest.raises(PodcastSecurityError):
        validate_public_https_url("http://feeds.example.com/rss.xml", dns_resolver=_public_dns)
    with pytest.raises(PodcastSecurityError) as exc_local:
        validate_public_https_url("https://127.0.0.1/rss.xml", dns_resolver=_public_dns)
    assert exc_local.value.detail == "ssrf_blocked"
    with pytest.raises(PodcastSecurityError) as exc_dns:
        validate_public_https_url("https://internal.corp/rss.xml", dns_resolver=_public_dns)
    assert exc_dns.value.detail == "ssrf_blocked"
    with pytest.raises(PodcastSecurityError) as exc_lan:
        validate_public_https_url("https://lan-box.example/rss.xml", dns_resolver=_public_dns)
    assert exc_lan.value.detail == "ssrf_blocked"


def test_sqlite_v3_migrates_to_v4_preserving_data(tmp_path: Path):
    db_path = tmp_path / "music.sqlite"
    lib = MusicLibrary(db_path)
    t = lib.add_track("local", "a" * 64, title="Preserved Song")
    with sqlite3.connect(db_path) as db:
        db.execute("DROP TABLE podcast_episodes")
        db.execute("DROP TABLE podcast_feeds")
        db.execute("PRAGMA user_version = 3")
    upgraded = MusicLibrary(db_path)
    assert upgraded.find_track(t["id"])["title"] == "Preserved Song"
    with sqlite3.connect(db_path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == CURRENT_SCHEMA_VERSION
        assert CURRENT_SCHEMA_VERSION >= 4
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        assert "podcast_feeds" in tables and "podcast_episodes" in tables


def test_guid_url_change_same_title_isolation_etag_304_and_chapters(tmp_path: Path):
    lib_path = tmp_path / "pods.sqlite"
    feed_version = {"v": 1}
    seen_if_none_match: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://feeds.example.com/audio.xml":
            inm = request.headers.get("if-none-match")
            seen_if_none_match.append(inm)
            if feed_version["v"] == 1 and inm == '"etag-v1"':
                return httpx.Response(304, headers={"ETag": '"etag-v1"'})
            body = SAMPLE_RSS_V1 if feed_version["v"] == 1 else SAMPLE_RSS_V2_MOVED_URL
            etag = '"etag-v1"' if feed_version["v"] == 1 else '"etag-v2"'
            return httpx.Response(200, content=body, headers={"ETag": etag, "Content-Type": "application/rss+xml"})
        if url == "https://feeds.example.com/second.xml":
            return httpx.Response(200, content=SECOND_SHOW_SAME_EP_TITLE_RSS, headers={"Content-Type": "application/rss+xml"})
        if url == "https://cdn.example.com/chapters/ep1.json":
            return httpx.Response(200, content=SAMPLE_CHAPTERS, headers={"Content-Type": "application/json+chapters"})
        if url == "https://feeds.example.com/redirect-ssrf.xml":
            return httpx.Response(302, headers={"Location": "https://internal.corp/secret.xml"})
        return httpx.Response(404)

    prov = PodcastRssCatalogProvider(
        lambda: MusicLibrary(lib_path),
        http_client_factory=_make_mock_client_factory(handler),
        dns_resolver=_public_dns,
        seed_defaults=False,
    )

    # 1. Initial add with chapters + HTML sanitization
    detail1, not_mod1 = prov.add_or_refresh_feed("https://feeds.example.com/audio.xml")
    assert not_mod1 is False
    assert detail1.show.title == "Audio Engineering Deep Dive"
    assert "alert(1)" not in (detail1.show.description or "")
    assert detail1.show.category == "Technology"
    assert detail1.show.language == "pt-BR"
    assert len(detail1.episodes.items) == 2

    ep1 = next(e for e in detail1.episodes.items if "Mastering" in e.title)
    assert ep1.duration_ms == 3725000
    assert ep1.explicit is False
    assert len(ep1.chapters) == 3
    assert ep1.chapters[1].start_ms == 125500
    assert ep1.chapters[1].title == "LUFS vs RMS"
    assert "iframe" not in (ep1.description or "")

    # 2. ETag 304 conditional refresh preserves cached episodes cleanly
    detail_304, not_mod_304 = prov.add_or_refresh_feed("https://feeds.example.com/audio.xml")
    assert not_mod_304 is True
    assert seen_if_none_match[-1] == '"etag-v1"'
    assert len(detail_304.episodes.items) == 2

    # 3. GUID with moved enclosure URL keeps SAME episode_id and updates URL
    feed_version["v"] = 2
    detail2, not_mod2 = prov.add_or_refresh_feed("https://feeds.example.com/audio.xml")
    assert not_mod2 is False
    ep1_after = next(e for e in detail2.episodes.items if "Mastering" in e.title)
    assert ep1_after.ref.id == ep1.ref.id
    enc = prov.resolve_episode_enclosure(ep1.ref.id)
    assert enc["enclosure_url"] == "https://cdn2.example.com/migrated/ep1-v2.mp3"

    # 4. Two different shows with IDENTICAL episode title & GUID stay completely isolated
    detail_other, _ = prov.add_or_refresh_feed("https://feeds.example.com/second.xml")
    ep_other = detail_other.episodes.items[0]
    assert ep_other.title == ep1.title
    assert ep_other.ref.id != ep1.ref.id
    assert ep_other.podcast.id != ep1.podcast.id

    # 5. Redirect to internal SSRF host is blocked
    with pytest.raises(PodcastSecurityError) as exc_redir:
        prov.add_or_refresh_feed("https://feeds.example.com/redirect-ssrf.xml")
    assert exc_redir.value.detail == "ssrf_blocked"


def test_podcast_http_endpoints_stream_range_offline_and_xxe(tmp_path: Path):
    data_dir = tmp_path / "music"
    audio_bytes = b"ID3" + bytes(range(256)) * 4

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://feeds.example.com/audio.xml":
            return httpx.Response(200, content=SAMPLE_RSS_V1, headers={"Content-Type": "application/rss+xml"})
        if url == "https://feeds.example.com/xxe.xml":
            return httpx.Response(200, content=b'<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss/>')
        if url == "https://cdn.example.com/chapters/ep1.json":
            return httpx.Response(200, content=SAMPLE_CHAPTERS)
        if url == "https://cdn.example.com/audio/ep1-v1.mp3":
            rng = request.headers.get("range")
            if rng == "bytes=0-15":
                return httpx.Response(
                    206,
                    content=audio_bytes[:16],
                    headers={
                        "Content-Type": "audio/mpeg",
                        "Content-Range": f"bytes 0-15/{len(audio_bytes)}",
                        "Accept-Ranges": "bytes",
                    },
                )
            return httpx.Response(
                200,
                content=audio_bytes,
                headers={"Content-Type": "audio/mpeg", "Accept-Ranges": "bytes"},
            )
        return httpx.Response(404)

    reg = MusicCatalogRegistry()
    prov = PodcastRssCatalogProvider(
        lambda: MusicLibrary(data_dir / "library.sqlite"),
        http_client_factory=_make_mock_client_factory(handler),
        dns_resolver=_public_dns,
        seed_defaults=False,
    )
    reg.register(prov)

    app = FastAPI()
    app.include_router(
        create_music_router(
            data_dir,
            None,
            lambda: False,
            catalog_registry=reg,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # Reject XXE over HTTP -> 422 unsafe_xml_dtd
    bad = client.post(
        "/api/music/catalog/v1/podcasts/feeds",
        json={"feed_url": "https://feeds.example.com/xxe.xml"},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert bad.status_code == 422
    assert bad.json()["detail"] == "unsafe_xml_dtd"

    # Add valid feed -> 201 Result<PodcastDetail>
    ok = client.post(
        "/api/music/catalog/v1/podcasts/feeds",
        json={"feed_url": "https://feeds.example.com/audio.xml"},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert ok.status_code == 201
    payload = ok.json()
    pod_id = payload["data"]["show"]["ref"]["id"]
    ep_id = payload["data"]["episodes"]["items"][0]["ref"]["id"]

    # GET podcast detail
    got_pod = client.get(f"/api/music/catalog/v1/podcast_rss/podcasts/{pod_id}")
    assert got_pod.status_code == 200
    assert got_pod.json()["data"]["show"]["title"] == "Audio Engineering Deep Dive"

    # GET episode detail & actions
    got_ep = client.get(f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}")
    assert got_ep.status_code == 200
    assert got_ep.json()["data"]["can_stream"] is True

    actions = client.get(f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}/actions")
    assert actions.status_code == 200
    assert actions.json()["data"]["stream_path"] == f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}/stream"
    assert actions.json()["data"]["offline_path"] == f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}/offline"

    # GET stream with Range -> 206
    stream_206 = client.get(
        f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}/stream",
        headers={"Range": "bytes=0-15"},
    )
    assert stream_206.status_code == 206
    assert stream_206.content == audio_bytes[:16]
    assert stream_206.headers["x-imagex-episode-id"] == ep_id

    # GET offline bytes -> 200 full payload
    off_resp = client.get(f"/api/music/catalog/v1/podcast_rss/episodes/{ep_id}/offline")
    assert off_resp.status_code == 200
    assert off_resp.content == audio_bytes
