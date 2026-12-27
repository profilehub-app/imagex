"""Central Content Safety (Safe Mode / NSFW Lock) service.

Acts as the single source of truth for lock state, configurable policies,
scrypt PIN protection, 5-tier source-agnostic classification, Safe Asset URL
Allowlist indexing, learned domain cache, and real-time SSE pub/sub.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
import threading
import time
from typing import Any, Callable
import unicodedata
from urllib.parse import parse_qs, urlsplit, urlunsplit

from ..core import runtime_paths
from . import connector_registry
from .content_safety_signals import (
    HtmlSafetySignal,
    inspect_html_safety,
    inspect_platform_item_flags,
    score_metadata_heuristics,
)


class SafeModeBlockedError(RuntimeError):
    """Raised when Safe Mode blocks loading/serving NSFW content."""

    def __init__(self, reason: str = "safe_mode", message: str = "Content blocked while Safe Mode is active."):
        super().__init__(message)
        self.code = "SAFE_MODE_BLOCKED"
        self.reason = reason
        self.message = message


class SafeModeLockedError(RuntimeError):
    """Raised when an operation requires Safe Mode to be unlocked first."""

    def __init__(self, reason: str = "safe_mode_locked", message: str = "Unlock Safe Mode before performing this action."):
        super().__init__(message)
        self.code = "SAFE_MODE_LOCKED"
        self.reason = reason
        self.message = message


class PinRequiredError(ValueError):
    pass


class InvalidPinError(ValueError):
    pass


class PinThrottledError(RuntimeError):
    def __init__(self, retry_after: int):
        super().__init__(f"Too many incorrect PIN attempts. Try again in {retry_after}s.")
        self.retry_after = retry_after


OVERRIDE_ENTITY_TYPES = (
    "sources",
    "domains",
    "creators",
    "albumFolders",
    "videoFolders",
    "playlists",
    "albums",
    "videos",
    "directories",
)
VALID_OVERRIDE_STATES = ("nsfw", "sfw", "auto")
VALID_DELETE_POLICIES = ("preserve_hidden", "block_while_locked")
VALID_OS_HIDING_MODES = ("hidden_and_system", "hidden_only", "off")
@dataclass(frozen=True)
class SafetyVerdict:
    is_nsfw: bool
    source: str
    reason: str
    explicit_state: str = "auto"


@dataclass(frozen=True)
class SafetyPolicies:
    allow_remote_assets_for_safe_overrides: bool = True
    mixed_container_delete_policy: str = "preserve_hidden"
    strict_unrated_connectors: bool = False
    quick_lock_shortcut_enabled: bool = True
    os_file_hiding_mode: str = "hidden_and_system"
    hide_unattributed_local_media: bool = False
    visual_classifier_enabled: bool = False
    visual_classifier_threshold: float = 0.80
    allow_music_hub_in_safe_mode: bool = True

    def to_camel_dict(self) -> dict[str, Any]:
        return {
            "allowRemoteAssetsForSafeOverrides": self.allow_remote_assets_for_safe_overrides,
            "mixedContainerDeletePolicy": self.mixed_container_delete_policy,
            "strictUnratedConnectors": self.strict_unrated_connectors,
            "quickLockShortcutEnabled": self.quick_lock_shortcut_enabled,
            "osFileHidingMode": self.os_file_hiding_mode,
            "hideUnattributedLocalMedia": self.hide_unattributed_local_media,
            "visualClassifierEnabled": self.visual_classifier_enabled,
            "visualClassifierThreshold": self.visual_classifier_threshold,
            "allowMusicHubInSafeMode": self.allow_music_hub_in_safe_mode,
        }


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _clean_host(raw: str) -> str:
    txt = str(raw or "").strip()
    if not txt:
        return ""
    if "://" in txt:
        try:
            txt = urlsplit(txt).hostname or ""
        except ValueError:
            return ""
    h = txt.lower().split(":", 1)[0].strip(".")
    if h.startswith("www."):
        h = h[4:]
    elif h.startswith("m."):
        h = h[2:]
    return h


_INTERNAL_PROXY_PREFIXES = (
    "/api/proxy-video-stream",
    "/api/profile-hub/timeline/offline-mp4",
    "/api/proxy-image",
)


def unwrap_internal_proxy_urls(raw_url: str, max_depth: int = 4) -> list[str]:
    """Unwrap internal proxy URLs to recover external http(s) target and referer URLs.

    Returns a deduplicated, order-preserving list of external URLs. Purely local
    or unattributed internal paths (`local://`, `/api/...`, `demo:`) yield `[]`.
    """
    initial = str(raw_url or "").strip()
    if not initial:
        return []

    def _is_internal_proxy(url: str) -> bool:
        try:
            path = (urlsplit(url).path or "").rstrip("/")
        except ValueError:
            return False
        return any(path == prefix or path.startswith(f"{prefix}/") for prefix in _INTERNAL_PROXY_PREFIXES)

    if not _is_internal_proxy(initial):
        if initial.startswith(("local://", "/api/", "demo:")):
            return []
        if not initial.lower().startswith(("http://", "https://")):
            return []
        return [initial]

    results: list[str] = []
    seen: set[str] = set()
    queue: list[tuple[str, int]] = [(initial, 0)]
    visited: set[str] = set()

    while queue:
        current, depth = queue.pop(0)
        if current in visited or depth > max_depth:
            continue
        visited.add(current)
        if not _is_internal_proxy(current):
            if current.lower().startswith(("http://", "https://")) and current not in seen:
                seen.add(current)
                results.append(current)
            continue
        try:
            query = parse_qs(urlsplit(current).query, keep_blank_values=False)
        except ValueError:
            continue
        for key in ("url", "referer"):
            for value in query.get(key) or ():
                candidate = str(value or "").strip()
                if not candidate:
                    continue
                if _is_internal_proxy(candidate):
                    if depth < max_depth:
                        queue.append((candidate, depth + 1))
                elif candidate.lower().startswith(("http://", "https://")) and candidate not in seen:
                    seen.add(candidate)
                    results.append(candidate)
    return results


def _normalize_url(raw: str) -> str:
    txt = str(raw or "").strip()
    if not txt:
        return ""
    if txt.startswith("local://"):
        return txt
    try:
        parts = urlsplit(txt)
    except ValueError:
        return ""
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return ""
    host = (parts.hostname or "").lower()
    if parts.port:
        netloc = f"{host}:{parts.port}"
    else:
        netloc = host
    return urlunsplit((parts.scheme.lower(), netloc, parts.path.rstrip("/"), parts.query, ""))


def _normalize_folder_key(folder: str) -> str:
    return str(folder or "").strip().casefold()


_GENERIC_CATCHALL_FOLDERS = frozenset(
    {
        "geral",
        "general",
        "extraidos",
        "extracted",
        "random",
        "downloads",
        "download",
        "misc",
        "outros",
        "other",
        "default",
        "videos",
        "albums",
        "instagram",
        "youtube",
        "shorts",
        "unsorted",
        "inbox",
        "temp",
        "tmp",
    }
)


def is_generic_folder(folder_name: str) -> bool:
    """Return True when folder_name is a general catch-all bucket rather than a dedicated collection/creator folder."""
    raw = str(folder_name or "").strip()
    if not raw:
        return True
    nfkd = unicodedata.normalize("NFKD", raw)
    stripped = "".join(ch for ch in nfkd if not unicodedata.combining(ch)).strip().casefold()
    return not stripped or stripped in _GENERIC_CATCHALL_FOLDERS


def _normalize_creator_key(value: str) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    if "://" in raw:
        return _normalize_url(raw).lower()
    return raw.lower()


def _normalize_entity_key(entity_type: str, entity_id: str) -> str:
    raw = str(entity_id or "").strip()
    if not raw:
        return ""
    if entity_type == "sources":
        return raw.lower()
    if entity_type == "domains":
        return _clean_host(raw)
    if entity_type == "creators":
        return _normalize_creator_key(raw)
    if entity_type in ("albumFolders", "videoFolders"):
        return _normalize_folder_key(raw)
    if entity_type == "directories":
        return _normalize_url(raw).lower() if "://" in raw else raw
    return raw


_MULTI_LABEL_PUBLIC_SUFFIXES = frozenset(
    {
        "co.uk",
        "org.uk",
        "ac.uk",
        "gov.uk",
        "me.uk",
        "net.uk",
        "com.br",
        "net.br",
        "org.br",
        "gov.br",
        "edu.br",
        "com.au",
        "net.au",
        "org.au",
        "gov.au",
        "edu.au",
        "co.jp",
        "ne.jp",
        "or.jp",
        "ac.jp",
        "go.jp",
        "org.jp",
        "com.mx",
        "org.mx",
        "com.ar",
        "com.co",
        "com.tr",
        "com.cn",
        "net.cn",
        "org.cn",
        "com.tw",
        "com.hk",
        "com.sg",
        "co.kr",
        "co.in",
        "org.in",
        "net.in",
        "co.nz",
        "org.nz",
        "co.za",
        "co.id",
        "co.th",
        "com.pl",
        "com.ua",
        "com.es",
        "com.pt",
        "com.fr",
        "com.de",
        "com.it",
        "com.ru",
        "co.il",
        "com.my",
        "com.ph",
        "com.vn",
        "com.pe",
        "com.ve",
        "com.ec",
        "com.uy",
        "com.py",
        "com.bo",
        "com.cl",
    }
)

_SHARED_MULTI_TENANT_SUFFIXES = frozenset(
    {
        "blogspot.com",
        "blogspot.com.br",
        "blogspot.co.uk",
        "blogspot.jp",
        "blogspot.de",
        "blogspot.fr",
        "blogspot.es",
        "blogspot.it",
        "blogspot.pt",
        "blogspot.com.au",
        "blogspot.mx",
        "blogspot.in",
        "github.io",
        "gitlab.io",
        "pages.dev",
        "vercel.app",
        "netlify.app",
        "herokuapp.com",
        "appspot.com",
        "firebaseapp.com",
        "web.app",
        "wordpress.com",
        "wixsite.com",
        "tumblr.com",
        "substack.com",
        "medium.com",
        "cloudfront.net",
        "amazonaws.com",
        "azurewebsites.net",
        "googleusercontent.com",
        "r2.dev",
        "workers.dev",
        "neocities.org",
        "carrd.co",
        "notion.site",
        "itch.io",
        "myshopify.com",
        "squarespace.com",
        "webflow.io",
        "fly.dev",
        "onrender.com",
        "railway.app",
        "hf.space",
        "replit.app",
        "glitch.me",
        "pythonanywhere.com",
        "livejournal.com",
        "fc2.com",
        "sakura.ne.jp",
        "dmm.co.jp",
        "ocn.ne.jp",
    }
)

_REGIONAL_BLOGSPOT_SUFFIX_RE = re.compile(
    r"(?:^|\.)blogspot\.(?:[a-z]{2,3}|com\.[a-z]{2}|co\.[a-z]{2})$"
)
_REGIONAL_BLOGSPOT_BARE_RE = re.compile(
    r"^blogspot\.(?:[a-z]{2,3}|com\.[a-z]{2}|co\.[a-z]{2})$"
)


def _is_shared_multi_tenant_host(host: str) -> bool:
    h = _clean_host(host)
    if not h:
        return False
    if any(h == s or h.endswith("." + s) for s in _SHARED_MULTI_TENANT_SUFFIXES):
        return True
    return bool(_REGIONAL_BLOGSPOT_SUFFIX_RE.search(h))


def _is_bare_shared_multi_tenant_suffix(host: str) -> bool:
    h = _clean_host(host)
    if not h:
        return False
    if h in _SHARED_MULTI_TENANT_SUFFIXES:
        return True
    return bool(_REGIONAL_BLOGSPOT_BARE_RE.match(h))


def _canonical_learned_domain(raw: str) -> str:
    h = _clean_host(raw)
    if not h:
        return ""
    if all(part.isdigit() for part in h.split(".")):
        return h
    parts = h.split(".")
    if len(parts) <= 2:
        return h
    if _is_shared_multi_tenant_host(h):
        return h
    last2 = ".".join(parts[-2:])
    if last2 in _MULTI_LABEL_PUBLIC_SUFFIXES:
        if len(parts) == 3:
            return h
        return ".".join(parts[-3:])
    return last2


def _domain_candidates(host: str) -> tuple[str, ...]:
    h = _clean_host(host)
    if not h:
        return ()
    if _is_shared_multi_tenant_host(h):
        return (h,)
    parts = h.split(".")
    out = [h]
    if len(parts) >= 3:
        last2 = ".".join(parts[-2:])
        if last2 in _MULTI_LABEL_PUBLIC_SUFFIXES:
            if len(parts) >= 4:
                out.append(".".join(parts[-3:]))
        else:
            out.append(last2)
    return tuple(dict.fromkeys(out))


def _default_state() -> dict[str, Any]:
    return {
        "version": 1,
        "revision": 1,
        "enabled": False,
        "startLockedOnBoot": False,
        "policies": SafetyPolicies().to_camel_dict(),
        "pin": {
            "enabled": False,
            "salt": "",
            "hash": "",
            "algorithm": "scrypt",
        },
        "overrides": {k: {} for k in OVERRIDE_ENTITY_TYPES},
        "learnedDomains": {},
        "learnedUrls": {},
        "osHiddenPaths": {},
    }


_GLOBAL_HOOKS_LOCK = threading.RLock()
_GLOBAL_CHANGE_HOOKS: list[Callable[[dict[str, Any]], None]] = []


def register_global_state_change_hook(cb: Callable[[dict[str, Any]], None]) -> None:
    with _GLOBAL_HOOKS_LOCK:
        if cb not in _GLOBAL_CHANGE_HOOKS:
            _GLOBAL_CHANGE_HOOKS.append(cb)


def _hash_pin(pin: str, salt_hex: str) -> str:
    digest = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=bytes.fromhex(salt_hex),
        n=2**14,
        r=8,
        p=1,
        dklen=32,
    )
    return digest.hex()


class ContentSafetyService:
    def __init__(self, state_path: Path | None = None) -> None:
        if state_path is None:
            env_override = (os.environ.get("IMAGEX_CONTENT_SAFETY_FILE") or "").strip()
            if env_override:
                state_path = Path(env_override)
            else:
                state_path = runtime_paths.get_app_base_dir() / "data" / "content_safety.json"
        self.state_path = Path(state_path)
        self._lock = threading.RLock()
        self._save_lock = threading.Lock()
        self._pin_verify_lock = threading.Lock()
        self._save_seq: int = 0
        self._flushed_seq: int = 0
        self._state: dict[str, Any] = _default_state()
        self._failed_pin_attempts = 0
        self._throttle_until = 0.0
        self._safe_asset_urls: frozenset[str] = frozenset()
        self._learned_domain_canon_map: dict[str, str] = {}
        self._learned_domains_cached_len: int = -1
        self._enabled_snapshot: bool = False
        self._revision_snapshot: int = 1
        self._policies_snapshot: SafetyPolicies = SafetyPolicies()
        self._has_sfw_overrides_snapshot: bool = False
        self._resolved_thumb_dirs: tuple[Path, ...] | None = None
        self._trash_album_cache: dict[str, tuple[int, dict[str, Any]]] = {}
        self._event_subscribers: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = set()
        self._change_hooks: list[Callable[[dict[str, Any]], None]] = []
        self._load()

    def _get_resolved_thumb_dirs(self) -> tuple[Path, ...]:
        cached = self._resolved_thumb_dirs
        if cached is not None:
            return cached
        resolved = self._resolve_video_thumb_dirs()
        self._resolved_thumb_dirs = resolved
        return resolved

    def _resolve_video_thumb_dirs(self) -> tuple[Path, ...]:
        """Resolve thumbnail directories lazily (never import video_service inside __init__/_SINGLETON_LOCK)."""
        thumb_dirs: list[Path] = [self.state_path.parent / "videos" / ".thumbnails"]
        try:
            default_state = (runtime_paths.get_app_base_dir() / "data" / "content_safety.json").resolve()
            if self.state_path.resolve() == default_state:
                from .video_service import VIDEOS_DIR
                prod_thumbs = Path(VIDEOS_DIR) / ".thumbnails"
                if prod_thumbs.resolve() != thumb_dirs[0].resolve():
                    thumb_dirs.append(prod_thumbs)
        except Exception as exc:
            logging.getLogger(__name__).debug("visual_thumb_fallback_skip err=%s", exc)
        return tuple(thumb_dirs)

    def _build_policies_locked(self) -> SafetyPolicies:
        p = self._state.get("policies") or {}
        try:
            threshold = max(0.50, min(0.99, float(p.get("visualClassifierThreshold", 0.80))))
        except (TypeError, ValueError):
            threshold = 0.80
        return SafetyPolicies(
            allow_remote_assets_for_safe_overrides=bool(p.get("allowRemoteAssetsForSafeOverrides", True)),
            mixed_container_delete_policy=str(p.get("mixedContainerDeletePolicy") or "preserve_hidden"),
            strict_unrated_connectors=bool(p.get("strictUnratedConnectors", False)),
            quick_lock_shortcut_enabled=bool(p.get("quickLockShortcutEnabled", True)),
            os_file_hiding_mode=str(p.get("osFileHidingMode") or "hidden_and_system"),
            hide_unattributed_local_media=bool(p.get("hideUnattributedLocalMedia", False)),
            visual_classifier_enabled=bool(p.get("visualClassifierEnabled", False)),
            visual_classifier_threshold=threshold,
            allow_music_hub_in_safe_mode=bool(p.get("allowMusicHubInSafeMode", True)),
        )

    def _refresh_snapshots_locked(self) -> None:
        self._enabled_snapshot = bool(self._state.get("enabled", False))
        self._revision_snapshot = int(self._state.get("revision") or 1)
        self._policies_snapshot = self._build_policies_locked()

    def _refresh_has_sfw_overrides_locked(self) -> None:
        overrides = self._state.get("overrides") or {}
        self._has_sfw_overrides_snapshot = any(
            val == "sfw"
            for bucket in overrides.values()
            if isinstance(bucket, dict)
            for val in bucket.values()
        )

    def _load(self) -> None:
        with self._lock:
            base = _default_state()
            if self.state_path.is_file():
                try:
                    raw = json.loads(self.state_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        base["version"] = int(raw.get("version") or 1)
                        base["revision"] = int(raw.get("revision") or 1)
                        base["enabled"] = bool(raw.get("enabled", False))
                        base["startLockedOnBoot"] = bool(raw.get("startLockedOnBoot", False))
                        if isinstance(raw.get("policies"), dict):
                            p = base["policies"]
                            rp = raw["policies"]
                            if "allowRemoteAssetsForSafeOverrides" in rp:
                                p["allowRemoteAssetsForSafeOverrides"] = bool(rp["allowRemoteAssetsForSafeOverrides"])
                            if rp.get("mixedContainerDeletePolicy") in VALID_DELETE_POLICIES:
                                p["mixedContainerDeletePolicy"] = rp["mixedContainerDeletePolicy"]
                            if "strictUnratedConnectors" in rp:
                                p["strictUnratedConnectors"] = bool(rp["strictUnratedConnectors"])
                            if "quickLockShortcutEnabled" in rp:
                                p["quickLockShortcutEnabled"] = bool(rp["quickLockShortcutEnabled"])
                            if rp.get("osFileHidingMode") in VALID_OS_HIDING_MODES:
                                p["osFileHidingMode"] = rp["osFileHidingMode"]
                            if "hideUnattributedLocalMedia" in rp:
                                p["hideUnattributedLocalMedia"] = bool(rp["hideUnattributedLocalMedia"])
                            if "visualClassifierEnabled" in rp:
                                p["visualClassifierEnabled"] = bool(rp["visualClassifierEnabled"])
                            if "visualClassifierThreshold" in rp:
                                try:
                                    p["visualClassifierThreshold"] = max(0.50, min(0.99, float(rp["visualClassifierThreshold"])))
                                except (TypeError, ValueError):
                                    pass
                            if "allowMusicHubInSafeMode" in rp:
                                p["allowMusicHubInSafeMode"] = bool(rp["allowMusicHubInSafeMode"])
                        if isinstance(raw.get("pin"), dict):
                            rpin = raw["pin"]
                            base["pin"] = {
                                "enabled": bool(rpin.get("enabled", False) and rpin.get("salt") and rpin.get("hash")),
                                "salt": str(rpin.get("salt") or ""),
                                "hash": str(rpin.get("hash") or ""),
                                "algorithm": "scrypt",
                            }
                        if isinstance(raw.get("overrides"), dict):
                            for k in OVERRIDE_ENTITY_TYPES:
                                raw_map = raw["overrides"].get(k)
                                if isinstance(raw_map, dict):
                                    base["overrides"][k] = {
                                        str(ek): str(ev)
                                        for ek, ev in raw_map.items()
                                        if ev in ("nsfw", "sfw")
                                    }
                        if isinstance(raw.get("learnedDomains"), dict):
                            base["learnedDomains"] = dict(raw["learnedDomains"])
                        if isinstance(raw.get("learnedUrls"), dict):
                            base["learnedUrls"] = dict(raw["learnedUrls"])
                        if isinstance(raw.get("osHiddenPaths"), dict):
                            base["osHiddenPaths"] = {
                                str(pk): int(pv) for pk, pv in raw["osHiddenPaths"].items() if isinstance(pv, int)
                            }
                except Exception:
                    pass
            if base["startLockedOnBoot"]:
                base["enabled"] = True
            self._state = base
            self._refresh_snapshots_locked()
            self._refresh_has_sfw_overrides_locked()
            self._rebuild_learned_domain_index_locked()

    def _rebuild_learned_domain_index_locked(self) -> None:
        ld = self._state.get("learnedDomains") or {}
        index: dict[str, str] = {}
        for ld_key, entry in ld.items():
            if not isinstance(entry, dict) or entry.get("verdict") != "nsfw":
                continue
            if _is_bare_shared_multi_tenant_suffix(ld_key):
                continue
            ld_canon = _canonical_learned_domain(ld_key)
            if not ld_canon or _is_bare_shared_multi_tenant_suffix(ld_canon):
                continue
            index.setdefault(ld_canon, str(entry.get("reason") or "learned_domain"))
        self._learned_domain_canon_map = index
        self._learned_domains_cached_len = len(ld)

    def _persist_latest(self) -> None:
        with self._save_lock:
            with self._lock:
                seq = self._save_seq
                if seq <= self._flushed_seq:
                    return
                payload = json.dumps(self._state, ensure_ascii=False, indent=2)
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                from .os_file_hider import clear_os_hidden_before_write
                clear_os_hidden_before_write(self.state_path)
            except Exception:
                pass
            tmp = self.state_path.with_name(
                f"{self.state_path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
            )
            try:
                tmp.write_text(payload, encoding="utf-8")
                os.replace(tmp, self.state_path)
            except Exception:
                try:
                    if tmp.exists():
                        tmp.unlink()
                except OSError:
                    pass
                raise
            with self._lock:
                if seq > self._flushed_seq:
                    self._flushed_seq = seq

    def _save(self) -> None:
        with self._lock:
            self._save_seq += 1
        self._persist_latest()

    def _bump_revision_locked(self, *, event_type: str = "state_changed") -> dict[str, Any]:
        self._state["revision"] = int(self._state.get("revision") or 1) + 1
        self._save_seq += 1
        self._refresh_snapshots_locked()
        return {
            "type": event_type,
            "enabled": self._enabled_snapshot,
            "revision": self._revision_snapshot,
            "allowMusicHubInSafeMode": self._policies_snapshot.allow_music_hub_in_safe_mode,
            "musicHubBlocked": bool(self._enabled_snapshot and not self._policies_snapshot.allow_music_hub_in_safe_mode),
        }

    def _bump_revision_and_save(self, *, event_type: str = "state_changed", emit: bool = True) -> dict[str, Any]:
        with self._lock:
            evt = self._bump_revision_locked(event_type=event_type)
        self._persist_latest()
        if emit:
            self._emit_change(evt)
        return evt

    def _emit_change(self, evt: dict[str, Any]) -> None:
        with _GLOBAL_HOOKS_LOCK:
            global_hooks = list(_GLOBAL_CHANGE_HOOKS)
        hooks = [*global_hooks, *list(self._change_hooks)]
        for hook in hooks:
            try:
                hook(dict(evt))
            except Exception:
                pass
        sse_evt = {k: v for k, v in evt.items() if not k.startswith("_")}
        with self._lock:
            subs = list(self._event_subscribers)
        for loop, queue in subs:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(queue.put_nowait, dict(sse_evt))
            except Exception:
                pass

    def has_any_sfw_overrides(self) -> bool:
        return self._has_sfw_overrides_snapshot

    def clear_safe_asset_allowlist(self) -> None:
        self._safe_asset_urls = frozenset()

    def register_state_change_hook(self, cb: Callable[[dict[str, Any]], None]) -> None:
        with self._lock:
            if cb not in self._change_hooks:
                self._change_hooks.append(cb)

    def subscribe_events(self) -> asyncio.Queue[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=32)
        with self._lock:
            self._event_subscribers.add((loop, q))
        return q

    def unsubscribe_events(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        with self._lock:
            self._event_subscribers = {(lp, sq) for (lp, sq) in self._event_subscribers if sq is not q}

    def is_enabled(self) -> bool:
        return self._enabled_snapshot

    def is_music_hub_blocked(self) -> bool:
        policies = self._policies_snapshot
        return bool(self._enabled_snapshot and not policies.allow_music_hub_in_safe_mode)

    def get_revision(self) -> int:
        return self._revision_snapshot

    def get_policies(self) -> SafetyPolicies:
        return self._policies_snapshot

    def _is_pin_enabled(self) -> bool:
        pin_cfg = self._state.get("pin") or {}
        return bool(pin_cfg.get("enabled") and pin_cfg.get("salt") and pin_cfg.get("hash"))

    def _verify_pin_held_locked_order(self, pin: str | None, *, only_when_enabled: bool = False) -> None:
        """Verify PIN with scrypt outside self._lock. Caller MUST hold self._pin_verify_lock."""
        with self._lock:
            if only_when_enabled and not self._state.get("enabled"):
                return
            if not self._is_pin_enabled():
                return
            now = time.monotonic()
            if now < self._throttle_until:
                raise PinThrottledError(max(1, int(self._throttle_until - now + 0.999)))
            if not pin:
                raise PinRequiredError("PIN required.")
            pin_cfg = self._state["pin"]
            salt = str(pin_cfg["salt"])
            expected_hash = str(pin_cfg["hash"])
        candidate_hash = _hash_pin(str(pin), salt)
        with self._lock:
            cur_cfg = self._state.get("pin") or {}
            if not (
                cur_cfg.get("enabled")
                and str(cur_cfg.get("salt") or "") == salt
                and str(cur_cfg.get("hash") or "") == expected_hash
            ):
                if self._is_pin_enabled():
                    raise InvalidPinError("Incorrect PIN.")
                return
            now2 = time.monotonic()
            if now2 < self._throttle_until:
                raise PinThrottledError(max(1, int(self._throttle_until - now2 + 0.999)))
            if not hmac.compare_digest(candidate_hash, expected_hash):
                self._failed_pin_attempts += 1
                if self._failed_pin_attempts >= 5:
                    exponent = min(4, self._failed_pin_attempts - 5)
                    cooldown = 15 * (2**exponent)
                    self._throttle_until = time.monotonic() + cooldown
                raise InvalidPinError("Incorrect PIN.")
            self._failed_pin_attempts = 0
            self._throttle_until = 0.0

    def _verify_pin_or_raise(self, pin: str | None) -> None:
        with self._pin_verify_lock:
            self._verify_pin_held_locked_order(pin)

    def get_status_payload(self) -> dict[str, Any]:
        from .os_file_hider import is_os_hiding_supported

        with self._lock:
            overrides = self._state.get("overrides") or {}
            counts = {k: len(overrides.get(k) or {}) for k in OVERRIDE_ENTITY_TYPES}
            return {
                "enabled": bool(self._state.get("enabled", False)),
                "revision": int(self._state.get("revision") or 1),
                "startLockedOnBoot": bool(self._state.get("startLockedOnBoot", False)),
                "pinEnabled": self._is_pin_enabled(),
                "policies": self.get_policies().to_camel_dict(),
                "overrideCounts": counts,
                "osFileHidingSupported": is_os_hiding_supported(),
            }

    def get_overrides_payload(self) -> dict[str, Any]:
        with self._lock:
            if self._state.get("enabled"):
                raise SafeModeLockedError()
            return {
                "revision": int(self._state.get("revision") or 1),
                "overrides": {
                    k: dict((self._state.get("overrides") or {}).get(k) or {})
                    for k in OVERRIDE_ENTITY_TYPES
                },
                "learnedDomains": {
                    k: dict(v) for k, v in (self._state.get("learnedDomains") or {}).items()
                },
            }

    def toggle(self, enabled: bool, *, pin: str | None = None) -> dict[str, Any]:
        target = bool(enabled)
        with self._pin_verify_lock:
            if not target:
                self._verify_pin_held_locked_order(pin, only_when_enabled=True)
            with self._lock:
                if self._state.get("enabled") != target:
                    self._state["enabled"] = target
                    evt = self._bump_revision_locked(event_type="toggled")
                else:
                    evt = None
                status = self.get_status_payload()
        if evt is not None:
            self._persist_latest()
            self._emit_change(evt)
        return status

    def update_config(
        self,
        *,
        start_locked_on_boot: bool | None = None,
        policies: dict[str, Any] | None = None,
        pin: str | None = None,
        new_pin: str | None = None,
        remove_pin: bool = False,
    ) -> dict[str, Any]:
        with self._pin_verify_lock:
            self._verify_pin_held_locked_order(pin)

            new_pin_entry: dict[str, Any] | None = None
            if not remove_pin and new_pin is not None:
                clean_pin = str(new_pin).strip()
                if not (4 <= len(clean_pin) <= 32):
                    raise ValueError("PIN must be between 4 and 32 characters.")
                salt = secrets.token_hex(16)
                # Hash new_pin outside self._lock
                new_pin_entry = {
                    "enabled": True,
                    "salt": salt,
                    "hash": _hash_pin(clean_pin, salt),
                    "algorithm": "scrypt",
                }

            with self._lock:
                changed = False
                if start_locked_on_boot is not None:
                    val = bool(start_locked_on_boot)
                    if self._state.get("startLockedOnBoot") != val:
                        self._state["startLockedOnBoot"] = val
                        changed = True

                if isinstance(policies, dict):
                    cur = self._state["policies"]
                    if "allowRemoteAssetsForSafeOverrides" in policies:
                        v = bool(policies["allowRemoteAssetsForSafeOverrides"])
                        if cur.get("allowRemoteAssetsForSafeOverrides") != v:
                            cur["allowRemoteAssetsForSafeOverrides"] = v
                            changed = True
                    if policies.get("mixedContainerDeletePolicy") in VALID_DELETE_POLICIES:
                        v = policies["mixedContainerDeletePolicy"]
                        if cur.get("mixedContainerDeletePolicy") != v:
                            cur["mixedContainerDeletePolicy"] = v
                            changed = True
                    if "strictUnratedConnectors" in policies:
                        v = bool(policies["strictUnratedConnectors"])
                        if cur.get("strictUnratedConnectors") != v:
                            cur["strictUnratedConnectors"] = v
                            changed = True
                    if "quickLockShortcutEnabled" in policies:
                        v = bool(policies["quickLockShortcutEnabled"])
                        if cur.get("quickLockShortcutEnabled") != v:
                            cur["quickLockShortcutEnabled"] = v
                            changed = True
                    if policies.get("osFileHidingMode") in VALID_OS_HIDING_MODES:
                        v = policies["osFileHidingMode"]
                        if cur.get("osFileHidingMode") != v:
                            cur["osFileHidingMode"] = v
                            changed = True
                    if "hideUnattributedLocalMedia" in policies:
                        v = bool(policies["hideUnattributedLocalMedia"])
                        if cur.get("hideUnattributedLocalMedia") != v:
                            cur["hideUnattributedLocalMedia"] = v
                            changed = True
                    if "visualClassifierEnabled" in policies:
                        v = bool(policies["visualClassifierEnabled"])
                        if cur.get("visualClassifierEnabled") != v:
                            cur["visualClassifierEnabled"] = v
                            changed = True
                    if "visualClassifierThreshold" in policies:
                        try:
                            v = round(max(0.50, min(0.99, float(policies["visualClassifierThreshold"]))), 2)
                            if cur.get("visualClassifierThreshold") != v:
                                cur["visualClassifierThreshold"] = v
                                changed = True
                        except (TypeError, ValueError):
                            raise ValueError("Invalid visualClassifierThreshold.")
                    if "allowMusicHubInSafeMode" in policies:
                        v = bool(policies["allowMusicHubInSafeMode"])
                        if cur.get("allowMusicHubInSafeMode", True) != v:
                            cur["allowMusicHubInSafeMode"] = v
                            changed = True

                if remove_pin:
                    self._state["pin"] = {"enabled": False, "salt": "", "hash": "", "algorithm": "scrypt"}
                    changed = True
                elif new_pin_entry is not None:
                    self._state["pin"] = new_pin_entry
                    changed = True

                if changed:
                    evt = self._bump_revision_locked(event_type="config_updated")
                else:
                    evt = None
                status = self.get_status_payload()
        if evt is not None:
            self._persist_latest()
            self._emit_change(evt)
        return status

    def set_override(self, entity_type: str, entity_id: str, state: str) -> dict[str, Any]:
        if entity_type not in OVERRIDE_ENTITY_TYPES:
            raise ValueError(f"Unsupported entityType: {entity_type}")
        if state not in VALID_OVERRIDE_STATES:
            raise ValueError(f"Unsupported override state: {state}")
        key = _normalize_entity_key(entity_type, entity_id)
        if not key:
            raise ValueError("entityId cannot be empty")
        with self._lock:
            if self._state.get("enabled") and state != "nsfw":
                raise SafeModeLockedError()
            bucket = self._state["overrides"].setdefault(entity_type, {})
            if state == "auto":
                bucket.pop(key, None)
            else:
                bucket[key] = state
            self._refresh_has_sfw_overrides_locked()
            evt = self._bump_revision_locked(event_type="override_updated")
            evt["_entityType"] = entity_type
            evt["_entityIds"] = [key]
            evt["_state"] = state
            resp = {"ok": True, "entityType": entity_type, "entityId": key, "state": state, "revision": self._revision_snapshot}
        self._persist_latest()
        self._emit_change(evt)
        return resp

    def set_overrides_batch(self, entity_type: str, entity_ids: list[str], state: str) -> dict[str, Any]:
        if entity_type not in OVERRIDE_ENTITY_TYPES:
            raise ValueError(f"Unsupported entityType: {entity_type}")
        if state not in VALID_OVERRIDE_STATES:
            raise ValueError(f"Unsupported override state: {state}")
        seen: set[str] = set()
        keys: list[str] = []
        for raw_id in entity_ids or []:
            key = _normalize_entity_key(entity_type, raw_id)
            if key and key not in seen:
                seen.add(key)
                keys.append(key)
        if not keys:
            raise ValueError("entityIds cannot be empty")
        with self._lock:
            if self._state.get("enabled") and state != "nsfw":
                raise SafeModeLockedError()
            bucket = self._state["overrides"].setdefault(entity_type, {})
            for key in keys:
                if state == "auto":
                    bucket.pop(key, None)
                else:
                    bucket[key] = state
            self._refresh_has_sfw_overrides_locked()
            evt = self._bump_revision_locked(event_type="override_updated")
            evt["_entityType"] = entity_type
            evt["_entityIds"] = list(keys)
            evt["_state"] = state
            resp = {
                "ok": True,
                "entityType": entity_type,
                "entityIds": keys,
                "count": len(keys),
                "state": state,
                "revision": self._revision_snapshot,
            }
        self._persist_latest()
        self._emit_change(evt)
        return resp

    def migrate_folder_override(self, entity_type: str, old_name: str, new_name: str) -> None:
        if entity_type not in ("albumFolders", "videoFolders"):
            return
        old_key = _normalize_folder_key(old_name)
        new_key = _normalize_folder_key(new_name)
        if not old_key or not new_key or old_key == new_key:
            return
        with self._lock:
            bucket = self._state["overrides"].setdefault(entity_type, {})
            if old_key in bucket and new_key not in bucket:
                bucket[new_key] = bucket.pop(old_key)
                self._refresh_has_sfw_overrides_locked()
                evt = self._bump_revision_locked(event_type="override_migrated")
            else:
                evt = None
        if evt is not None:
            self._persist_latest()
            self._emit_change(evt)

    def delete_learned_domain(self, domain: str) -> bool:
        key = _clean_host(domain)
        if not key:
            return False
        canon = _canonical_learned_domain(key)
        match_canon = canon if (canon and not _is_bare_shared_multi_tenant_suffix(canon)) else ""
        with self._lock:
            if self._state.get("enabled"):
                raise SafeModeLockedError()
            existed = False
            learned_domains = self._state.get("learnedDomains") or {}
            for dkey in [
                d for d in list(learned_domains.keys())
                if d == key or d.endswith("." + key) or (match_canon and _canonical_learned_domain(d) == match_canon)
            ]:
                learned_domains.pop(dkey, None)
                existed = True
            learned_urls = self._state.get("learnedUrls") or {}
            for ukey in [
                u for u in list(learned_urls.keys())
                if (
                    (uh := _clean_host(u)) == key
                    or uh.endswith("." + key)
                    or (match_canon and _canonical_learned_domain(uh) == match_canon)
                )
            ]:
                learned_urls.pop(ukey, None)
                existed = True
            if existed:
                self._rebuild_learned_domain_index_locked()
                evt = self._bump_revision_locked(event_type="learned_domain_deleted")
            else:
                evt = None
        if evt is not None:
            self._persist_latest()
            self._emit_change(evt)
        return existed

    def _is_mixed_host_or_source(self, host: str, source_id: str = "") -> bool:
        h = _clean_host(host)
        if h:
            # Well-known multi-purpose social/search/media platforms must never be learned NSFW site-wide.
            mixed_defaults = (
                "instagram.com",
                "yandex.com",
                "yandex.ru",
                "google.com",
                "bing.com",
                "duckduckgo.com",
                "youtube.com",
                "youtu.be",
                "tiktok.com",
                "reddit.com",
                "facebook.com",
                "threads.net",
                "bsky.app",
                "twitter.com",
                "x.com",
                "pinterest.com",
                "imgur.com",
                "flickr.com",
                "tumblr.com",
                "wikipedia.org",
                "wikimedia.org",
                "github.com",
            )
            if any(h == d or h.endswith("." + d) for d in mixed_defaults):
                return True
            # Built-in integrations may carry different classifications per item.
            from .integrated_sources_service import get_builtin_source_for_url

            if get_builtin_source_for_url(f"https://{h}/") is not None:
                return True
            rating = connector_registry.get_content_rating_for_host(h)
            if rating in ("mixed", "sfw"):
                return True
        if source_id:
            rating = connector_registry.get_content_rating_for_source(source_id)
            if rating in ("mixed", "sfw"):
                return True
        return False

    def record_learned_domain(self, domain: str, *, verdict: str = "nsfw", reason: str = "html_signal") -> None:
        raw_host = _clean_host(domain)
        canon = _canonical_learned_domain(raw_host)
        if (
            not canon
            or _is_bare_shared_multi_tenant_suffix(canon)
            or self._is_mixed_host_or_source(raw_host)
            or self._is_mixed_host_or_source(canon)
        ):
            return
        with self._lock:
            existing = self._state.setdefault("learnedDomains", {}).get(canon)
            if isinstance(existing, dict) and existing.get("verdict") == verdict:
                return
            self._state["learnedDomains"][canon] = {
                "verdict": verdict,
                "reason": reason,
                "updatedAt": _now_iso(),
            }
            self._rebuild_learned_domain_index_locked()
            self._save_seq += 1
        self._persist_latest()

    def record_learned_url(self, url: str, *, verdict: str = "nsfw", reason: str = "html_signal") -> None:
        norm = _normalize_url(url)
        if not norm:
            return
        with self._lock:
            learned = self._state.setdefault("learnedUrls", {})
            if norm in learned and learned[norm].get("verdict") == verdict:
                return
            # Cap learnedUrls cleanly so state stays compact
            if len(learned) > 2000:
                oldest = next(iter(learned))
                learned.pop(oldest, None)
            learned[norm] = {"verdict": verdict, "reason": reason, "updatedAt": _now_iso()}
            self._save_seq += 1
        self._persist_latest()

    def notify_library_changed(self, source: str = "library") -> None:
        enabled = self._enabled_snapshot
        policies = self._policies_snapshot
        evt = {
            "type": "library_changed",
            "source": source,
            "enabled": enabled,
            "revision": self._revision_snapshot,
            "allowMusicHubInSafeMode": policies.allow_music_hub_in_safe_mode,
            "musicHubBlocked": bool(enabled and not policies.allow_music_hub_in_safe_mode),
        }
        self._emit_change(evt)

    def get_os_hidden_paths(self) -> dict[str, int]:
        with self._lock:
            return dict(self._state.get("osHiddenPaths") or {})

    def set_os_hidden_paths(self, paths: dict[str, int]) -> None:
        dirty = False
        with self._lock:
            clean = {str(k): int(v) for k, v in (paths or {}).items() if int(v) > 0}
            if clean != (self._state.get("osHiddenPaths") or {}):
                self._state["osHiddenPaths"] = clean
                self._save_seq += 1
                dirty = True
        if dirty:
            self._persist_latest()

    def _get_override(self, entity_type: str, entity_id: str) -> str | None:
        key = _normalize_entity_key(entity_type, entity_id)
        if not key:
            return None
        with self._lock:
            return (self._state.get("overrides") or {}).get(entity_type, {}).get(key)

    def _check_domain_and_source_tiers(
        self,
        *,
        url: str = "",
        source_id: str = "",
        domains: tuple[str, ...] = (),
        creator_id_or_url: str = "",
        _bundle: connector_registry.ConnectorBundle | None = None,
    ) -> SafetyVerdict | None:
        with connector_registry.use_connector_bundle(_bundle):
            return self._check_domain_and_source_tiers_inner(
                url=url,
                source_id=source_id,
                domains=domains,
                creator_id_or_url=creator_id_or_url,
            )

    def _check_domain_and_source_tiers_inner(
        self,
        *,
        url: str = "",
        source_id: str = "",
        domains: tuple[str, ...] = (),
        creator_id_or_url: str = "",
    ) -> SafetyVerdict | None:
        host = _clean_host(url)
        sid = (source_id or "").strip().lower()
        if not sid and url:
            conn = connector_registry.find_connector_for_url(url)
            if conn is not None:
                sid = conn.id
            else:
                nat = connector_registry.native_adapter_for_url(url)
                if nat is not None:
                    sid = nat.id

        # Check explicit creator override
        if creator_id_or_url:
            ov = self._get_override("creators", creator_id_or_url)
            if ov is not None:
                return SafetyVerdict(ov == "nsfw", "parent_override", "creator_override", ov)

        # Check explicit source override
        if sid:
            ov = self._get_override("sources", sid)
            if ov is not None:
                return SafetyVerdict(ov == "nsfw", "parent_override", "source_override", ov)

        # Check explicit domain overrides (host + base domain + extra domains)
        all_hosts: list[str] = []
        if host:
            all_hosts.extend(_domain_candidates(host))
        for d in domains:
            all_hosts.extend(_domain_candidates(d))
        for cand in all_hosts:
            ov = self._get_override("domains", cand)
            if ov is not None:
                return SafetyVerdict(ov == "nsfw", "parent_override", "domain_override", ov)

        # Tier 3: connector content rating
        if sid:
            rating = connector_registry.get_content_rating_for_source(sid)
            if rating == "nsfw":
                return SafetyVerdict(True, "connector_rating", "connector_nsfw", "auto")
            if rating == "sfw":
                return None  # Still allow item-level heuristics if needed unless overridden
            if rating == "auto" and self.get_policies().strict_unrated_connectors:
                # Only trigger strictUnratedConnectors for configured connectors (not unconfigured safe hosts)
                if connector_registry.get_connector_descriptor(sid) is not None or connector_registry.get_native_adapter(sid) is not None:
                    return SafetyVerdict(True, "connector_rating", "strict_unrated_connector", "auto")

        for cand in all_hosts:
            rating = connector_registry.get_content_rating_for_host(cand)
            if rating == "nsfw":
                return SafetyVerdict(True, "connector_rating", "connector_nsfw", "auto")
            if rating == "auto" and self.get_policies().strict_unrated_connectors:
                if connector_registry.has_connector_for_host(cand):
                    return SafetyVerdict(True, "connector_rating", "strict_unrated_connector", "auto")

        # Learned domains cache (atomic immutable snapshot + O(1) lookups without dict copy)
        norm_url = _normalize_url(url)
        with self._lock:
            learned_domains = self._state.get("learnedDomains") or {}
            if len(learned_domains) != self._learned_domains_cached_len:
                self._rebuild_learned_domain_index_locked()
            for cand in all_hosts:
                if _is_bare_shared_multi_tenant_suffix(cand):
                    continue
                entry = learned_domains.get(cand)
                if isinstance(entry, dict) and entry.get("verdict") == "nsfw":
                    return SafetyVerdict(True, "learned_domain", str(entry.get("reason") or "learned_domain"), "auto")
            canon_map = self._learned_domain_canon_map
            url_entry = (self._state.get("learnedUrls") or {}).get(norm_url) if norm_url else None

        if canon_map:
            for cand in all_hosts:
                if not cand or _is_bare_shared_multi_tenant_suffix(cand) or self._is_mixed_host_or_source(cand):
                    continue
                ld_canon = _canonical_learned_domain(cand)
                if not ld_canon or _is_bare_shared_multi_tenant_suffix(ld_canon):
                    continue
                reason = canon_map.get(ld_canon)
                if reason:
                    return SafetyVerdict(True, "learned_domain", reason, "auto")

        if isinstance(url_entry, dict) and url_entry.get("verdict") == "nsfw":
            return SafetyVerdict(True, "html_signal", str(url_entry.get("reason") or "learned_url"), "auto")

        return None

    def is_url_rescued_by_safe_override(self, url: str) -> bool:
        if not self._policies_snapshot.allow_remote_assets_for_safe_overrides:
            return False
        norm = _normalize_url(url)
        if not norm:
            return False
        return norm in self._safe_asset_urls

    def rebuild_safe_asset_allowlist(
        self,
        albums: list[dict[str, Any]],
        videos: list[dict[str, Any]],
        playlists: list[dict[str, Any]],
        favorites: list[dict[str, Any]],
    ) -> None:
        urls: set[str] = set()

        def _add(raw: Any) -> None:
            if isinstance(raw, str) and raw.strip():
                norm = _normalize_url(raw)
                if norm:
                    urls.add(norm)

        with connector_registry.use_connector_bundle():
            for alb in albums or []:
                if not isinstance(alb, dict):
                    continue
                verdict = self.classify_album(alb)
                if not verdict.is_nsfw and verdict.source in ("user_override", "parent_override"):
                    _add(alb.get("cover_image_url") or alb.get("coverImageUrl"))
                    _add(alb.get("source_page") or alb.get("sourcePage"))
                    for img in alb.get("images") or []:
                        if isinstance(img, dict):
                            _add(img.get("url"))
                            _add(img.get("thumbnail_url") or img.get("thumbnailUrl"))
                            _add(img.get("original_url") or img.get("originalUrl"))
                        elif isinstance(img, str):
                            _add(img)

            for vid in videos or []:
                if not isinstance(vid, dict):
                    continue
                verdict = self.classify_video(vid)
                if not verdict.is_nsfw and verdict.source in ("user_override", "parent_override"):
                    _add(vid.get("source_url"))
                    _add(vid.get("custom_stream_url"))
                    _add(vid.get("source_thumbnail_url"))
                    _add(vid.get("thumbnailUrl"))

            for pl in playlists or []:
                if not isinstance(pl, dict):
                    continue
                pid = str(pl.get("id") or "")
                pl_ov = self._get_override("playlists", pid)
                if pl_ov == "sfw":
                    _add(pl.get("coverUrl"))
                for item in pl.get("items") or []:
                    if not isinstance(item, dict):
                        continue
                    item_verdict = self.classify_library_item(item)
                    if not item_verdict.is_nsfw and (
                        pl_ov == "sfw" or item_verdict.source in ("user_override", "parent_override")
                    ):
                        _add(item.get("sourceUrl"))
                        _add(item.get("thumbnailUrl"))
                        _add(item.get("videoUrl"))
                        _add(item.get("masterHlsUrl"))
                        _add(item.get("creatorAvatar"))
                        for ph in item.get("photos") or []:
                            if isinstance(ph, dict):
                                _add(ph.get("url") or ph.get("thumbnailUrl"))
                            elif isinstance(ph, str):
                                _add(ph)

            for prof in favorites or []:
                if not isinstance(prof, dict):
                    continue
                verdict = self.classify_creator(prof)
                if not verdict.is_nsfw and verdict.source == "user_override":
                    _add(prof.get("url"))
                    _add(prof.get("avatar_url") or prof.get("avatarUrl"))
                    _add(prof.get("cover_url") or prof.get("coverUrl"))
                    _add(prof.get("banner_url") or prof.get("bannerUrl"))

        self._safe_asset_urls = frozenset(urls)

    def classify_source(self, source_id: str, *, domains: tuple[str, ...] = ()) -> SafetyVerdict:
        sid = (source_id or "").strip().lower()
        ov = self._get_override("sources", sid)
        if ov is not None:
            return SafetyVerdict(ov == "nsfw", "user_override", "source_override", ov)
        conn = connector_registry.get_connector_descriptor(sid)
        extra_domains = domains or (tuple(getattr(conn, "domains", ()) or ()))
        tier = self._check_domain_and_source_tiers(source_id=sid, domains=extra_domains)
        if tier is not None:
            return tier
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_url(
        self,
        url: str,
        *,
        source_id: str = "",
        title: str = "",
        tags: list[str] | None = None,
        allow_safe_asset_rescue: bool = False,
    ) -> SafetyVerdict:
        if allow_safe_asset_rescue and self.is_url_rescued_by_safe_override(url):
            return SafetyVerdict(False, "user_override", "safe_asset_allowlist", "sfw")

        tier = self._check_domain_and_source_tiers(url=url, source_id=source_id)
        if tier is not None:
            return tier

        if title or tags or url:
            hit, reason = score_metadata_heuristics(url=url, title=title, tags=tags)
            if hit:
                return SafetyVerdict(True, "heuristic", reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def inspect_and_record_html(
        self,
        url: str,
        html: str,
        *,
        headers: dict[str, str] | None = None,
        source_id: str = "",
    ) -> HtmlSafetySignal:
        sig = inspect_html_safety(html, headers=headers, url=url)
        if sig.is_nsfw:
            host = _clean_host(url)
            if sig.site_wide and host and not self._is_mixed_host_or_source(host, source_id):
                self.record_learned_domain(host, verdict="nsfw", reason=sig.reason)
            else:
                self.record_learned_url(url, verdict="nsfw", reason=sig.reason)
        return sig

    def classify_creator(self, profile: dict[str, Any]) -> SafetyVerdict:
        if not isinstance(profile, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        url = str(profile.get("url") or profile.get("profileUrl") or "").strip()
        handle = str(profile.get("handle") or "").strip()
        source_id = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
        for cand_id in (url, f"{source_id}:{handle}" if source_id and handle else "", handle):
            if cand_id:
                ov = self._get_override("creators", cand_id)
                if ov is not None:
                    return SafetyVerdict(ov == "nsfw", "user_override", "creator_override", ov)
        flagged, flag_reason = inspect_platform_item_flags(profile)
        if flagged:
            return SafetyVerdict(True, "platform_flag", flag_reason, "auto")
        tier = self._check_domain_and_source_tiers(url=url, source_id=source_id)
        if tier is not None:
            return tier
        name = str(profile.get("name") or "")
        hit, h_reason = score_metadata_heuristics(url=url, title=name)
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_directory(self, directory: dict[str, Any]) -> SafetyVerdict:
        if not isinstance(directory, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        did = str(directory.get("id") or "").strip()
        url = str(directory.get("url") or "").strip()
        for cand in (did, url):
            if cand:
                ov = self._get_override("directories", cand)
                if ov is not None:
                    return SafetyVerdict(ov == "nsfw", "user_override", "directory_override", ov)
        tier = self._check_domain_and_source_tiers(url=url)
        if tier is not None:
            return tier
        hit, h_reason = score_metadata_heuristics(url=url, title=str(directory.get("name") or ""))
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def build_nsfw_creator_folder_set(
        self,
        favorite_profiles: list[dict[str, Any]] | None,
    ) -> frozenset[str]:
        """Return normalized folder keys corresponding to saved creators classified as NSFW."""
        keys: set[str] = set()
        if not favorite_profiles:
            return frozenset()
        with connector_registry.use_connector_bundle():
            for prof in favorite_profiles:
                if not isinstance(prof, dict):
                    continue
                if not self.classify_creator(prof).is_nsfw:
                    continue
                for field in ("name", "handle"):
                    raw_val = str(prof.get(field) or "").strip()
                    if not raw_val:
                        continue
                    keys.add(_normalize_folder_key(raw_val))
                    stripped = raw_val.lstrip("@").strip()
                    if stripped:
                        keys.add(_normalize_folder_key(stripped))
        return frozenset(keys)

    def _check_dedicated_folder_inheritance(
        self,
        folder: str,
        *,
        has_external_url: bool = False,
        nsfw_creator_folders: frozenset[str] | None = None,
        nsfw_dedicated_folders: frozenset[str] | None = None,
    ) -> SafetyVerdict | None:
        if not folder or is_generic_folder(folder):
            return None
        norm_folder = _normalize_folder_key(folder)
        if nsfw_creator_folders and norm_folder in nsfw_creator_folders:
            return SafetyVerdict(True, "parent_override", "folder_matches_nsfw_creator", "auto")
        if not has_external_url and nsfw_dedicated_folders and norm_folder in nsfw_dedicated_folders:
            return SafetyVerdict(True, "parent_override", "folder_contains_nsfw", "auto")
        return None

    def _check_tier6_unattributed_or_visual(
        self,
        *,
        has_external_url: bool,
        thumb_candidates: tuple[Path, ...] = (),
    ) -> SafetyVerdict | None:
        policies = self.get_policies()
        if policies.visual_classifier_enabled and thumb_candidates:
            try:
                from .content_safety_visual import get_visual_classifier

                visual = get_visual_classifier(self.state_path.parent)
                for tp in thumb_candidates:
                    hit = visual.get_cached_verdict(tp, threshold=policies.visual_classifier_threshold)
                    if hit is True:
                        return SafetyVerdict(True, "visual_classifier", "visual_thumbnail_nsfw", "auto")
            except Exception:
                pass
        if policies.hide_unattributed_local_media and not has_external_url:
            return SafetyVerdict(True, "policy", "unattributed_local_media", "auto")
        return None

    def find_nsfw_dedicated_folders(
        self,
        items: list[dict[str, Any]],
        *,
        kind: str,
        creator_folder_map: dict[str, str] | None = None,
        nsfw_creator_folders: frozenset[str] | None = None,
    ) -> frozenset[str]:
        """Return normalized keys of dedicated folders containing >= 1 NSFW item (excluding explicit 'sfw' overrides)."""
        folder_override_type = "videoFolders" if kind == "video" else "albumFolders"
        flagged: set[str] = set()
        with connector_registry.use_connector_bundle():
            for item in items or []:
                if not isinstance(item, dict):
                    continue
                folder = str(item.get("folder") or "").strip()
                if not folder or is_generic_folder(folder):
                    continue
                norm_folder = _normalize_folder_key(folder)
                if norm_folder in flagged:
                    continue
                if self._get_override(folder_override_type, folder) == "sfw":
                    continue
                if kind == "video":
                    v = self.classify_video(
                        item,
                        creator_folder_map=creator_folder_map,
                        nsfw_creator_folders=nsfw_creator_folders,
                    )
                else:
                    v = self.classify_album(
                        item,
                        nsfw_creator_folders=nsfw_creator_folders,
                    )
                if v.is_nsfw:
                    flagged.add(norm_folder)
        return frozenset(flagged)

    def learn_domains_from_explicit_items(self, items: list[dict[str, Any]]) -> list[str]:
        """Auto-learn non-mixed hosts that contain explicitly NSFW items (respecting 'sfw' overrides)."""
        learned_hosts: list[str] = []
        pending_entries: list[tuple[str, str]] = []
        learned_set: set[str] = set()
        with connector_registry.use_connector_bundle():
            for item in items or []:
                if not isinstance(item, dict):
                    continue
                src_url = str(
                    item.get("source_page")
                    or item.get("forum_thread_url")
                    or item.get("external_album_url")
                    or item.get("sourceUrl")
                    or ""
                ).strip()
                if not src_url.startswith(("http://", "https://")):
                    continue
                raw_host = _clean_host(src_url)
                canon = _canonical_learned_domain(raw_host)
                if (
                    not canon
                    or canon in learned_set
                    or _is_bare_shared_multi_tenant_suffix(canon)
                    or self._is_mixed_host_or_source(raw_host)
                    or self._is_mixed_host_or_source(canon)
                ):
                    continue
                override_cands = set(_domain_candidates(raw_host))
                override_cands.add(canon)
                if any(self._get_override("domains", cand) == "sfw" for cand in override_cands):
                    continue
                raw_title = str(item.get("title") or "").strip()
                orig_title = str(item.get("original_title") or "").strip()
                title = f"{raw_title} {orig_title}".strip() if orig_title and orig_title != raw_title else (raw_title or orig_title)
                tags = item.get("tags") if isinstance(item.get("tags"), list) else []
                meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
                flagged, flag_reason = inspect_platform_item_flags(meta) if meta else (False, "safe")
                if flagged:
                    pending_entries.append((canon, f"library_{flag_reason}"))
                    learned_set.add(canon)
                    learned_hosts.append(canon)
                    continue
                hit, h_reason = score_metadata_heuristics(
                    url=src_url,
                    title=title,
                    tags=[str(t) for t in tags],
                )
                if hit and h_reason == "heuristic_explicit":
                    pending_entries.append((canon, "library_explicit_item"))
                    learned_set.add(canon)
                    learned_hosts.append(canon)
        if pending_entries:
            dirty = False
            now_iso = _now_iso()
            with self._lock:
                domains = self._state.setdefault("learnedDomains", {})
                for host, reason in pending_entries:
                    existing = domains.get(host)
                    if isinstance(existing, dict) and existing.get("verdict") == "nsfw":
                        continue
                    domains[host] = {
                        "verdict": "nsfw",
                        "reason": reason,
                        "updatedAt": now_iso,
                    }
                    dirty = True
                if dirty:
                    self._rebuild_learned_domain_index_locked()
                    self._save_seq += 1
            if dirty:
                self._persist_latest()
        return learned_hosts

    def classify_album(
        self,
        album: dict[str, Any],
        *,
        nsfw_creator_folders: frozenset[str] | None = None,
        nsfw_dedicated_folders: frozenset[str] | None = None,
    ) -> SafetyVerdict:
        if not isinstance(album, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        aid = str(album.get("session_id") or album.get("album_id") or album.get("id") or "").strip()
        if aid:
            ov = self._get_override("albums", aid)
            if ov is not None:
                return SafetyVerdict(ov == "nsfw", "user_override", "album_override", ov)
        folder = str(album.get("folder") or "").strip()
        if folder:
            fov = self._get_override("albumFolders", folder)
            if fov is not None:
                return SafetyVerdict(fov == "nsfw", "parent_override", "album_folder_override", fov)

        src_url = str(
            album.get("source_page")
            or album.get("forum_thread_url")
            or album.get("external_album_url")
            or album.get("sourceUrl")
            or ""
        ).strip()
        cover_url = str(album.get("cover_image_url") or album.get("coverImageUrl") or "").strip()
        unwrapped_src_urls = unwrap_internal_proxy_urls(src_url)
        unwrapped_cover_urls = unwrap_internal_proxy_urls(cover_url)
        has_external_url = bool(unwrapped_src_urls)
        inherited = self._check_dedicated_folder_inheritance(
            folder,
            has_external_url=has_external_url,
            nsfw_creator_folders=nsfw_creator_folders,
            nsfw_dedicated_folders=nsfw_dedicated_folders,
        )
        if inherited is not None:
            return inherited
        if str(album.get("safety_origin_hint") or "").strip().lower() == "nsfw":
            return SafetyVerdict(True, "parent_override", "preserved_nsfw_provenance", "auto")
        meta = album.get("metadata") if isinstance(album.get("metadata"), dict) else {}
        source_id = str(
            album.get("source_id")
            or meta.get("source_id")
            or album.get("source_origin")
            or album.get("source_type")
            or ""
        ).strip().lower()
        creator = str(album.get("artist") or album.get("creator") or "").strip()

        checked_source_tier = False
        for candidate_url in (*unwrapped_src_urls, *unwrapped_cover_urls):
            if candidate_url and not candidate_url.startswith(("local://", "/api/")):
                checked_source_tier = True
                tier = self._check_domain_and_source_tiers(
                    url=candidate_url,
                    source_id=source_id,
                    creator_id_or_url=creator,
                )
                if tier is not None:
                    return tier

        if not checked_source_tier and (source_id or creator):
            tier = self._check_domain_and_source_tiers(
                url="",
                source_id=source_id,
                creator_id_or_url=creator,
            )
            if tier is not None:
                return tier

        if creator:
            cov = self._get_override("creators", creator)
            if cov is not None:
                return SafetyVerdict(cov == "nsfw", "parent_override", "creator_override", cov)

        if meta:
            flagged, flag_reason = inspect_platform_item_flags(meta)
            if flagged:
                return SafetyVerdict(True, "platform_flag", flag_reason, "auto")

        raw_title = str(album.get("title") or "").strip()
        orig_title = str(album.get("original_title") or "").strip()
        title = f"{raw_title} {orig_title}".strip() if orig_title and orig_title != raw_title else (raw_title or orig_title)
        tags = album.get("tags") if isinstance(album.get("tags"), list) else []
        heuristic_url = " ".join(unwrapped_src_urls) if unwrapped_src_urls else src_url
        hit, h_reason = score_metadata_heuristics(
            url=heuristic_url,
            title=title,
            tags=[str(t) for t in tags],
            folder=folder,
        )
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        album_thumbs: tuple[Path, ...] = ()
        if cover_url.startswith("local://albums/"):
            rel_cov = cover_url[len("local://albums/"):].lstrip("/")
            album_thumbs = (self.state_path.parent / "albums" / rel_cov,)
        tier6 = self._check_tier6_unattributed_or_visual(
            has_external_url=has_external_url,
            thumb_candidates=album_thumbs,
        )
        if tier6 is not None:
            return tier6
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_video(
        self,
        video: dict[str, Any],
        *,
        creator_folder_map: dict[str, str] | None = None,
        nsfw_creator_folders: frozenset[str] | None = None,
        nsfw_dedicated_folders: frozenset[str] | None = None,
    ) -> SafetyVerdict:
        if not isinstance(video, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        vid = str(video.get("id") or "").strip()
        if vid:
            ov = self._get_override("videos", vid)
            if ov is not None:
                return SafetyVerdict(ov == "nsfw", "user_override", "video_override", ov)
        folder = str(video.get("folder") or "").strip()
        if folder:
            fov = self._get_override("videoFolders", folder)
            if fov is not None:
                return SafetyVerdict(fov == "nsfw", "parent_override", "video_folder_override", fov)

        src_url = str(video.get("source_url") or video.get("originalUrl") or "").strip()
        raw_stream_candidates = (
            video.get("custom_stream_url"),
            video.get("stream_url"),
            video.get("streamUrl"),
        )
        thumb_url = str(video.get("source_thumbnail_url") or video.get("thumbnailUrl") or "").strip()

        unwrapped_src_and_stream: list[str] = []
        for cand in (src_url, *raw_stream_candidates):
            for u in unwrap_internal_proxy_urls(str(cand or "")):
                if u not in unwrapped_src_and_stream:
                    unwrapped_src_and_stream.append(u)
        unwrapped_thumbs = unwrap_internal_proxy_urls(thumb_url)
        all_unwrapped_urls: list[str] = list(unwrapped_src_and_stream)
        for u in unwrapped_thumbs:
            if u not in all_unwrapped_urls:
                all_unwrapped_urls.append(u)

        has_external_url = bool(unwrapped_src_and_stream)
        inherited = self._check_dedicated_folder_inheritance(
            folder,
            has_external_url=has_external_url,
            nsfw_creator_folders=nsfw_creator_folders,
            nsfw_dedicated_folders=nsfw_dedicated_folders,
        )
        if inherited is not None:
            return inherited
        if str(video.get("safety_origin_hint") or "").strip().lower() == "nsfw":
            return SafetyVerdict(True, "parent_override", "preserved_nsfw_provenance", "auto")
        creator_ident = str(
            video.get("timeline_profile_identity")
            or video.get("artistSlug")
            or video.get("artistName")
            or ""
        ).strip()
        if not creator_ident and creator_folder_map and folder:
            creator_ident = str(creator_folder_map.get(_normalize_folder_key(folder)) or "")

        source_id = str(video.get("source_id") or video.get("source_origin") or "").strip().lower()
        flagged, flag_reason = inspect_platform_item_flags(video)
        if flagged:
            return SafetyVerdict(True, "platform_flag", flag_reason, "auto")

        checked_source_tier = False
        bundle = connector_registry.load_connector_bundle()
        for u in all_unwrapped_urls:
            if u and not u.startswith(("local://", "/api/")):
                checked_source_tier = True
                tier = self._check_domain_and_source_tiers(
                    url=u,
                    source_id=source_id,
                    creator_id_or_url=creator_ident,
                    _bundle=bundle,
                )
                if tier is not None:
                    return tier

        if not checked_source_tier and (source_id or creator_ident):
            tier = self._check_domain_and_source_tiers(
                url="",
                source_id=source_id,
                creator_id_or_url=creator_ident,
                _bundle=bundle,
            )
            if tier is not None:
                return tier

        if creator_ident:
            cov = self._get_override("creators", creator_ident)
            if cov is not None:
                return SafetyVerdict(cov == "nsfw", "parent_override", "creator_override", cov)
            if "://" in creator_ident:
                tier = self._check_domain_and_source_tiers(url=creator_ident, _bundle=bundle)
                if tier is not None:
                    return tier

        raw_title = str(video.get("title") or "").strip()
        orig_title = str(video.get("original_title") or video.get("subtitle") or "").strip()
        title = f"{raw_title} {orig_title}".strip() if orig_title and orig_title != raw_title else (raw_title or orig_title)
        filename = str(video.get("filename") or "").strip()
        rel_path = str(video.get("rel_path") or "").strip()
        tags = video.get("tags") if isinstance(video.get("tags"), list) else []
        heuristic_url = " ".join(unwrapped_src_and_stream) if unwrapped_src_and_stream else src_url
        hit, h_reason = score_metadata_heuristics(
            url=heuristic_url,
            title=title,
            folder=folder,
            filename=filename,
            rel_path=rel_path,
            tags=[str(t) for t in tags],
        )
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        video_thumbs: tuple[Path, ...] = ()
        if vid and self._policies_snapshot.visual_classifier_enabled:
            video_thumbs = tuple(
                t_dir / f"{vid}{ext}"
                for t_dir in self._get_resolved_thumb_dirs()
                for ext in (".jpg", ".jpeg", ".png", ".webp")
            )
        tier6 = self._check_tier6_unattributed_or_visual(
            has_external_url=has_external_url,
            thumb_candidates=video_thumbs,
        )
        if tier6 is not None:
            return tier6
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_library_item(self, item: dict[str, Any]) -> SafetyVerdict:
        """Classify a Profile Hub item (watch history, liked, favorite, playlist item, browse/search card)."""
        if not isinstance(item, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        item_id = str(item.get("key") or item.get("id") or "").strip()
        kind = str(item.get("kind") or item.get("type") or "").strip().lower()
        if item_id:
            ent_types = (
                ("albums",)
                if kind in ("album", "photo_grid", "photos")
                else (("videos",) if kind in ("video", "short", "clip") else ("videos", "albums"))
            )
            for ent_type in ent_types:
                ov = self._get_override(ent_type, item_id)
                if ov is not None:
                    return SafetyVerdict(ov == "nsfw", "user_override", f"{ent_type}_override", ov)

        if str(item.get("safety_origin_hint") or "").strip().lower() == "nsfw":
            return SafetyVerdict(True, "parent_override", "preserved_nsfw_provenance", "auto")

        platform = str(item.get("platform") or item.get("source") or "").strip().lower()
        flagged, flag_reason = inspect_platform_item_flags(item)
        if flagged:
            return SafetyVerdict(True, "platform_flag", flag_reason, "auto")

        creator_url = str(item.get("creatorUrl") or "").strip()
        creator_id = str(item.get("creatorId") or item.get("creatorHandle") or "").strip()
        for cid in (creator_url, creator_id):
            if cid:
                cov = self._get_override("creators", cid)
                if cov is not None:
                    return SafetyVerdict(cov == "nsfw", "parent_override", "creator_override", cov)

        unwrapped_item_urls: list[str] = []
        for u in (
            item.get("sourceUrl"),
            item.get("originalUrl"),
            item.get("url"),
            creator_url,
            item.get("thumbnailUrl"),
            item.get("videoUrl"),
            item.get("custom_stream_url"),
            item.get("stream_url"),
            item.get("streamUrl"),
        ):
            for unwrapped in unwrap_internal_proxy_urls(str(u or "")):
                if unwrapped not in unwrapped_item_urls:
                    unwrapped_item_urls.append(unwrapped)

        for u_str in unwrapped_item_urls:
            if u_str and not u_str.startswith(("local://", "/api/", "demo:")):
                tier = self._check_domain_and_source_tiers(url=u_str, source_id=platform, creator_id_or_url=creator_url or creator_id)
                if tier is not None:
                    return tier

        if platform:
            tier = self._check_domain_and_source_tiers(source_id=platform, creator_id_or_url=creator_url or creator_id)
            if tier is not None:
                return tier

        tags = item.get("tags") if isinstance(item.get("tags"), list) else []
        heuristic_url = " ".join(unwrapped_item_urls) if unwrapped_item_urls else str(item.get("sourceUrl") or item.get("url") or "")
        hit, h_reason = score_metadata_heuristics(
            url=heuristic_url,
            title=str(item.get("title") or ""),
            tags=[str(t) for t in tags],
            category=str(item.get("category") or ""),
        )
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_album_folder(
        self,
        folder_name: str,
        albums: list[dict[str, Any]],
        *,
        favorite_profiles: list[dict[str, Any]] | None = None,
        nsfw_creator_folders: frozenset[str] | None = None,
    ) -> SafetyVerdict:
        clean_name = str(folder_name or "").strip()
        if not clean_name:
            return SafetyVerdict(False, "safe", "safe", "auto")
        ov = self._get_override("albumFolders", clean_name)
        if ov is not None:
            return SafetyVerdict(ov == "nsfw", "user_override", "album_folder_override", ov)

        norm_target = _normalize_folder_key(clean_name)
        if nsfw_creator_folders is None and favorite_profiles:
            nsfw_creator_folders = self.build_nsfw_creator_folder_set(favorite_profiles)
        if not is_generic_folder(clean_name) and nsfw_creator_folders and norm_target in nsfw_creator_folders:
            return SafetyVerdict(True, "parent_override", "folder_matches_nsfw_creator", "auto")

        matching = [a for a in (albums or []) if _normalize_folder_key(str(a.get("folder") or "Geral")) == norm_target]
        if matching:
            with connector_registry.use_connector_bundle():
                verdicts = [self.classify_album(a, nsfw_creator_folders=nsfw_creator_folders) for a in matching]
                if not is_generic_folder(clean_name) and any(v.is_nsfw for v in verdicts):
                    dedicated = frozenset({norm_target})
                    verdicts = [
                        self.classify_album(
                            a,
                            nsfw_creator_folders=nsfw_creator_folders,
                            nsfw_dedicated_folders=dedicated,
                        )
                        for a in matching
                    ]
                    if all(v.is_nsfw for v in verdicts):
                        return SafetyVerdict(True, "parent_override", "folder_contains_nsfw", "auto")
                elif all(v.is_nsfw for v in verdicts):
                    return SafetyVerdict(True, "parent_override", "folder_all_nsfw", "auto")
            return SafetyVerdict(False, "safe", "folder_has_safe_items", "auto")

        hit, h_reason = score_metadata_heuristics(folder=clean_name)
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_video_folder(
        self,
        folder_name: str,
        videos: list[dict[str, Any]],
        *,
        creator_folder_map: dict[str, str] | None = None,
        favorite_profiles: list[dict[str, Any]] | None = None,
        nsfw_creator_folders: frozenset[str] | None = None,
    ) -> SafetyVerdict:
        clean_name = str(folder_name or "").strip()
        if not clean_name:
            return SafetyVerdict(False, "safe", "safe", "auto")
        ov = self._get_override("videoFolders", clean_name)
        if ov is not None:
            return SafetyVerdict(ov == "nsfw", "user_override", "video_folder_override", ov)

        norm_target = _normalize_folder_key(clean_name)
        if nsfw_creator_folders is None and favorite_profiles:
            nsfw_creator_folders = self.build_nsfw_creator_folder_set(favorite_profiles)
        if not is_generic_folder(clean_name) and nsfw_creator_folders and norm_target in nsfw_creator_folders:
            return SafetyVerdict(True, "parent_override", "folder_matches_nsfw_creator", "auto")

        matching = [v for v in (videos or []) if _normalize_folder_key(str(v.get("folder") or "Extraídos")) == norm_target]
        if matching:
            with connector_registry.use_connector_bundle():
                verdicts = [
                    self.classify_video(
                        v,
                        creator_folder_map=creator_folder_map,
                        nsfw_creator_folders=nsfw_creator_folders,
                    )
                    for v in matching
                ]
                if not is_generic_folder(clean_name) and any(v.is_nsfw for v in verdicts):
                    dedicated = frozenset({norm_target})
                    verdicts = [
                        self.classify_video(
                            v,
                            creator_folder_map=creator_folder_map,
                            nsfw_creator_folders=nsfw_creator_folders,
                            nsfw_dedicated_folders=dedicated,
                        )
                        for v in matching
                    ]
                    if all(v.is_nsfw for v in verdicts):
                        return SafetyVerdict(True, "parent_override", "folder_contains_nsfw", "auto")
                elif all(v.is_nsfw for v in verdicts):
                    return SafetyVerdict(True, "parent_override", "folder_all_nsfw", "auto")
            return SafetyVerdict(False, "safe", "folder_has_safe_items", "auto")

        # Empty/unindexed folder check against timeline-folders mapping & saved NSFW creators
        if creator_folder_map and norm_target in creator_folder_map:
            mapped_profile = str(creator_folder_map[norm_target] or "").strip()
            if mapped_profile:
                v = self.classify_url(mapped_profile)
                if v.is_nsfw:
                    return SafetyVerdict(True, "parent_override", "folder_mapped_creator_nsfw", "auto")

        hit, h_reason = score_metadata_heuristics(folder=clean_name)
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_playlist(self, playlist: dict[str, Any]) -> tuple[SafetyVerdict, list[dict[str, Any]], str | None]:
        if not isinstance(playlist, dict):
            return SafetyVerdict(False, "safe", "safe", "auto"), [], None
        pid = str(playlist.get("id") or "").strip()
        ov = self._get_override("playlists", pid) if pid else None
        raw_items = [it for it in (playlist.get("items") or []) if isinstance(it, dict)]

        if ov == "nsfw":
            return SafetyVerdict(True, "user_override", "playlist_override", "nsfw"), [], None

        if ov == "sfw":
            safe_items = []
            for it in raw_items:
                iv = self.classify_library_item(it)
                if iv.is_nsfw and iv.explicit_state != "sfw":
                    continue
                safe_items.append(it)
            cover = playlist.get("coverUrl")
            if isinstance(cover, str) and cover.strip():
                cv = self.classify_url(cover, allow_safe_asset_rescue=True)
                if cv.is_nsfw and cv.explicit_state != "sfw":
                    cover = next(
                        (str(it.get("thumbnailUrl") or "") for it in safe_items if str(it.get("thumbnailUrl") or "").strip()),
                        None,
                    ) or None
            return SafetyVerdict(False, "user_override", "playlist_override", "sfw"), safe_items, cover

        safe_items = [it for it in raw_items if not self.classify_library_item(it).is_nsfw]
        if raw_items and not safe_items:
            return SafetyVerdict(True, "parent_override", "playlist_all_nsfw", "auto"), [], None

        cover = playlist.get("coverUrl")
        if isinstance(cover, str) and cover.strip():
            cv = self.classify_url(cover)
            if cv.is_nsfw:
                cover = next(
                    (str(it.get("thumbnailUrl") or "") for it in safe_items if str(it.get("thumbnailUrl") or "").strip()),
                    None,
                ) or None
        if not raw_items:
            hit, h_reason = score_metadata_heuristics(title=str(playlist.get("name") or ""))
            if hit:
                return SafetyVerdict(True, "heuristic", h_reason, "auto"), [], None
        return SafetyVerdict(False, "safe", "safe", "auto"), safe_items, cover

    def classify_trash_item(
        self,
        entry: dict[str, Any],
        *,
        trash_albums_dir: Path | None = None,
    ) -> SafetyVerdict:
        if not isinstance(entry, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        meta = entry.get("metadata") if isinstance(entry.get("metadata"), dict) else {}
        orig_folder = str(entry.get("original_location") or meta.get("folder") or "").strip()
        item_type = str(entry.get("type") or "").strip().lower()

        if orig_folder:
            if item_type == "video":
                fov = self._get_override("videoFolders", orig_folder)
                if fov is not None:
                    return SafetyVerdict(fov == "nsfw", "parent_override", "video_folder_override", fov)
            else:
                fov = self._get_override("albumFolders", orig_folder)
                if fov is not None:
                    return SafetyVerdict(fov == "nsfw", "parent_override", "album_folder_override", fov)

        if str(entry.get("safety_origin_hint") or meta.get("safety_origin_hint") or "").strip().lower() == "nsfw":
            return SafetyVerdict(True, "parent_override", "preserved_nsfw_provenance", "auto")

        unwrapped_trash_urls: list[str] = []
        for u in (
            meta.get("source_page"),
            meta.get("source_url"),
            meta.get("forum_thread_url"),
            meta.get("custom_stream_url"),
            meta.get("stream_url"),
            entry.get("custom_stream_url"),
            entry.get("stream_url"),
            entry.get("thumbnail_url"),
        ):
            for unwrapped in unwrap_internal_proxy_urls(str(u or "")):
                if unwrapped not in unwrapped_trash_urls:
                    unwrapped_trash_urls.append(unwrapped)

        for u_str in unwrapped_trash_urls:
            if u_str and not u_str.startswith(("local://", "/api/")):
                tier = self._check_domain_and_source_tiers(url=u_str, source_id=str(meta.get("source_origin") or ""))
                if tier is not None:
                    return tier

        # Fallback: inspect underlying trashed album JSON if summary metadata lacks source URLs
        if item_type == "album" and trash_albums_dir is not None:
            sid = str(meta.get("session_id") or entry.get("id") or "").replace("trash_album_", "").strip()
            if sid:
                candidate = Path(trash_albums_dir) / f"{sid}.json"
                if candidate.is_file():
                    try:
                        mtime = candidate.stat().st_mtime_ns
                        cached = self._trash_album_cache.get(sid)
                        if cached and cached[0] == mtime:
                            raw_alb = cached[1]
                        else:
                            raw_alb = json.loads(candidate.read_text(encoding="utf-8"))
                            if isinstance(raw_alb, dict):
                                self._trash_album_cache[sid] = (mtime, raw_alb)
                        if isinstance(raw_alb, dict):
                            v = self.classify_album(raw_alb)
                            if v.is_nsfw:
                                return v
                    except Exception:
                        pass

        heuristic_url = " ".join(unwrapped_trash_urls) if unwrapped_trash_urls else str(meta.get("source_page") or meta.get("source_url") or "")
        hit, h_reason = score_metadata_heuristics(
            url=heuristic_url,
            title=str(entry.get("title") or meta.get("album_title") or ""),
            folder=orig_folder,
        )
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def classify_job(self, job: dict[str, Any]) -> SafetyVerdict:
        if not isinstance(job, dict):
            return SafetyVerdict(False, "safe", "safe", "auto")
        url = str(job.get("url") or job.get("source_url") or "").strip()
        folder = str(job.get("folder") or "").strip()
        title = str(job.get("clean_title") or job.get("title") or "").strip()
        if folder:
            for ft in ("albumFolders", "videoFolders"):
                fov = self._get_override(ft, folder)
                if fov is not None:
                    return SafetyVerdict(fov == "nsfw", "parent_override", f"{ft}_override", fov)
        if url:
            tier = self._check_domain_and_source_tiers(url=url)
            if tier is not None:
                return tier
        hit, h_reason = score_metadata_heuristics(url=url, title=title, folder=folder)
        if hit:
            return SafetyVerdict(True, "heuristic", h_reason, "auto")
        return SafetyVerdict(False, "safe", "safe", "auto")

    def _emit_blocked_event(self, reason: str, entity_kind: str = "request") -> None:
        evt = {
            "type": "blocked",
            "enabled": True,
            "revision": self.get_revision(),
            "reason": str(reason or "safe_mode"),
            "entityKind": entity_kind,
        }
        with self._lock:
            subs = list(self._event_subscribers)
        for loop, queue in subs:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(queue.put_nowait, dict(evt))
            except Exception:
                pass

    def assert_url_allowed(
        self,
        url: str,
        *,
        source_id: str = "",
        title: str = "",
        tags: list[str] | None = None,
        allow_safe_asset_rescue: bool = False,
    ) -> None:
        if not self.is_enabled():
            return
        verdict = self.classify_url(
            url,
            source_id=source_id,
            title=title,
            tags=tags,
            allow_safe_asset_rescue=allow_safe_asset_rescue,
        )
        if verdict.is_nsfw:
            self._emit_blocked_event(verdict.reason, "url")
            raise SafeModeBlockedError(verdict.reason)

    def assert_source_allowed(
        self,
        source_id: str,
        *,
        domains: tuple[str, ...] = (),
    ) -> None:
        if not self.is_enabled():
            return
        verdict = self.classify_source(source_id, domains=domains)
        if verdict.is_nsfw:
            self._emit_blocked_event(verdict.reason, "source")
            raise SafeModeBlockedError(verdict.reason)

    def assert_html_allowed(
        self,
        url: str,
        html: str,
        *,
        headers: dict[str, str] | None = None,
        source_id: str = "",
    ) -> HtmlSafetySignal:
        sig = self.inspect_and_record_html(url, html, headers=headers, source_id=source_id)
        if not self.is_enabled():
            return sig
        if self.is_url_rescued_by_safe_override(url):
            return sig
        tier = self._check_domain_and_source_tiers(url=url, source_id=source_id)
        if tier is not None and not tier.is_nsfw and tier.explicit_state == "sfw":
            return sig
        if sig.is_nsfw:
            self._emit_blocked_event(sig.reason, "html")
            raise SafeModeBlockedError(sig.reason)
        return sig

    def assert_ytdlp_info_allowed(self, info: dict[str, Any], *, url: str = "") -> None:
        if not isinstance(info, dict):
            return
        target_url = str(url or info.get("webpage_url") or info.get("original_url") or "").strip()
        flagged, flag_reason = inspect_platform_item_flags(info)
        if flagged and target_url:
            host = _clean_host(target_url)
            if flag_reason == "platform_flag_age_limit" and host and not self._is_mixed_host_or_source(host):
                self.record_learned_domain(host, verdict="nsfw", reason="ytdlp_age_limit")
            else:
                self.record_learned_url(target_url, verdict="nsfw", reason=flag_reason)
        if not self.is_enabled():
            return
        if target_url and self.is_url_rescued_by_safe_override(target_url):
            return
        tier = self._check_domain_and_source_tiers(url=target_url) if target_url else None
        if tier is not None and not tier.is_nsfw and tier.explicit_state == "sfw":
            return
        if tier is not None and tier.is_nsfw:
            self._emit_blocked_event(tier.reason, "video_metadata")
            raise SafeModeBlockedError(tier.reason)
        if flagged:
            self._emit_blocked_event(flag_reason, "video_metadata")
            raise SafeModeBlockedError(flag_reason)
        raw_tags = info.get("tags") or info.get("categories") or []
        tags = [str(t) for t in raw_tags if isinstance(t, (str, int, float))] if isinstance(raw_tags, list) else None
        title = str(info.get("title") or info.get("fulltitle") or "")
        hit, h_reason = score_metadata_heuristics(url=target_url, title=title, tags=tags)
        if hit:
            self._emit_blocked_event(h_reason, "video_metadata")
            raise SafeModeBlockedError(h_reason)


_SINGLETON_LOCK = threading.Lock()
_SINGLETON: ContentSafetyService | None = None


def get_content_safety_service() -> ContentSafetyService:
    global _SINGLETON
    with _SINGLETON_LOCK:
        if _SINGLETON is None:
            _SINGLETON = ContentSafetyService()
        return _SINGLETON


def reset_content_safety_service_for_tests(state_path: Path | None = None) -> ContentSafetyService:
    global _SINGLETON
    with _SINGLETON_LOCK:
        _SINGLETON = ContentSafetyService(state_path)
        return _SINGLETON
