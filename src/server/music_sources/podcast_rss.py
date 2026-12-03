"""First-class public RSS Podcast provider & hardened XML/SSRF fetcher (Phase 7 / F3 / P1).

Zero new dependencies: uses stdlib xml.etree.ElementTree (with strict pre-parse
<!DOCTYPE / <!ENTITY rejection), httpx, selectolax, and Pillow.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
from io import BytesIO
import ipaddress
import json
import os
import re
import socket
import time
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit
import xml.etree.ElementTree as ET

import httpx
from PIL import Image, ImageOps
from selectolax.lexbor import LexborHTMLParser as HTMLParser
from starlette.concurrency import run_in_threadpool

from ..music_catalog_engine import (
    CatalogError,
    CatalogInvalidArgumentError,
    CatalogNotFoundError,
    CatalogProviderUnavailableError,
    CatalogUpstreamInvalidError,
    Ctx,
    PageSpec,
)
from ..music_catalog_models import (
    Art,
    Descriptor,
    Episode,
    EpisodeChapter,
    Feed,
    Filter,
    MediaAccess,
    Page,
    Podcast,
    PodcastDetail,
    PodcastRef,
    EpisodeRef,
    Result,
    Search,
    Shelf,
    utc_rfc3339_now,
)
from ..music_library import MusicLibrary

# ── Security & Size Limits (Master Plan Phase 7 / Plano 2 §8 P1) ─────────────

MAX_FEED_BYTES = 10 * 1024 * 1024  # 10 MiB (handles long-running public RSS archives safely)
MAX_CHAPTERS_BYTES = 256 * 1024  # 256 KiB
MAX_ART_BYTES = 5 * 1024 * 1024  # 5 MiB (covers standard 3000x3000 Apple Podcasts covers)
MAX_ART_PIXELS = 16_000_000  # 16 megapixels (standard 3000x3000 = 9 MP)
MAX_REDIRECT_HOPS = 5
MAX_EPISODES_PER_FEED = 500
CONNECT_TIMEOUT_S = 3.0
READ_TIMEOUT_S = 6.0

_UNSAFE_XML_RE = re.compile(rb"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_ITUNES_NS = "http://www.itunes.com/dtds/podcast-1.0.dtd"
_PODCAST_NS = "https://podcastindex.org/namespace/1.0"
_CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"
_ATOM_NS = "http://www.w3.org/2005/Atom"

_ALLOWED_AUDIO_MIME_PREFIXES = (
    "audio/",
    "application/octet-stream",
    "video/mp4",
)

# Public seed feeds (metadata-only initial catalog — zero unsolicited network calls on boot).
SEED_PODCAST_FEEDS: tuple[dict[str, Any], ...] = (
    {
        "feed_url": "https://feeds.npr.org/510289/podcast.xml",
        "title": "Planet Money",
        "publisher": "NPR",
        "description": "The economy explained in clear stories.",
        "category": "Business",
        "language": "en-US",
    },
    {
        "feed_url": "https://feeds.npr.org/510308/podcast.xml",
        "title": "Hidden Brain",
        "publisher": "Hidden Brain Media",
        "description": "Science and storytelling about the unconscious patterns that drive human behavior.",
        "category": "Science",
        "language": "en-US",
    },
    {
        "feed_url": "https://feeds.simplecast.com/54nAGcIl",
        "title": "The Daily",
        "publisher": "The New York Times",
        "description": "Daily news and reporting from journalists around the world.",
        "category": "News",
        "language": "en-US",
    },
    {
        "feed_url": "https://feeds.megaphone.fm/SBP4496800150",
        "title": "NerdCast",
        "publisher": "Jovem Nerd",
        "description": "Cultura pop, ciência, história, tecnologia e música em português.",
        "category": "Society & Culture",
        "language": "pt-BR",
    },
)


class PodcastSecurityError(CatalogInvalidArgumentError):
    """Raised when a feed/enclosure violates XML DTD/XXE, SSRF, or size limits."""

    def __init__(self, detail: str = "unsafe_podcast_url", *, status_code: int = 422) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _is_forbidden_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str.strip("[]"))
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_public_https_url(
    raw_url: str,
    *,
    dns_resolver: Callable[[str, int], list[Any]] | None = None,
) -> str:
    """Validate that a URL is public HTTPS (no userinfo, port 443/None, public IP only)."""
    cleaned = (raw_url or "").strip()
    if not cleaned or len(cleaned) > 2048:
        raise PodcastSecurityError("invalid_podcast_url", status_code=422)
    parts = urlsplit(cleaned)
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise PodcastSecurityError("invalid_podcast_url", status_code=422)
    host = parts.hostname.lower().rstrip(".")
    if not host or host in ("localhost", "localhost.localdomain") or host.endswith(".local"):
        raise PodcastSecurityError("ssrf_blocked", status_code=422)

    # Reject literal forbidden IPs directly
    try:
        ipaddress.ip_address(host.strip("[]"))
        if _is_forbidden_ip(host):
            raise PodcastSecurityError("ssrf_blocked", status_code=422)
        return parts.geturl()
    except ValueError:
        pass

    resolve = dns_resolver or (lambda h, p: socket.getaddrinfo(h, p, type=socket.SOCK_STREAM))
    try:
        infos = resolve(host, 443)
    except OSError:
        raise CatalogProviderUnavailableError("podcast_dns_unavailable") from None
    if not infos:
        raise CatalogProviderUnavailableError("podcast_dns_unavailable")
    for info in infos:
        addr = info[4][0] if len(info) > 4 and info[4] else ""
        if _is_forbidden_ip(str(addr)):
            raise PodcastSecurityError("ssrf_blocked", status_code=422)
    return parts.geturl()


def derive_feed_id(feed_url: str) -> str:
    digest = hashlib.sha256(feed_url.strip().encode("utf-8")).hexdigest()[:24]
    return f"pod_{digest}"


def derive_episode_id(feed_id: str, guid: str) -> str:
    raw = f"{feed_id}\x00{guid.strip()}".encode("utf-8")
    digest = hashlib.sha256(raw).hexdigest()[:24]
    return f"ep_{digest}"


def derive_art_id(art_url: str) -> str:
    digest = hashlib.sha256(art_url.strip().encode("utf-8")).hexdigest()[:24]
    return f"part_{digest}"


def assert_safe_xml_bytes(raw_bytes: bytes) -> None:
    """Reject XML containing <!DOCTYPE or <!ENTITY BEFORE invoking ElementTree."""
    if len(raw_bytes) > MAX_FEED_BYTES:
        raise PodcastSecurityError("podcast_feed_too_large", status_code=413)
    if _UNSAFE_XML_RE.search(raw_bytes):
        raise PodcastSecurityError("unsafe_xml_dtd", status_code=422)
    # Also check UTF-16 encoded payloads (e.g. BOM or null-interleaved ASCII)
    if b"\x00" in raw_bytes[:128]:
        try:
            decoded = raw_bytes.decode("utf-16", errors="ignore").encode("utf-8")
            if _UNSAFE_XML_RE.search(decoded):
                raise PodcastSecurityError("unsafe_xml_dtd", status_code=422)
        except Exception:
            pass


def sanitize_html_to_text(raw_html: str | None, *, max_len: int = 4000) -> str | None:
    """Use selectolax to strip unsafe tags and extract clean plain text."""
    text = (raw_html or "").strip()
    if not text:
        return None
    tree = HTMLParser(text)
    tree.strip_tags(["script", "style", "iframe", "object", "embed", "noscript"])
    plain = tree.text(separator=" ", strip=True)
    plain = re.sub(r"\s+", " ", plain).strip()
    if not plain:
        return None
    return plain[:max_len]


def parse_itunes_duration_ms(raw: str | None) -> int | None:
    val = (raw or "").strip()
    if not val:
        return None
    if ":" in val:
        parts = val.split(":")
        try:
            nums = [float(p.strip()) for p in parts]
        except ValueError:
            return None
        if any(n < 0 for n in nums):
            return None
        if len(nums) == 3:
            total_s = nums[0] * 3600 + nums[1] * 60 + nums[2]
        elif len(nums) == 2:
            total_s = nums[0] * 60 + nums[1]
        else:
            return None
        return int(round(total_s * 1000))
    try:
        secs = float(val)
    except ValueError:
        return None
    if secs < 0 or secs > 86400 * 7:
        return None
    return int(round(secs * 1000))


def parse_itunes_explicit(raw: str | None) -> bool | None:
    val = (raw or "").strip().lower()
    if val in ("yes", "true", "explicit", "1"):
        return True
    if val in ("no", "false", "clean", "0"):
        return False
    return None


def parse_pubdate_rfc3339(raw: str | None) -> str | None:
    val = (raw or "").strip()
    if not val:
        return None
    try:
        dt = parsedate_to_datetime(val)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        # Try ISO-8601 fallback
        try:
            dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            return None


@dataclass
class SafeFetchResult:
    status_code: int
    final_url: str
    content: bytes
    content_type: str
    etag: str | None
    last_modified: str | None
    not_modified: bool = False


def safe_https_get(
    url: str,
    *,
    max_bytes: int,
    etag: str | None = None,
    last_modified: str | None = None,
    accept: str = "*/*",
    client_factory: Callable[[], httpx.Client] | None = None,
    dns_resolver: Callable[[str, int], list[Any]] | None = None,
) -> SafeFetchResult:
    """Perform a hardened streaming HTTPS GET with manual redirect validation (max 5 hops)."""
    current_url = validate_public_https_url(url, dns_resolver=dns_resolver)
    factory = client_factory or (
        lambda: httpx.Client(
            timeout=httpx.Timeout(READ_TIMEOUT_S, connect=CONNECT_TIMEOUT_S),
            follow_redirects=False,
            trust_env=False,
        )
    )
    req_headers: dict[str, str] = {
        "User-Agent": "ImageX-MusicHub/1.0 (+https://imagex.local)",
        "Accept": accept,
    }
    if etag:
        req_headers["If-None-Match"] = etag
    if last_modified:
        req_headers["If-Modified-Since"] = last_modified

    with factory() as client:
        for hop in range(MAX_REDIRECT_HOPS + 1):
            try:
                with client.stream("GET", current_url, headers=req_headers) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        if hop >= MAX_REDIRECT_HOPS:
                            raise PodcastSecurityError("too_many_redirects", status_code=422)
                        loc = resp.headers.get("location")
                        if not loc:
                            raise CatalogUpstreamInvalidError("catalog_upstream_invalid")
                        next_url = urljoin(current_url, loc.strip())
                        current_url = validate_public_https_url(next_url, dns_resolver=dns_resolver)
                        continue

                    if resp.status_code == 304:
                        return SafeFetchResult(
                            status_code=304,
                            final_url=current_url,
                            content=b"",
                            content_type=resp.headers.get("content-type", ""),
                            etag=resp.headers.get("etag") or etag,
                            last_modified=resp.headers.get("last-modified") or last_modified,
                            not_modified=True,
                        )

                    if resp.status_code >= 400:
                        if resp.status_code == 404:
                            raise CatalogNotFoundError("catalog_not_found")
                        raise CatalogProviderUnavailableError("catalog_provider_unavailable")

                    cl_header = resp.headers.get("content-length")
                    if cl_header and cl_header.isdigit() and int(cl_header) > max_bytes:
                        raise PodcastSecurityError("podcast_payload_too_large", status_code=413)

                    buf = bytearray()
                    for chunk in resp.iter_bytes(chunk_size=16384):
                        buf.extend(chunk)
                        if len(buf) > max_bytes:
                            raise PodcastSecurityError("podcast_payload_too_large", status_code=413)

                    return SafeFetchResult(
                        status_code=resp.status_code,
                        final_url=current_url,
                        content=bytes(buf),
                        content_type=resp.headers.get("content-type", ""),
                        etag=resp.headers.get("etag"),
                        last_modified=resp.headers.get("last-modified"),
                        not_modified=False,
                    )
            except CatalogError:
                raise
            except httpx.TimeoutException:
                raise CatalogProviderUnavailableError("catalog_timeout") from None
            except httpx.HTTPError:
                raise CatalogProviderUnavailableError("catalog_provider_unavailable") from None

    raise PodcastSecurityError("too_many_redirects", status_code=422)


def parse_podcast_chapters_json(raw_bytes: bytes) -> list[dict[str, Any]]:
    """Parse Podcasting 2.0 JSON chapters (`application/json+chapters`, <= 256 KiB)."""
    if len(raw_bytes) > MAX_CHAPTERS_BYTES:
        return []
    try:
        payload = json.loads(raw_bytes.decode("utf-8", errors="replace"))
    except json.JSONDecodeError:
        return []
    raw_list = payload.get("chapters") if isinstance(payload, dict) else None
    if not isinstance(raw_list, list):
        return []
    chapters: list[dict[str, Any]] = []
    for entry in raw_list[:300]:
        if not isinstance(entry, dict):
            continue
        start_raw = entry.get("startTime")
        if start_raw is None:
            start_raw = entry.get("start_ms")
            if isinstance(start_raw, (int, float)) and start_raw >= 0:
                start_ms = int(round(start_raw))
            else:
                continue
        elif isinstance(start_raw, (int, float)) and start_raw >= 0:
            start_ms = int(round(float(start_raw) * 1000))
        else:
            continue
        title = str(entry.get("title") or "").strip()[:200]
        if not title:
            continue
        chapters.append({"start_ms": start_ms, "title": title})
    chapters.sort(key=lambda c: c["start_ms"])
    return chapters


def _text(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return ("".join(el.itertext()) if el is not None else "").strip()


def parse_rss_feed(
    raw_xml: bytes,
    *,
    feed_url: str,
    fetch_chapters_fn: Callable[[str], list[dict[str, Any]]] | None = None,
    dns_resolver: Callable[[str, int], list[Any]] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Parse validated RSS 2.0 XML bytes into normalized feed + episode dicts."""
    assert_safe_xml_bytes(raw_xml)
    try:
        root = ET.fromstring(raw_xml)
    except ET.ParseError:
        raise CatalogUpstreamInvalidError("catalog_upstream_invalid") from None

    channel = root.find("channel")
    if channel is None:
        # Handle default-namespaced RSS if any
        for child in root:
            if child.tag.endswith("channel"):
                channel = child
                break
    if channel is None:
        raise CatalogUpstreamInvalidError("catalog_upstream_invalid")

    feed_id = derive_feed_id(feed_url)
    title = sanitize_html_to_text(_text(channel.find("title")), max_len=300) or feed_url
    publisher = (
        sanitize_html_to_text(_text(channel.find(f"{{{_ITUNES_NS}}}author")), max_len=200)
        or sanitize_html_to_text(_text(channel.find("managingEditor")), max_len=200)
        or sanitize_html_to_text(_text(channel.find("copyright")), max_len=200)
    )
    raw_desc = _text(channel.find("description")) or _text(channel.find(f"{{{_ITUNES_NS}}}summary"))
    description = sanitize_html_to_text(raw_desc, max_len=4000)
    language = (_text(channel.find("language")) or "").strip()[:32] or None

    category: str | None = None
    itunes_cat = channel.find(f"{{{_ITUNES_NS}}}category")
    if itunes_cat is not None and itunes_cat.attrib.get("text"):
        category = itunes_cat.attrib["text"].strip()[:120]
    elif channel.find("category") is not None:
        category = sanitize_html_to_text(_text(channel.find("category")), max_len=120)

    art_url: str | None = None
    itunes_img = channel.find(f"{{{_ITUNES_NS}}}image")
    if itunes_img is not None and itunes_img.attrib.get("href"):
        art_url = itunes_img.attrib["href"].strip()
    if not art_url:
        img_el = channel.find("image")
        if img_el is not None:
            art_url = _text(img_el.find("url")) or None
    if art_url:
        try:
            art_url = validate_public_https_url(art_url, dns_resolver=dns_resolver)
        except CatalogError:
            art_url = None
    art_id = derive_art_id(art_url) if art_url else None

    feed_dict: dict[str, Any] = {
        "feed_id": feed_id,
        "feed_url": feed_url,
        "title": title,
        "publisher": publisher,
        "description": description,
        "category": category,
        "language": language,
        "art_url": art_url,
        "art_id": art_id,
    }

    episodes: list[dict[str, Any]] = []
    seen_guids: set[str] = set()
    validated_hosts: dict[str, bool] = {}
    chapters_fetched = 0
    _MAX_INITIAL_CHAPTER_FETCHES = 3

    def _validate_cached_url(raw_candidate: str) -> str | None:
        parts = urlsplit((raw_candidate or "").strip())
        host = (parts.hostname or "").lower().rstrip(".")
        if (
            parts.scheme != "https"
            or not host
            or parts.username is not None
            or parts.password is not None
            or parts.port not in (None, 443)
        ):
            return None
        cached_ok = validated_hosts.get(host)
        if cached_ok is True:
            return parts.geturl()
        if cached_ok is False:
            return None
        try:
            safe = validate_public_https_url(raw_candidate, dns_resolver=dns_resolver)
            validated_hosts[host] = True
            return safe
        except CatalogError:
            validated_hosts[host] = False
            return None

    for idx, item in enumerate(channel.findall("item")):
        if len(episodes) >= MAX_EPISODES_PER_FEED:
            break
        enclosure = item.find("enclosure")
        if enclosure is None:
            continue
        enc_url = (enclosure.attrib.get("url") or "").strip()
        if not enc_url:
            continue
        # Only keep HTTPS enclosures with safe public host syntax (full DNS validated on fetch/stream)
        enc_parts = urlsplit(enc_url)
        if enc_parts.scheme != "https" or not enc_parts.hostname or enc_parts.username is not None:
            continue
        enc_mime = (enclosure.attrib.get("type") or "audio/mpeg").strip().lower()
        if enc_mime and not any(enc_mime.startswith(p) for p in _ALLOWED_AUDIO_MIME_PREFIXES):
            continue
        raw_len = enclosure.attrib.get("length")
        enc_bytes = int(raw_len) if raw_len and raw_len.isdigit() else None

        ep_title = sanitize_html_to_text(_text(item.find("title")), max_len=300)
        if not ep_title:
            continue

        raw_guid = _text(item.find("guid"))
        guid = raw_guid or f"fallback:{idx}:{enc_url}"
        if guid in seen_guids:
            continue
        seen_guids.add(guid)

        ep_id = derive_episode_id(feed_id, guid)
        pub_at = parse_pubdate_rfc3339(_text(item.find("pubDate")))
        dur_ms = parse_itunes_duration_ms(_text(item.find(f"{{{_ITUNES_NS}}}duration")))
        raw_ep_desc = (
            _text(item.find(f"{{{_CONTENT_NS}}}encoded"))
            or _text(item.find("description"))
            or _text(item.find(f"{{{_ITUNES_NS}}}summary"))
        )
        ep_desc = sanitize_html_to_text(raw_ep_desc, max_len=4000)
        ep_explicit = parse_itunes_explicit(_text(item.find(f"{{{_ITUNES_NS}}}explicit")))

        ep_art_url: str | None = None
        ep_itunes_img = item.find(f"{{{_ITUNES_NS}}}image")
        if ep_itunes_img is not None and ep_itunes_img.attrib.get("href"):
            ep_art_url = _validate_cached_url(ep_itunes_img.attrib["href"].strip())
        ep_art_id = derive_art_id(ep_art_url) if ep_art_url else art_id

        chapters: list[dict[str, Any]] = []
        chapters_el = item.find(f"{{{_PODCAST_NS}}}chapters")
        if chapters_el is not None and fetch_chapters_fn is not None and chapters_fetched < _MAX_INITIAL_CHAPTER_FETCHES:
            ch_url = (chapters_el.attrib.get("url") or "").strip()
            ch_type = (chapters_el.attrib.get("type") or "").strip().lower()
            if ch_url and ("json" in ch_type or not ch_type):
                chapters_fetched += 1
                try:
                    chapters = fetch_chapters_fn(ch_url)
                except Exception:
                    chapters = []

        episodes.append(
            {
                "episode_id": ep_id,
                "feed_id": feed_id,
                "guid": guid,
                "title": ep_title,
                "published_at": pub_at,
                "duration_ms": dur_ms,
                "description": ep_desc,
                "explicit": ep_explicit,
                "enclosure_url": enc_url,
                "enclosure_mime": enc_mime or "audio/mpeg",
                "enclosure_bytes": enc_bytes,
                "chapters": chapters,
                "art_url": ep_art_url or art_url,
                "art_id": ep_art_id,
            }
        )

    return feed_dict, episodes


# ── Catalog Provider Implementation ──────────────────────────────────────────

class PodcastRssCatalogProvider:
    """First-class Catalog v1 provider for public RSS podcasts & episodes."""

    descriptor = Descriptor(
        provider="podcast_rss",
        label="Podcasts RSS",
        operations=["explore", "search", "podcast", "episode"],
        filters=["all", "podcasts", "episodes"],
    )

    def __init__(
        self,
        library_factory: Callable[[], MusicLibrary],
        *,
        http_client_factory: Callable[[], httpx.Client] | None = None,
        dns_resolver: Callable[[str, int], list[Any]] | None = None,
        seed_defaults: bool = True,
    ) -> None:
        self._library_factory = library_factory
        self._http_client_factory = http_client_factory
        self._dns_resolver = dns_resolver
        self._seed_defaults = seed_defaults
        self._seeded = False
        self._art_registry: dict[str, str] = {}

    def _ensure_seeded(self, lib: MusicLibrary) -> None:
        if not self._seed_defaults or self._seeded:
            return
        self._seeded = True
        try:
            existing = lib.list_podcast_feeds()
            if existing:
                for row in existing:
                    if row.get("art_id") and row.get("art_url"):
                        self._art_registry[row["art_id"]] = row["art_url"]
                return
            for seed in SEED_PODCAST_FEEDS:
                fid = derive_feed_id(seed["feed_url"])
                lib.upsert_podcast_feed(
                    feed_id=fid,
                    feed_url=seed["feed_url"],
                    title=seed["title"],
                    publisher=seed.get("publisher"),
                    description=seed.get("description"),
                    category=seed.get("category"),
                    language=seed.get("language"),
                    is_seed=True,
                )
        except Exception:
            pass

    def _register_art(self, art_id: str | None, art_url: str | None) -> Art | None:
        if not art_id or not art_url:
            return None
        self._art_registry[art_id] = art_url
        return Art(
            role="cover",
            path=f"/api/music/catalog/v1/podcast_rss/art/{art_id}",
            width=600,
            height=600,
        )

    def _row_to_podcast(self, row: dict[str, Any]) -> Podcast:
        art = self._register_art(row.get("art_id"), row.get("art_url"))
        return Podcast(
            ref=PodcastRef(provider="podcast_rss", kind="podcast", id=row["feed_id"]),
            title=row["title"],
            art=art,
            publisher=row.get("publisher"),
            description=row.get("description"),
            category=row.get("category"),
            language=row.get("language"),
        )

    def _row_to_episode(self, row: dict[str, Any], feed_row: dict[str, Any] | None = None) -> Episode:
        art_id = row.get("art_id") or (feed_row.get("art_id") if feed_row else None)
        art_url = row.get("art_url") or (feed_row.get("art_url") if feed_row else None)
        art = self._register_art(art_id, art_url)
        raw_chapters: list[dict[str, Any]] = []
        try:
            raw_chapters = json.loads(row.get("chapters_json") or "[]")
        except Exception:
            raw_chapters = []
        chapters = [
            EpisodeChapter(start_ms=int(c["start_ms"]), title=str(c["title"]))
            for c in raw_chapters
            if isinstance(c, dict) and isinstance(c.get("start_ms"), int) and str(c.get("title") or "").strip()
        ]
        exp_raw = row.get("explicit")
        explicit = None if exp_raw is None else bool(exp_raw)
        has_enclosure = bool((row.get("enclosure_url") or "").strip())
        return Episode(
            ref=EpisodeRef(provider="podcast_rss", kind="episode", id=row["episode_id"]),
            title=row["title"],
            art=art,
            podcast=PodcastRef(provider="podcast_rss", kind="podcast", id=row["feed_id"]),
            published_at=row.get("published_at"),
            duration_ms=row.get("duration_ms"),
            description=row.get("description"),
            explicit=explicit,
            chapters=chapters,
            can_stream=has_enclosure,
            can_save_offline=has_enclosure,
        )

    def _fetch_chapters(self, chapters_url: str) -> list[dict[str, Any]]:
        fetched = safe_https_get(
            chapters_url,
            max_bytes=MAX_CHAPTERS_BYTES,
            accept="application/json+chapters, application/json",
            client_factory=self._http_client_factory,
            dns_resolver=self._dns_resolver,
        )
        return parse_podcast_chapters_json(fetched.content)

    def add_or_refresh_feed(self, feed_url: str) -> tuple[PodcastDetail, bool]:
        """Fetch, validate (anti-XXE/SSRF/2 MiB), persist, and return (PodcastDetail, not_modified)."""
        lib = self._library_factory()
        self._ensure_seeded(lib)
        clean_url = validate_public_https_url(feed_url, dns_resolver=self._dns_resolver)
        existing = lib.get_podcast_feed_by_url(clean_url)
        etag = existing.get("etag") if existing else None
        last_modified = existing.get("last_modified") if existing else None

        fetched = safe_https_get(
            clean_url,
            max_bytes=MAX_FEED_BYTES,
            etag=etag,
            last_modified=last_modified,
            accept="application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
            client_factory=self._http_client_factory,
            dns_resolver=self._dns_resolver,
        )

        if fetched.not_modified and existing is not None:
            updated_feed = lib.touch_podcast_feed_headers(
                existing["feed_id"],
                etag=fetched.etag,
                last_modified=fetched.last_modified,
                last_fetched_at=time.time(),
            ) or existing
            ep_rows = lib.list_podcast_episodes(updated_feed["feed_id"], limit=50, offset=0)
            detail = PodcastDetail(
                show=self._row_to_podcast(updated_feed),
                episodes=Page[Episode](
                    items=[self._row_to_episode(r, updated_feed) for r in ep_rows],
                    next_cursor=None,
                ),
            )
            return detail, True

        feed_dict, ep_dicts = parse_rss_feed(
            fetched.content,
            feed_url=fetched.final_url,
            fetch_chapters_fn=self._fetch_chapters,
            dns_resolver=self._dns_resolver,
        )
        saved_feed = lib.upsert_podcast_feed(
            feed_id=feed_dict["feed_id"],
            feed_url=clean_url,
            title=feed_dict["title"],
            publisher=feed_dict["publisher"],
            description=feed_dict["description"],
            category=feed_dict["category"],
            language=feed_dict["language"],
            art_url=feed_dict["art_url"],
            art_id=feed_dict["art_id"],
            etag=fetched.etag,
            last_modified=fetched.last_modified,
            last_fetched_at=time.time(),
        )
        lib.upsert_podcast_episodes(saved_feed["feed_id"], ep_dicts)
        ep_rows = lib.list_podcast_episodes(saved_feed["feed_id"], limit=50, offset=0)
        detail = PodcastDetail(
            show=self._row_to_podcast(saved_feed),
            episodes=Page[Episode](
                items=[self._row_to_episode(r, saved_feed) for r in ep_rows],
                next_cursor=None,
            ),
        )
        return detail, False

    async def _discover_itunes_podcasts(self, lib: MusicLibrary, ctx: Ctx, term: str, limit: int = 12) -> list[dict[str, Any]]:
        if not self._seed_defaults or os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") == "1" or self._http_client_factory is not None:
            return []
        found: list[dict[str, Any]] = []
        try:
            country = ctx.market if ctx.market != "ZZ" else ("BR" if ctx.locale == "pt-BR" else "US")
            timeout = httpx.Timeout(connect=2.5, read=4.5, write=2.5, pool=2.5)
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                resp = await client.get(
                    "https://itunes.apple.com/search",
                    params={"media": "podcast", "entity": "podcast", "term": term, "country": country, "limit": limit},
                )
                if resp.status_code != 200:
                    return []
                payload = resp.json()
                for row in (payload.get("results") or [])[:limit]:
                    feed_url = str(row.get("feedUrl") or "").strip()
                    title = str(row.get("collectionName") or row.get("trackName") or "").strip()
                    if not feed_url.startswith("https://") or not title:
                        continue
                    publisher = str(row.get("artistName") or "").strip() or None
                    category = str(row.get("primaryGenreName") or "").strip() or None
                    art_url = str(row.get("artworkUrl600") or row.get("artworkUrl100") or "").strip() or None
                    if art_url and not art_url.startswith("https://"):
                        art_url = None
                    fid = derive_feed_id(feed_url)
                    art_id = derive_art_id(art_url) if art_url else None
                    existing_feed = lib.get_podcast_feed(fid)
                    if existing_feed is None:
                        saved = lib.upsert_podcast_feed(
                            feed_id=fid,
                            feed_url=feed_url,
                            title=title,
                            publisher=publisher,
                            description=None,
                            category=category,
                            language=ctx.locale,
                            art_url=art_url,
                            art_id=art_id,
                            is_seed=False,
                        )
                    elif art_url and art_id and not existing_feed.get("art_url"):
                        saved = lib.upsert_podcast_feed(
                            feed_id=fid,
                            feed_url=existing_feed["feed_url"],
                            title=existing_feed["title"],
                            publisher=existing_feed.get("publisher") or publisher,
                            description=existing_feed.get("description"),
                            category=existing_feed.get("category") or category,
                            language=existing_feed.get("language") or ctx.locale,
                            art_url=art_url,
                            art_id=art_id,
                            etag=existing_feed.get("etag"),
                            last_modified=existing_feed.get("last_modified"),
                            last_fetched_at=existing_feed.get("last_fetched_at"),
                            is_seed=bool(existing_feed.get("is_seed")),
                        )
                    else:
                        saved = existing_feed
                    found.append(saved)
        except Exception:
            return []
        return found

    async def explore(self, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        """Return real Podcast Discovery shelves (Top Podcasts, Tech & Culture, News & Business)."""
        lib = self._library_factory()
        self._ensure_seeded(lib)
        is_pt = ctx.locale == "pt-BR"
        queries = (
            [
                ("podcasts_top", "Podcasts em alta" if is_pt else "Top podcasts", "podcast brasil" if is_pt else "top podcasts"),
                ("podcasts_tech", "Tecnologia & Cultura" if is_pt else "Tech & Culture", "tecnologia cultura nerd" if is_pt else "technology science"),
                ("podcasts_news", "Notícias & Negócios" if is_pt else "News & Business", "notícias economia negócios" if is_pt else "news business"),
            ]
        )
        shelves: list[Shelf] = []
        for shelf_id, shelf_title, term in queries:
            rows = await self._discover_itunes_podcasts(lib, ctx, term, limit=12)
            if rows:
                shelves.append(
                    Shelf(
                        id=shelf_id,
                        title=shelf_title,
                        eyebrow="PODCASTS",
                        items=[self._row_to_podcast(r) for r in rows],
                        has_more=False,
                    )
                )
        if not shelves:
            local_feeds = lib.list_podcast_feeds()[:12]
            if local_feeds:
                shelves.append(
                    Shelf(
                        id="podcasts_featured",
                        title="Podcasts em destaque" if is_pt else "Featured podcasts",
                        eyebrow="PODCASTS",
                        items=[self._row_to_podcast(r) for r in local_feeds],
                        has_more=False,
                    )
                )
        return Result[Feed](
            schema_version=1,
            data=Feed(items=shelves, next_cursor=None),
            partial=not bool(shelves),
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]:
        lib = self._library_factory()
        self._ensure_seeded(lib)
        inc_pods = filter in ("all", "podcasts")
        inc_eps = filter in ("all", "episodes")
        if not inc_pods and not inc_eps:
            return Result[Search](
                schema_version=1,
                data=Search(items=[], next_cursor=None),
                partial=False,
                issues=[],
                fetched_at=utc_rfc3339_now(),
                freshness="fresh",
            )

        # Live public podcast directory lookup (iTunes Search API — public, zero API key)
        if (
            inc_pods
            and self._seed_defaults
            and os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1"
            and self._http_client_factory is None
        ):
            try:
                country = ctx.market if ctx.market != "ZZ" else ("BR" if ctx.locale == "pt-BR" else "US")
                timeout = httpx.Timeout(connect=2.5, read=4.0, write=2.5, pool=2.5)
                async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                    resp = await client.get(
                        "https://itunes.apple.com/search",
                        params={"media": "podcast", "entity": "podcast", "term": q, "country": country, "limit": 10},
                    )
                    if resp.status_code == 200:
                        payload = resp.json()
                        for row in (payload.get("results") or [])[:10]:
                            feed_url = str(row.get("feedUrl") or "").strip()
                            title = str(row.get("collectionName") or row.get("trackName") or "").strip()
                            if not feed_url.startswith("https://") or not title:
                                continue
                            publisher = str(row.get("artistName") or "").strip() or None
                            category = str(row.get("primaryGenreName") or "").strip() or None
                            art_url = str(row.get("artworkUrl600") or row.get("artworkUrl100") or "").strip() or None
                            if art_url and not art_url.startswith("https://"):
                                art_url = None
                            fid = derive_feed_id(feed_url)
                            art_id = derive_art_id(art_url) if art_url else None
                            existing_feed = lib.get_podcast_feed(fid)
                            if existing_feed is None:
                                lib.upsert_podcast_feed(
                                    feed_id=fid,
                                    feed_url=feed_url,
                                    title=title,
                                    publisher=publisher,
                                    description=None,
                                    category=category,
                                    language=ctx.locale,
                                    art_url=art_url,
                                    art_id=art_id,
                                    is_seed=False,
                                )
                            elif art_url and art_id and not existing_feed.get("art_url"):
                                lib.upsert_podcast_feed(
                                    feed_id=fid,
                                    feed_url=existing_feed["feed_url"],
                                    title=existing_feed["title"],
                                    publisher=existing_feed.get("publisher") or publisher,
                                    description=existing_feed.get("description"),
                                    category=existing_feed.get("category") or category,
                                    language=existing_feed.get("language") or ctx.locale,
                                    art_url=art_url,
                                    art_id=art_id,
                                    etag=existing_feed.get("etag"),
                                    last_modified=existing_feed.get("last_modified"),
                                    last_fetched_at=existing_feed.get("last_fetched_at"),
                                    is_seed=bool(existing_feed.get("is_seed")),
                                )
            except Exception:
                pass

        pod_rows, ep_rows = lib.search_podcasts_and_episodes(
            q,
            include_podcasts=inc_pods,
            include_episodes=inc_eps,
            limit=max(page.limit, 50),
        )
        feed_cache: dict[str, dict[str, Any]] = {r["feed_id"]: r for r in pod_rows}
        items: list[Any] = [self._row_to_podcast(r) for r in pod_rows]
        for er in ep_rows:
            parent = feed_cache.get(er["feed_id"]) or lib.get_podcast_feed(er["feed_id"])
            if parent:
                feed_cache[er["feed_id"]] = parent
            items.append(self._row_to_episode(er, parent))
        return Result[Search](
            schema_version=1,
            data=Search(items=items, next_cursor=None),
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def podcast(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PodcastDetail]:
        lib = self._library_factory()
        self._ensure_seeded(lib)
        row = lib.get_podcast_feed(id)
        if row is None:
            raise CatalogNotFoundError("catalog_not_found")
        offset = 0
        if page.cursor and page.cursor.isdigit():
            offset = int(page.cursor)
        ep_rows = lib.list_podcast_episodes(id, limit=page.limit + 1, offset=offset)
        # Auto-ingest live episodes on demand when opening a seed or newly discovered feed with 0 episodes
        if (
            not ep_rows
            and offset == 0
            and self._seed_defaults
            and os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1"
            and self._http_client_factory is None
            and row.get("feed_url")
        ):
            try:
                await run_in_threadpool(self.add_or_refresh_feed, str(row["feed_url"]))
                row = lib.get_podcast_feed(id) or row
                ep_rows = lib.list_podcast_episodes(id, limit=page.limit + 1, offset=offset)
            except Exception:
                pass
        has_more = len(ep_rows) > page.limit
        page_rows = ep_rows[: page.limit]
        next_cur = str(offset + page.limit) if has_more else None
        return Result[PodcastDetail](
            schema_version=1,
            data=PodcastDetail(
                show=self._row_to_podcast(row),
                episodes=Page[Episode](
                    items=[self._row_to_episode(r, row) for r in page_rows],
                    next_cursor=next_cur,
                ),
            ),
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def episode(self, ctx: Ctx, id: str) -> Result[Episode]:
        lib = self._library_factory()
        self._ensure_seeded(lib)
        row = lib.get_podcast_episode(id)
        if row is None:
            raise CatalogNotFoundError("catalog_not_found")
        parent = lib.get_podcast_feed(row["feed_id"])
        return Result[Episode](
            schema_version=1,
            data=self._row_to_episode(row, parent),
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    def resolve_episode_actions(self, episode_id: str) -> MediaAccess:
        lib = self._library_factory()
        row = lib.get_podcast_episode(episode_id)
        if row is None or not (row.get("enclosure_url") or "").strip():
            return MediaAccess(reason="catalog_not_found")
        return MediaAccess(
            stream_path=f"/api/music/catalog/v1/podcast_rss/episodes/{episode_id}/stream",
            offline_path=f"/api/music/catalog/v1/podcast_rss/episodes/{episode_id}/offline",
            export_path=None,
            open_at_source=None,
            playback_provider="podcast_rss",
            reason=None,
        )

    def resolve_episode_enclosure(self, episode_id: str) -> dict[str, Any]:
        """Look up an episode and validate its enclosure URL against SSRF before streaming/downloading."""
        lib = self._library_factory()
        row = lib.get_podcast_episode(episode_id)
        if row is None:
            raise CatalogNotFoundError("catalog_not_found")
        raw_url = (row.get("enclosure_url") or "").strip()
        safe_url = validate_public_https_url(raw_url, dns_resolver=self._dns_resolver)
        return {
            "episode_id": row["episode_id"],
            "feed_id": row["feed_id"],
            "guid": row["guid"],
            "title": row["title"],
            "enclosure_url": safe_url,
            "enclosure_mime": row.get("enclosure_mime") or "audio/mpeg",
            "enclosure_bytes": row.get("enclosure_bytes"),
        }

    async def fetch_editorial_art(self, art_id: str) -> tuple[bytes, str]:
        """Fetch, validate (<=2 MiB, <=8 MP), and re-encode registered podcast cover art."""
        art_url = self._art_registry.get(art_id)
        if not art_url:
            lib = self._library_factory()
            for feed in lib.list_podcast_feeds():
                if feed.get("art_id") == art_id and feed.get("art_url"):
                    art_url = feed["art_url"]
                    self._art_registry[art_id] = art_url
                    break
            if not art_url:
                try:
                    with lib._connect() as conn:
                        row = conn.execute(
                            "SELECT art_url FROM podcast_episodes WHERE art_id = ? AND art_url IS NOT NULL LIMIT 1",
                            (art_id,),
                        ).fetchone()
                        if row and row["art_url"]:
                            art_url = str(row["art_url"])
                            self._art_registry[art_id] = art_url
                except Exception:
                    pass
        if not art_url:
            raise CatalogNotFoundError("catalog_not_found")
        fetched = safe_https_get(
            art_url,
            max_bytes=MAX_ART_BYTES,
            accept="image/jpeg, image/png, image/webp",
            client_factory=self._http_client_factory,
            dns_resolver=self._dns_resolver,
        )
        try:
            with Image.open(BytesIO(fetched.content)) as img:
                w, h = img.size
                if w <= 0 or h <= 0 or (w * h) > MAX_ART_PIXELS:
                    raise PodcastSecurityError("invalid_art_dimensions", status_code=422)
                fmt = (img.format or "").upper()
                if fmt not in ("JPEG", "PNG", "WEBP"):
                    raise PodcastSecurityError("invalid_art_format", status_code=422)
                normalized = ImageOps.exif_transpose(img).convert("RGB")
                if max(normalized.size) > 800:
                    normalized.thumbnail((800, 800))
                out = BytesIO()
                normalized.save(out, format="JPEG", quality=88, optimize=True)
                return out.getvalue(), "image/jpeg"
        except CatalogError:
            raise
        except Exception:
            raise CatalogUpstreamInvalidError("catalog_upstream_invalid") from None


__all__ = [
    "MAX_ART_BYTES",
    "MAX_ART_PIXELS",
    "MAX_CHAPTERS_BYTES",
    "MAX_FEED_BYTES",
    "MAX_REDIRECT_HOPS",
    "PodcastRssCatalogProvider",
    "PodcastSecurityError",
    "SEED_PODCAST_FEEDS",
    "SafeFetchResult",
    "assert_safe_xml_bytes",
    "derive_art_id",
    "derive_episode_id",
    "derive_feed_id",
    "parse_itunes_duration_ms",
    "parse_itunes_explicit",
    "parse_podcast_chapters_json",
    "parse_pubdate_rfc3339",
    "parse_rss_feed",
    "safe_https_get",
    "sanitize_html_to_text",
    "validate_public_https_url",
]
