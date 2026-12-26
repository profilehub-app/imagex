"""Async external push dispatchers for Web Push (RFC 8291) and ntfy."""

from __future__ import annotations

from dataclasses import dataclass
from email.header import Header
import json
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
from .web_push_crypto import (
    VapidKeyPair,
    build_vapid_headers,
    encrypt_web_push_payload,
)


@dataclass(frozen=True)
class PushResult:
    """Outcome of a single external push dispatch attempt."""

    ok: bool
    expired: bool = False
    status_code: int = 0
    error: str | None = None


def _safe_https_url(url: str) -> str:
    cleaned = (url or "").strip()
    parts = urlsplit(cleaned)
    if parts.scheme != "https" or not parts.netloc:
        return ""
    return cleaned.rstrip("/")


def _encode_http_header(value: str) -> str:
    text = (value or "").replace("\r", " ").replace("\n", " ").strip()
    try:
        text.encode("ascii")
        return text
    except UnicodeEncodeError:
        return Header(text, "utf-8").encode()


def _normalize_hash_route(raw_route: str, fallback: str) -> str:
    cleaned = (raw_route or "").strip()
    if not cleaned:
        return fallback
    if cleaned.startswith("/#/"):
        return cleaned
    if cleaned.startswith("#/"):
        return f"/{cleaned}"
    if cleaned.startswith("/"):
        return f"/#{cleaned}"
    return fallback


def _safe_image_url(raw_url: Any) -> str:
    if not isinstance(raw_url, str):
        return ""
    cleaned = raw_url.strip()
    if not cleaned:
        return ""
    if cleaned.startswith("/") and not cleaned.startswith("//"):
        return cleaned
    parts = urlsplit(cleaned)
    if parts.scheme in ("http", "https") and parts.netloc:
        return cleaned
    return ""


def _map_open_kind(content_kind: str) -> str:
    kind = (content_kind or "").strip().lower()
    if kind in ("video", "short"):
        return "video"
    if kind in ("album", "photo", "gif", "pin"):
        return "album"
    if kind in ("forum_thread", "forum_post"):
        return "forum_thread"
    return "profile"


def _build_timeline_deep_link(item: dict[str, Any]) -> str:
    content_kind = str(item.get("contentKind") or "").strip().lower()
    open_kind = _map_open_kind(content_kind)
    watch_url = str(item.get("watchUrl") or "").strip()
    creator_url = str(item.get("creatorUrl") or "").strip()
    title = str(item.get("itemTitle") or item.get("title") or "").strip()
    source_id = str(item.get("sourceId") or "").strip()

    params: list[str] = [f"open={quote(open_kind, safe='')}"]
    if watch_url:
        params.append(f"url={quote(watch_url, safe='')}")
    if creator_url:
        params.append(f"creator={quote(creator_url, safe='')}")
    if title:
        params.append(f"title={quote(title, safe='')}")
    if source_id:
        params.append(f"source={quote(source_id, safe='')}")
    return f"/#/timeline-preview?{'&'.join(params)}"


def build_external_push_payload(item: dict[str, Any], discreet: bool, language: str) -> dict[str, Any]:
    """Format notification item for external push while respecting Discreet Lock-Screen Mode."""
    is_pt = str(language or "").lower().startswith("pt")
    category = str(item.get("category") or "local")

    if discreet:
        if item.get("offlineReady"):
            body = "Download offline pronto" if is_pt else "Offline download ready"
            discreet_url = "/#/music-lab" if category == "music" else "/#/timeline-preview"
        elif category == "creator":
            body = "Nova atualização disponível" if is_pt else "New update available"
            discreet_url = "/#/timeline-preview"
        elif category == "music":
            body = "Nova atualização no Music Hub" if is_pt else "New update in Music Hub"
            discreet_url = "/#/music-lab"
        elif category == "update":
            body = "Nova atualização disponível" if is_pt else "New app update available"
            discreet_url = "/#/timeline-preview"
        else:
            body = "Nova notificação no ImageX" if is_pt else "New notification in ImageX"
            discreet_url = "/#/timeline-preview"
        return {
            "title": "ImageX",
            "body": body,
            "tag": f"imagex-{category}",
            "url": discreet_url,
        }

    target_url = "/#/timeline-preview"
    if item.get("settingsSection") == "notifications" or item.get("linkViewId") == "settings":
        target_url = "/#/settings?section=notifications"
    elif category == "music":
        raw_music_route = item.get("musicRoute")
        target_url = (
            _normalize_hash_route(raw_music_route, "/#/music-lab")
            if isinstance(raw_music_route, str) and raw_music_route.strip()
            else "/#/music-lab"
        )
    elif isinstance(item.get("watchUrl"), str) and item["watchUrl"].strip():
        raw_watch = item["watchUrl"].strip()
        if raw_watch.startswith("/#/") or raw_watch.startswith("#/"):
            target_url = _normalize_hash_route(raw_watch, "/#/timeline-preview")
        else:
            target_url = _build_timeline_deep_link(item)
    elif category == "creator" and isinstance(item.get("creatorUrl"), str) and item["creatorUrl"].strip():
        target_url = _build_timeline_deep_link(item)
    elif isinstance(item.get("linkViewId"), str) and item["linkViewId"].strip():
        target_url = f"/#/{item['linkViewId'].strip()}"

    raw_tag = item.get("tag")
    tag = raw_tag.strip() if isinstance(raw_tag, str) and raw_tag.strip() else str(item.get("id") or f"imagex-{category}")

    payload: dict[str, Any] = {
        "title": str(item.get("title") or "ImageX"),
        "body": str(item.get("message") or ""),
        "tag": tag,
        "url": target_url,
    }
    image_url = _safe_image_url(item.get("thumbnailUrl"))
    if image_url:
        payload["image"] = image_url
    # Rich metadata fields consumed directly by public/sw.js (omitted strictly when discreet=True)
    for rich_key in (
        "watchUrl",
        "creatorUrl",
        "creatorName",
        "creatorAvatarUrl",
        "thumbnailUrl",
        "contentKind",
        "sourceId",
        "itemTitle",
        "musicRoute",
        "settingsSection",
    ):
        raw_val = item.get(rich_key)
        if isinstance(raw_val, str) and raw_val.strip():
            payload[rich_key] = raw_val.strip()
    badge_count = item.get("badgeCount")
    if isinstance(badge_count, int) and not isinstance(badge_count, bool) and badge_count >= 0:
        payload["badgeCount"] = badge_count
    return payload


async def send_web_push(
    subscription: dict[str, Any],
    payload_dict: dict[str, Any],
    vapid: VapidKeyPair,
    client: httpx.AsyncClient | None = None,
) -> PushResult:
    """Encrypt and POST a Web Push payload to a browser push subscription endpoint."""
    endpoint = str(subscription.get("endpoint") or "").strip()
    keys = subscription.get("keys") if isinstance(subscription.get("keys"), dict) else {}
    p256dh = str(keys.get("p256dh") or "").strip()
    auth = str(keys.get("auth") or "").strip()
    if not endpoint.startswith("https://") or not p256dh or not auth:
        return PushResult(ok=False, error="Invalid push subscription payload")

    try:
        headers = build_vapid_headers(endpoint, vapid)
        body_bytes = encrypt_web_push_payload(
            json.dumps(payload_dict, ensure_ascii=False).encode("utf-8"),
            p256dh,
            auth,
        )
    except Exception as exc:
        return PushResult(ok=False, error=str(exc))

    owns_client = client is None
    active_client = client or httpx.AsyncClient(
        transport=PublicHTTPSHttpxTransport(),
        timeout=15.0,
        follow_redirects=False,
    )
    try:
        response = await active_client.post(endpoint, content=body_bytes, headers=headers)
        if 200 <= response.status_code < 300:
            return PushResult(ok=True, status_code=response.status_code)
        expired = response.status_code in (404, 410)
        return PushResult(
            ok=False,
            expired=expired,
            status_code=response.status_code,
            error=f"HTTP {response.status_code}",
        )
    except httpx.HTTPError as exc:
        return PushResult(ok=False, error=str(exc))
    finally:
        if owns_client:
            await active_client.aclose()


async def send_ntfy(
    server_url: str,
    topic: str,
    title: str,
    body: str,
    token: str | None = None,
    client: httpx.AsyncClient | None = None,
) -> PushResult:
    """Publish an informational push alert to an ntfy topic without attaching a Click URL."""
    base_url = _safe_https_url(server_url)
    clean_topic = (topic or "").strip().strip("/")
    if not base_url or not clean_topic or "/" in clean_topic:
        return PushResult(ok=False, error="Invalid ntfy server URL or topic")

    target_url = f"{base_url}/{clean_topic}"
    headers: dict[str, str] = {
        "Title": _encode_http_header(title or "ImageX"),
    }
    if token and token.strip():
        headers["Authorization"] = f"Bearer {token.strip()}"

    owns_client = client is None
    active_client = client or httpx.AsyncClient(
        transport=PublicHTTPSHttpxTransport(),
        timeout=15.0,
        follow_redirects=False,
    )
    try:
        response = await active_client.post(
            target_url,
            content=(body or "").encode("utf-8"),
            headers=headers,
        )
        if 200 <= response.status_code < 300:
            return PushResult(ok=True, status_code=response.status_code)
        return PushResult(ok=False, status_code=response.status_code, error=f"HTTP {response.status_code}")
    except httpx.HTTPError as exc:
        return PushResult(ok=False, error=str(exc))
    finally:
        if owns_client:
            await active_client.aclose()
