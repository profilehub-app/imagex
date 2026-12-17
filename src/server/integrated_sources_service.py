"""
Local opt-in source registry for IMAGEX Timeline (Option A).

Keeps all platform adapters and connector definitions available in code while ensuring
clean downloads/clones start with zero pre-installed sources and zero preloaded feeds.
Active source integrations are stored locally in gitignored `data/integrated_sources.json`.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import threading
from time import monotonic
from typing import Any
from urllib.parse import urlparse

from ..core import runtime_paths
from . import connector_registry
from . import profile_favorites_service
from .content_safety_service import SafeModeBlockedError, get_content_safety_service

_STORAGE_LOCK = threading.Lock()
_DISCOVERY_TASKS: dict[tuple[Path, str], asyncio.Task] = {}
_DISCOVERY_FAILURES: dict[tuple[Path, str], float] = {}
_DISCOVERY_RETRY_SECONDS = 300
_HOSTNAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$")
_EXPLICIT_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_PINTEREST_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)*pinterest\.[a-z]{2,}(?:\.[a-z]{2})?$", re.IGNORECASE)

_RESERVED_ROOT_SEGMENTS = frozenset(
    {
        "home",
        "explore",
        "pin",
        "pins",
        "ideas",
        "today",
        "business",
        "feed",
        "feeds",
        "subscriptions",
        "trending",
        "discover",
        "popular",
        "recent",
        "latest",
        "best",
        "new",
        "verified",
        "videos",
        "photos",
        "albums",
        "gifs",
        "playlists",
        "shorts",
        "search",
        "categories",
        "tags",
        "settings",
        "login",
        "signin",
        "signup",
        "register",
        "about",
        "privacy",
        "terms",
        "help",
        "i",
        "intent",
        "hashtag",
        "notifications",
        "messages",
        "compose",
    }
)

_BUILTIN_PLATFORMS: tuple[dict[str, Any], ...] = (
    {
        "id": "youtube",
        "displayName": "YouTube",
        "originUrl": "https://youtube.com",
        "domains": ("youtube.com", "youtu.be", "m.youtube.com", "music.youtube.com"),
        "kind": "builtin",
        "iconKind": "youtube",
    },
    {
        "id": "x",
        "displayName": "X",
        "originUrl": "https://x.com",
        "domains": ("x.com", "twitter.com", "mobile.x.com", "mobile.twitter.com"),
        "kind": "builtin",
        "iconKind": "x",
    },
    {
        "id": "pinterest",
        "displayName": "Pinterest",
        "originUrl": "https://pinterest.com",
        "domains": (
            "pinterest.com", "br.pinterest.com", "pt.pinterest.com", "pin.it",
            "pinterest.br", "pinterest.pt", "pinterest.co.uk", "pinterest.de",
            "pinterest.fr", "pinterest.es", "pinterest.it", "pinterest.jp",
            "pinterest.ca", "pinterest.com.mx", "pinterest.com.au",
        ),
        "kind": "builtin",
        "iconKind": "pinterest",
    },
    {
        "id": "imgur",
        "displayName": "Imgur",
        "originUrl": "https://imgur.com",
        "domains": ("imgur.com", "i.imgur.com"),
        "kind": "builtin",
        "iconKind": "imgur",
    },
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def get_integrated_sources_path() -> Path:
    override = (os.environ.get("IMAGEX_INTEGRATED_SOURCES_FILE") or "").strip()
    if override:
        return Path(override)
    return runtime_paths.get_app_base_dir() / "data" / "integrated_sources.json"


def _clean_host(raw_host: str) -> str:
    host = (raw_host or "").strip().lower().split(":", 1)[0]
    if host.startswith("www."):
        host = host[4:]
    return host


def _host_matches_domain(host: str, domain: str) -> bool:
    clean_d = _clean_host(domain)
    if not clean_d:
        return False
    if clean_d == "pinterest.com" and _PINTEREST_HOST_RE.match(host):
        return True
    return host == clean_d or host.endswith(f".{clean_d}")


def get_builtin_source_for_url(url: str) -> dict[str, Any] | None:
    host = _clean_host(urlparse(url).hostname or "")
    return next(
        (entry for entry in _BUILTIN_PLATFORMS if any(_host_matches_domain(host, domain) for domain in entry["domains"])),
        None,
    )


def get_builtin_source(source_id: str) -> dict[str, Any] | None:
    return next((entry for entry in _BUILTIN_PLATFORMS if entry["id"] == source_id), None)


def _record_domain_keys(record: dict[str, Any]) -> set[str]:
    keys: set[str] = set()
    for raw_dom in record.get("domains") or []:
        ch = _clean_host(str(raw_dom or "").removeprefix("*."))
        if ch:
            keys.add(ch)
    origin = str(record.get("originUrl") or "").strip()
    if origin:
        oh = _clean_host(urlparse(origin).hostname or "")
        if oh:
            keys.add(oh)
    return keys


def _normalize_source_record(raw: dict[str, Any]) -> dict[str, Any] | None:
    sid = str(raw.get("id") or raw.get("sourceId") or "").strip().lower()
    if not sid:
        return None
    raw_origin = str(raw.get("originUrl") or raw.get("addedVia") or "").strip()
    raw_domains = [str(d).strip().lower() for d in (raw.get("domains") or []) if str(d).strip()]
    adapter = connector_registry.get_native_adapter(sid)
    if adapter is None:
        for candidate_url in (
            raw_origin,
            *(f"https://{d.removeprefix('*.')}/" for d in raw_domains),
        ):
            if candidate_url:
                adapter = connector_registry.native_adapter_for_url(candidate_url)
                if adapter is not None:
                    break
    if adapter is not None:
        sid = adapter.id
    conn = None if adapter is not None or get_builtin_source(sid) is not None else (
        connector_registry.get_connector_descriptor(sid)
        or (connector_registry.find_connector_for_url(raw_origin) if raw_origin else None)
    )
    if conn is not None:
        sid = conn.id
    display_name = (
        adapter.display_name
        if adapter
        else (
            conn.display_name
            if conn is not None
            else str(raw.get("displayName") or sid.title()).strip() or sid
        )
    )
    origin_url = (
        adapter.origin_url
        if adapter
        else (
            conn.effective_base_url()
            if conn is not None
            else str(raw.get("originUrl") or f"https://{sid}.com").strip()
        )
    )
    kind = "builtin" if adapter else (
        "connector" if conn is not None else (str(raw.get("kind") or "builtin").strip() or "builtin")
    )
    domains = (
        list(adapter.domains)
        if adapter
        else (
            list(conn.domains) or raw_domains
            if conn is not None
            else raw_domains
        )
    )
    return {
        "id": sid,
        "displayName": display_name,
        "originUrl": origin_url,
        "domains": domains,
        "kind": kind,
        "addedVia": str(raw.get("addedVia") or origin_url).strip(),
        "integratedAt": str(raw.get("integratedAt") or _now_iso()).strip(),
    }


def _atomic_write_payload(path: Path, sources: list[dict[str, Any]], excluded: set[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".json.tmp")
    payload = {
        "version": 1,
        "updatedAt": _now_iso(),
        "sources": sources,
        "excludedFavoriteSources": sorted(excluded),
    }
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_path.replace(path)


def _native_catalog_entry(adapter: connector_registry.NativeAdapter) -> dict[str, Any]:
    return {
        "id": adapter.id, "displayName": adapter.display_name, "originUrl": adapter.origin_url,
        "domains": adapter.domains, "kind": "builtin", "iconKind": "connector",
    }


def _builtin_lookup() -> dict[str, dict[str, Any]]:
    return {
        **{item["id"]: item for item in _BUILTIN_PLATFORMS},
        **{row.id: _native_catalog_entry(row) for row in connector_registry.load_connector_bundle().native_adapters},
    }


def _record_from_integration(resolved: dict[str, Any], *, integrated_at: str = "") -> dict[str, Any] | None:
    return _normalize_source_record({
        "id": resolved["sourceId"],
        "displayName": resolved["displayName"],
        "originUrl": resolved["originUrl"],
        "domains": resolved["domains"],
        "kind": resolved["kind"],
        "addedVia": resolved["targetUrl"],
        "integratedAt": integrated_at,
    })


def _read_locked(path: Path) -> tuple[list[dict[str, Any]], set[str]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw_list = raw.get("sources") if isinstance(raw, dict) else raw
    raw_excluded = raw.get("excludedFavoriteSources") if isinstance(raw, dict) else None
    excluded = {value for value in raw_excluded if isinstance(value, str)} if isinstance(raw_excluded, list) else set()
    sources: dict[str, dict[str, Any]] = {}
    seen_domains: set[str] = set()
    for item in raw_list if isinstance(raw_list, list) else []:
        if isinstance(item, dict) and (record := _normalize_source_record(item)):
            doms = _record_domain_keys(record)
            if record["id"] in sources or (doms and doms.issubset(seen_domains)):
                continue
            sources[record["id"]] = record
            seen_domains.update(doms)
    return list(sources.values()), excluded


def _with_favorite_sources(rows: list[dict[str, Any]], excluded: set[str]) -> list[dict[str, Any]]:
    sources: dict[str, dict[str, Any]] = {}
    seen_domains: set[str] = set()
    for row in rows:
        sources[row["id"]] = row
        seen_domains.update(_record_domain_keys(row))
    saved = profile_favorites_service.load_favorite_profiles(include_hidden=not get_content_safety_service().is_enabled())
    with connector_registry.connector_config_paths_for_scan():
        for entry in saved:
            url = entry.get("url") if isinstance(entry, dict) else None
            if not isinstance(url, str):
                continue
            try:
                resolved = resolve_integration_url(url)
            except (SafeModeBlockedError, ValueError):
                continue
            sid = resolved.get("sourceId")
            if sid and sid not in sources and sid not in excluded:
                added_at = entry.get("added_at")
                try:
                    timestamp = datetime.fromtimestamp(added_at, timezone.utc).isoformat()
                except (TypeError, ValueError, OverflowError, OSError):
                    timestamp = ""
                if record := _record_from_integration(resolved, integrated_at=timestamp):
                    doms = _record_domain_keys(record)
                    if not (doms and doms.issubset(seen_domains)):
                        sources[sid] = record
                        seen_domains.update(doms)
    # Favorite-derived integrations are projected from the saved URLs. Explicit
    # integrations and explicit removals are persisted by their own actions.
    return list(sources.values())


def load_integrated_sources() -> list[dict[str, Any]]:
    path = get_integrated_sources_path()
    with _STORAGE_LOCK:
        rows = _with_favorite_sources(*_read_locked(path))
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    out: list[dict[str, Any]] = []
    for row in rows:
        verdict = safety.classify_source(row["id"], domains=tuple(row.get("domains") or ()))
        if safe_locked and verdict.is_nsfw:
            continue
        out.append(
            {
                **row,
                "contentSafety": {
                    "isNsfw": verdict.is_nsfw,
                    "source": verdict.source,
                    "reason": verdict.reason,
                    "override": verdict.explicit_state,
                },
            }
        )
    return out


def get_integrated_source_ids() -> set[str]:
    return {item["id"] for item in load_integrated_sources()}


def list_supported_integration_catalog() -> list[dict[str, Any]]:
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in _builtin_lookup().values():
        seen.add(item["id"])
        domains = list(item["domains"])
        verdict = safety.classify_source(item["id"], domains=tuple(domains))
        if safe_locked and verdict.is_nsfw:
            continue
        out.append(
            {
                "id": item["id"],
                "displayName": item["displayName"],
                "originUrl": item["originUrl"],
                "domains": domains,
                "kind": item["kind"],
                "iconKind": item["iconKind"],
                "contentRating": connector_registry.get_content_rating_for_source(item["id"]),
                "contentSafety": {
                    "isNsfw": verdict.is_nsfw,
                    "source": verdict.source,
                    "reason": verdict.reason,
                    "override": verdict.explicit_state,
                },
            }
        )
    for conn in (
        *connector_registry.list_catalog_descriptors(),
        *connector_registry.list_forum_descriptors(),
        *connector_registry.list_video_portal_descriptors(),
    ):
        if conn.id in seen:
            continue
        seen.add(conn.id)
        verdict = safety.classify_source(conn.id, domains=tuple(conn.domains))
        if safe_locked and verdict.is_nsfw:
            continue
        out.append(
            {
                "id": conn.id,
                "displayName": conn.display_name,
                "originUrl": conn.effective_base_url(),
                "domains": list(conn.domains),
                "kind": "connector",
                "iconKind": getattr(conn, "icon_kind", "connector"),
                "contentRating": getattr(conn, "content_rating", "auto"),
                "contentSafety": {
                    "isNsfw": verdict.is_nsfw,
                    "source": verdict.source,
                    "reason": verdict.reason,
                    "override": verdict.explicit_state,
                },
            }
        )
    return out


def _normalize_http_url(raw_url: str) -> str | None:
    text = (raw_url or "").strip()
    if not text or any(ch.isspace() for ch in text):
        return None
    if _EXPLICIT_SCHEME_RE.match(text):
        lower = text.lower()
        if not (lower.startswith("http://") or lower.startswith("https://")):
            return None
    else:
        if "." not in text.split("/", 1)[0]:
            return None
        text = f"https://{text}"

    try:
        parsed = urlparse(text)
    except Exception:
        return None
    if parsed.scheme not in {"http", "https"}:
        return None
    host = _clean_host(parsed.netloc)
    if not host or not _HOSTNAME_RE.match(host):
        return None
    return parsed.geturl()


def _extract_profile_hint(
    source_id: str,
    normalized_url: str,
    connector: Any | None = None,
) -> tuple[str, str | None]:
    parsed = urlparse(normalized_url)
    segments = [seg for seg in parsed.path.split("/") if seg]
    if not segments:
        return ("network", None)

    first = segments[0].lower()
    if first in _RESERVED_ROOT_SEGMENTS:
        return ("network", None)

    if connector is not None:
        url_hints = dict(getattr(connector, "url_hints", {}) or {})
        entity_prefixes = [str(p).strip("/").lower() for p in (url_hints.get("entityPrefixes") or [])]
        if first in entity_prefixes and len(segments) >= 2:
            handle = segments[1].lstrip("@")
            return ("profile", f"@{handle}" if handle else None)
        if parsed.path.strip("/") in {"", "popular", "recent", "latest", "best", "verified"}:
            return ("network", None)
        return ("profile", f"@{segments[-1].lstrip('@')}")

    if source_id == "youtube":
        if first.startswith("@"):
            return ("profile", segments[0])
        if first in {"channel", "c", "user"} and len(segments) >= 2:
            return ("profile", segments[1] if segments[1].startswith("@") else f"@{segments[1]}")
        return ("network", None)

    if source_id == "x":
        handle = segments[0].lstrip("@")
        return ("profile", f"@{handle}" if handle else None)

    if source_id == "pinterest":
        host = _clean_host(parsed.netloc)
        if host == "pin.it" or first in {"pin", "pins", "ideas", "today", "business", "search", "br", "pt", "es", "en", "fr", "de", "it", "jp", "uk", "au", "ca", "mx"} or first.startswith("_"):
            return ("network", None)
        handle = segments[0].lstrip("@")
        return ("profile", f"@{handle}" if handle else None)

    if source_id == "imgur":
        if first == "user" and len(segments) >= 2:
            return ("profile", f"@{segments[1].lstrip('@')}")
        if len(segments) >= 1 and first not in {"t", "r", "gallery", "a"}:
            return ("profile", f"@{segments[0].lstrip('@')}")
        return ("network", None)

    if first in {"profile", "profiles", "channel", "channels", "model", "models", "users", "creator", "creators", "artists"} and len(segments) >= 2:
        return ("profile", f"@{segments[1].lstrip('@')}")

    return ("network", None)


def resolve_integration_url(raw_url: str) -> dict[str, Any]:
    normalized = _normalize_http_url(raw_url)
    if not normalized:
        return {
            "ok": False,
            "matched": False,
            "supported": False,
            "reason": "invalid_url",
        }

    safety = get_content_safety_service()
    safety.assert_url_allowed(normalized)

    parsed = urlparse(normalized)
    host = _clean_host(parsed.netloc)

    adapter = connector_registry.native_adapter_for_url(normalized)
    if adapter is not None:
        safety.assert_source_allowed(adapter.id, domains=tuple(adapter.domains))
        level, handle = _extract_profile_hint(adapter.id, normalized)
        if level == "network" and any(pattern.fullmatch(parsed.path) for pattern in adapter.profile_paths):
            segments = [part for part in parsed.path.split("/") if part]
            level, handle = "profile", ("@" + segments[1].lstrip("@")) if len(segments) > 1 else None
        return {
            **_native_catalog_entry(adapter), "ok": True, "matched": True, "supported": True,
            "sourceId": adapter.id, "level": level, "targetUrl": normalized,
            "suggestedHandle": handle,
        }
    connector = connector_registry.find_connector_for_url(normalized)
    if connector is not None:
        safety.assert_source_allowed(connector.id, domains=tuple(connector.domains))
        level, handle = _extract_profile_hint(connector.id, normalized, connector=connector)
        return {
            "ok": True,
            "matched": True,
            "supported": True,
            "sourceId": connector.id,
            "displayName": connector.display_name,
            "kind": "connector",
            "originUrl": connector.effective_base_url(),
            "domains": list(connector.domains) or [host],
            "level": level,
            "targetUrl": normalized,
            "suggestedHandle": handle,
            "iconKind": getattr(connector, "icon_kind", "connector"),
        }

    for entry in _BUILTIN_PLATFORMS:
        if any(_host_matches_domain(host, domain) for domain in entry["domains"]):
            safety.assert_source_allowed(entry["id"], domains=tuple(entry["domains"]))
            level, handle = _extract_profile_hint(entry["id"], normalized)
            return {
                "ok": True,
                "matched": True,
                "supported": True,
                "sourceId": entry["id"],
                "displayName": entry["displayName"],
                "kind": "builtin",
                "originUrl": entry["originUrl"],
                "domains": list(entry["domains"]),
                "level": level,
                "targetUrl": normalized,
                "suggestedHandle": handle,
                "iconKind": entry["iconKind"],
            }

    return {
        "ok": False,
        "matched": False,
        "supported": False,
        "host": host,
        "targetUrl": normalized,
        "reason": "unsupported_domain",
    }


def integrate_url(raw_url: str) -> dict[str, Any]:
    resolved = resolve_integration_url(raw_url)
    path = get_integrated_sources_path()
    with _STORAGE_LOCK:
        current, excluded = _read_locked(path)
        active = _with_favorite_sources(current, excluded)
        if not resolved.get("ok") or not resolved.get("supported"):
            return {
                "ok": False,
                "matched": False,
                "supported": bool(resolved.get("supported")),
                "reason": resolved.get("reason", "unsupported_domain"),
                "host": resolved.get("host"),
                "sources": active,
            }

        source_id = str(resolved["sourceId"]).lower()
        already_integrated = any(row["id"] == source_id for row in active)
        if not any(row["id"] == source_id for row in current):
            if new_row := _record_from_integration(resolved):
                current.append(new_row)
                excluded.discard(source_id)
                _atomic_write_payload(path, current, excluded)

        integration_payload = {
            **resolved,
            "alreadyIntegrated": already_integrated,
        }
        return {
            "ok": True,
            "matched": True,
            "supported": True,
            "integration": integration_payload,
            "sources": _with_favorite_sources(current, excluded),
        }


async def discover_saved_favorite_source(raw_url: str) -> bool:
    """Try the same discovery as a pasted link, once per unresolved favorite host."""
    resolved = resolve_integration_url(raw_url)
    if resolved.get("reason") != "unsupported_domain":
        return bool(resolved.get("supported"))
    if not profile_favorites_service.is_saved_favorite_url(raw_url):
        return False

    key = connector_registry.get_writable_connectors_path(), resolved["host"]
    now = monotonic()
    for expired in [item for item, until in _DISCOVERY_FAILURES.items() if until <= now]:
        del _DISCOVERY_FAILURES[expired]
    if key in _DISCOVERY_FAILURES:
        return False

    async def discover() -> bool:
        from .connector_autodiscover import autodiscover_connector_for_url

        try:
            result = await autodiscover_connector_for_url(resolved["targetUrl"])
            if result.get("ok"):
                return True
            _DISCOVERY_FAILURES[key] = monotonic() + _DISCOVERY_RETRY_SECONDS
            return False
        finally:
            _DISCOVERY_TASKS.pop(key, None)

    task = _DISCOVERY_TASKS.get(key)
    if task is None:
        task = asyncio.create_task(discover())
        _DISCOVERY_TASKS[key] = task
    return await asyncio.shield(task)


def remove_integrated_source(source_id: str) -> list[dict[str, Any]]:
    sid = (source_id or "").strip().lower()
    path = get_integrated_sources_path()
    with _STORAGE_LOCK:
        current, excluded = _read_locked(path)
        updated = [row for row in current if row["id"] != sid]
        excluded.add(sid)
        _atomic_write_payload(path, updated, excluded)
        return _with_favorite_sources(updated, excluded)


def clear_integrated_sources() -> list[dict[str, Any]]:
    path = get_integrated_sources_path()
    with _STORAGE_LOCK:
        current, excluded = _read_locked(path)
        excluded.update(row["id"] for row in _with_favorite_sources(current, excluded))
        _atomic_write_payload(path, [], excluded)
        return []
