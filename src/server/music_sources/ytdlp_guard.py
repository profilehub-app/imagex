"""Shared yt-dlp anti-bot guard, cooldown isolation, and client rotation for IMAGEX Music Hub.

Etapa 1 implementation (reconciled master plan):
- Per-``video_id`` bounded LRU (``OrderedDict``, max 256, TTL 20s) for ``stream_bot_check`` (HTTP 503)
  so one challenged track never poisons healthy tracks.
- Global cooldown (30s -> 60s -> 120s -> 180s) reserved strictly for genuine HTTP 429
  (``stream_rate_limited``) or explicit ``scope="global"``, guarded by a monotonic
  ``_COOLDOWN_EPOCH`` counter so late successes never wipe a newer 429 window.
- ``build_youtube_client_variants`` rotates ``("android_vr", "tv_simply", "ios")`` and omits
  ``cookiefile`` on cookieless clients.
- ``classify_ytdlp_youtube_error`` classifies bot-check before video unavailable.
- ``pace_youtube_offline_download`` restores its reserved slot if cancelled during sleep.
"""
from __future__ import annotations

from collections import OrderedDict
import os
from pathlib import Path
import random
import re
import shutil
import tempfile
import threading
import time
from typing import Any, Callable


_RATE_LIMIT_ERROR_RE = re.compile(
    r"\bhttp error 429\b|\bstatus(?: code)?\s*429\b|too many requests|rate[- ]?limit",
    re.IGNORECASE,
)

_NETWORK_OFFLINE_ERROR_RE = re.compile(
    r"gaierror|getaddrinfo|temporary failure in name resolution|name or service not known|"
    r"failed to resolve|network is unreachable|no route to host|connection refused|"
    r"connect timeout|timed out|urlopen error|winerror 10051|winerror 10060|"
    r"winerror 10061|winerror 11001|errno 101|errno 110|errno 111|errno 11001",
    re.IGNORECASE,
)

EARLY_EXIT_STREAM_ERRORS = frozenset({
    "stream_rate_limited",
    "stream_network_offline",
    "stream_geo_blocked",
    "stream_age_restricted",
    "stream_private_or_members",
    "stream_premium_or_drm",
    "stream_track_unavailable",
    "stream_not_ready",
})

YOUTUBE_CLIENT_VARIANTS: tuple[str, ...] = ("android_vr", "tv_simply", "ios")
COOKIELESS_YOUTUBE_CLIENTS = frozenset({"android_vr", "tv_simply", "ios"})

_PER_VIDEO_COOLDOWN_TTL_S: float = 20.0
_PER_VIDEO_COOLDOWN_MAX_ENTRIES: int = 256
_COOLDOWN_STEPS_S: tuple[float, ...] = (30.0, 60.0, 120.0, 180.0)


class YouTubeBotCheckError(RuntimeError):
    """Raised when YouTube enforces an anti-bot challenge or temporary cooldown."""

    def __init__(self, code: str = "stream_bot_check", retry_after_s: int = 30, message: str = ""):
        self.code = code
        self.retry_after_s = max(1, int(retry_after_s))
        super().__init__(message or f"{code} (retry after {self.retry_after_s}s)")


def _env_truthy(name: str, default: str = "0") -> bool:
    return os.environ.get(name, default).strip().lower() in {"1", "true", "yes", "on"}


def _guard_enabled() -> bool:
    return os.environ.get("IMAGEX_YTDLP_GUARD_ENABLED", "1").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }


def _cooldown_disabled() -> bool:
    return _env_truthy("IMAGEX_YTDLP_DISABLE_COOLDOWN", "0")


def classify_ytdlp_youtube_error(exc: Exception, default_code: str) -> str:
    """Classify yt-dlp exceptions into stable machine-readable stream error codes.

    Bot-check detection intentionally runs BEFORE ``stream_track_unavailable`` because
    YouTube frequently includes generic unavailability text alongside anti-bot challenges.
    """
    if isinstance(exc, YouTubeBotCheckError):
        return exc.code
    msg = str(exc)
    low = msg.lower()
    if _RATE_LIMIT_ERROR_RE.search(msg):
        return "stream_rate_limited"
    if (
        "sign in to confirm your age" in low
        or "age-restricted" in low
        or "inappropriate for some users" in low
    ):
        return "stream_age_restricted"
    if (
        "not available in your country" in low
        or "blocked it in your country" in low
        or "geo restricted" in low
        or "country restriction" in low
        or "uploader has not made this video available in your country" in low
    ):
        return "stream_geo_blocked"
    if (
        "drm protected" in low
        or "requires payment" in low
        or "music premium" in low
        or "youtube premium" in low
        or "paid content" in low
    ):
        return "stream_premium_or_drm"
    if (
        "private video" in low
        or "this video is private" in low
        or "members-only" in low
        or "members only" in low
        or "join this channel" in low
        or "available to this channel's members" in low
    ):
        return "stream_private_or_members"
    if (
        "premieres in" in low
        or "live event will begin" in low
        or "upcoming live" in low
        or "this live event" in low
        or "is live" in low
    ):
        return "stream_not_ready"
    # Bot-check MUST precede generic video unavailable checks.
    if (
        "sign in to confirm" in low
        or "login_required" in low
        or "not a bot" in low
        or "confirm you're not a bot" in low
        or "confirm you’re not a bot" in low
    ):
        return "stream_bot_check"
    if (
        "video unavailable" in low
        or "has been removed" in low
        or "no longer available" in low
        or "copyright claim" in low
        or "copyright grounds" in low
        or "account associated with this video has been terminated" in low
        or "uploader closed their youtube account" in low
    ):
        return "stream_track_unavailable"
    if _NETWORK_OFFLINE_ERROR_RE.search(msg):
        return "stream_network_offline"
    return default_code


def detect_ytdlp_js_runtimes() -> dict[str, dict] | None:
    """Detect available JS runtime (deno preferred over node) for yt-dlp signature challenges."""
    if shutil.which("deno"):
        return {"deno": {}}
    if shutil.which("node"):
        return {"node": {}}
    return None


def _default_data_music_dir() -> Path:
    project_root = Path(__file__).resolve().parents[3]
    return project_root / "data" / "music"


def get_ytdlp_cache_dir(anchor_dir: Path | None = None) -> str | bool:
    """Return a writable yt-dlp cache directory, or ``False`` to disable caching.

    Never falls back to ``/tmp`` implicitly; when the default or configured directory
    cannot be created, returns ``False``.
    """
    env_raw = os.environ.get("IMAGEX_YTDLP_CACHEDIR", "").strip()
    if env_raw.lower() in {"0", "false", "off", "none"}:
        return False
    if env_raw:
        target = Path(env_raw)
    elif anchor_dir is not None:
        target = Path(anchor_dir) / ".ytdlp-cache"
    else:
        target = _default_data_music_dir() / ".ytdlp-cache"
        # Guard: default path must never silently land inside the system temp dir (/tmp or %TEMP%).
        try:
            resolved_target = target.resolve()
            sys_tmp = Path(tempfile.gettempdir()).resolve()
            if resolved_target == sys_tmp or resolved_target.is_relative_to(sys_tmp):
                return False
            resolved_str = str(resolved_target)
            if resolved_str == "/tmp" or resolved_str.startswith("/tmp/"):
                return False
        except OSError:
            return False
    try:
        target.mkdir(parents=True, exist_ok=True)
        return str(target)
    except OSError:
        return False


def _validate_cookiefile(path: Path) -> str | None:
    try:
        expanded = path.expanduser()
        # Check symlink on the expanded path BEFORE resolve() so ~/symlink is always rejected.
        if expanded.is_symlink():
            return None
        resolved = expanded.resolve()
        if not resolved.is_file() or resolved.is_symlink():
            return None
        if not os.access(resolved, os.R_OK):
            return None
        return str(resolved)
    except OSError:
        return None


def get_ytdlp_cookiefile(
    *,
    anchor_dir: Path | None = None,
    safe_mode_blocked: bool = False,
) -> str | None:
    """Return a validated Netscape cookiefile path, or ``None``.

    - Returns ``None`` immediately when ``safe_mode_blocked`` is True.
    - When ``IMAGEX_YTDLP_COOKIEFILE`` is explicitly set, validates it strictly with
      no silent fallback to another path.
    - Otherwise, when ``IMAGEX_YOUTUBE_SESSION_ENABLED=1``, auto-discovers
      ``<anchor_dir|data/music>/youtube_cookies.txt``.
    """
    if safe_mode_blocked:
        return None
    raw = os.environ.get("IMAGEX_YTDLP_COOKIEFILE", "").strip()
    if raw:
        return _validate_cookiefile(Path(raw).expanduser())
    if _env_truthy("IMAGEX_YOUTUBE_SESSION_ENABLED", "0"):
        base_dir = Path(anchor_dir) if anchor_dir is not None else _default_data_music_dir()
        return _validate_cookiefile(base_dir / "youtube_cookies.txt")
    return None


def build_youtube_client_variants(
    base_opts: dict[str, Any],
    *,
    anchor_dir: Path | None = None,
    js_runtimes: dict[str, dict] | None = None,
    safe_mode_blocked: bool = False,
) -> list[dict[str, Any]]:
    """Build ordered yt-dlp option dicts for YouTube extraction with client rotation.

    - Variant 0: default/web client (includes ``cookiefile`` if valid and Safe Mode is off).
    - Variants 1..3: ``("android_vr", "tv_simply", "ios")`` with ``cookiefile`` explicitly
      omitted because these clients are cookieless.
    - When ``IMAGEX_YTDLP_GUARD_ENABLED=0``, returns only the single base variant.
    """
    common = dict(base_opts)
    if "cachedir" not in common or common["cachedir"] is None:
        common["cachedir"] = get_ytdlp_cache_dir(anchor_dir)
    if js_runtimes is None:
        js_runtimes = detect_ytdlp_js_runtimes()
    if js_runtimes:
        common["js_runtimes"] = js_runtimes

    cookiefile = get_ytdlp_cookiefile(
        anchor_dir=anchor_dir,
        safe_mode_blocked=safe_mode_blocked,
    )
    default_variant = dict(common)
    if cookiefile:
        default_variant["cookiefile"] = cookiefile
    else:
        default_variant.pop("cookiefile", None)

    if not _guard_enabled():
        return [default_variant]

    variants: list[dict[str, Any]] = [default_variant]
    for client in YOUTUBE_CLIENT_VARIANTS:
        merged_args = dict(common.get("extractor_args") or {})
        yt_args = dict(merged_args.get("youtube") or {})
        yt_args["player_client"] = [client]
        merged_args["youtube"] = yt_args
        variant = {**common, "extractor_args": merged_args}
        if client in COOKIELESS_YOUTUBE_CLIENTS:
            variant.pop("cookiefile", None)
        elif cookiefile:
            variant["cookiefile"] = cookiefile
        variants.append(variant)
    return variants


# ---------------------------------------------------------------------------
# Process-local cooldown & pacing state (protected by _STATE_LOCK)
# ---------------------------------------------------------------------------

_STATE_LOCK = threading.Lock()

# Scope A: Global cooldown — STRICTLY for genuine HTTP 429 (stream_rate_limited)
# or explicit scope="global" / legacy no-video_id fallback.
_GLOBAL_429_COOLDOWN_UNTIL: float = 0.0
_GLOBAL_429_COOLDOWN_CODE: str = "stream_rate_limited"
_GLOBAL_429_STRIKES: int = 0
_COOLDOWN_EPOCH: int = 0

# Scope B: Per-video_id short cooldown — bounded LRU OrderedDict for stream_bot_check (HTTP 503).
# value: (expires_at_monotonic, error_code)
_VIDEO_BOT_COOLDOWNS: OrderedDict[str, tuple[float, str]] = OrderedDict()

# Offline download pacer state.
_LAST_OFFLINE_EXTRACT_AT: float = 0.0


def _prune_expired_video_cooldowns_locked(now: float) -> None:
    expired = [vid for vid, (until, _) in _VIDEO_BOT_COOLDOWNS.items() if until <= now]
    for vid in expired:
        _VIDEO_BOT_COOLDOWNS.pop(vid, None)
    while len(_VIDEO_BOT_COOLDOWNS) > _PER_VIDEO_COOLDOWN_MAX_ENTRIES:
        _VIDEO_BOT_COOLDOWNS.popitem(last=False)


def get_cooldown_epoch() -> int:
    """Return the current monotonic global-cooldown epoch."""
    with _STATE_LOCK:
        return _COOLDOWN_EPOCH


# Alias matching master plan naming.
get_youtube_cooldown_epoch = get_cooldown_epoch


def reset_youtube_guard_state() -> None:
    """Clear global 429 cooldown, per-video_id LRU cooldowns, epoch, and pacing state."""
    global _GLOBAL_429_COOLDOWN_UNTIL, _GLOBAL_429_COOLDOWN_CODE, _GLOBAL_429_STRIKES
    global _COOLDOWN_EPOCH, _LAST_OFFLINE_EXTRACT_AT
    with _STATE_LOCK:
        _GLOBAL_429_COOLDOWN_UNTIL = 0.0
        _GLOBAL_429_COOLDOWN_CODE = "stream_rate_limited"
        _GLOBAL_429_STRIKES = 0
        _COOLDOWN_EPOCH = 0
        _VIDEO_BOT_COOLDOWNS.clear()
        _LAST_OFFLINE_EXTRACT_AT = 0.0


def check_youtube_bot_cooldown(
    video_id: str | None = None,
    *,
    bypass_video_cooldown: bool = False,
) -> tuple[float, str]:
    """Return ``(remaining_seconds, error_code)`` if blocked, else ``(0.0, "")``.

    - Global HTTP 429 cooldown is ALWAYS checked first and NEVER bypassed by
      ``bypass_video_cooldown=True``.
    - Per-``video_id`` ``stream_bot_check`` cooldown is checked only when ``video_id``
      is provided and ``not bypass_video_cooldown``.
    - Backwards-compatible with zero-arg callers: ``check_youtube_bot_cooldown()``.
    """
    now = time.monotonic()
    with _STATE_LOCK:
        global_rem = _GLOBAL_429_COOLDOWN_UNTIL - now
        if global_rem > 0:
            return global_rem, _GLOBAL_429_COOLDOWN_CODE
        _prune_expired_video_cooldowns_locked(now)
        if video_id and not bypass_video_cooldown:
            entry = _VIDEO_BOT_COOLDOWNS.get(video_id)
            if entry is not None:
                until, code = entry
                if until > now:
                    _VIDEO_BOT_COOLDOWNS.move_to_end(video_id)
                    return until - now, code
                _VIDEO_BOT_COOLDOWNS.pop(video_id, None)
        return 0.0, ""


def record_youtube_bot_check(
    code: str = "stream_bot_check",
    *,
    video_id: str | None = None,
    scope: str = "auto",
) -> int:
    """Record a YouTube anti-bot challenge or HTTP 429 rate-limit.

    - ``code == "stream_rate_limited"`` or ``scope == "global"`` or (``scope == "auto"`` and ``video_id is None``):
      trips/escalates global cooldown (30s -> 60s -> 120s -> 180s) and increments ``_COOLDOWN_EPOCH``.
    - ``code == "stream_bot_check"`` (or non-429) with ``video_id``:
      records ONLY in per-``video_id`` bounded LRU (20s TTL, max 256) — NEVER trips global cooldown.
    Returns ``retry_after_s`` (int).
    """
    if _cooldown_disabled():
        return 10
    now = time.monotonic()
    is_global = (
        scope == "global"
        or code == "stream_rate_limited"
        or (scope == "auto" and not video_id)
    )
    with _STATE_LOCK:
        if is_global:
            global _GLOBAL_429_COOLDOWN_UNTIL, _GLOBAL_429_COOLDOWN_CODE
            global _GLOBAL_429_STRIKES, _COOLDOWN_EPOCH
            idx = min(_GLOBAL_429_STRIKES, len(_COOLDOWN_STEPS_S) - 1)
            duration = _COOLDOWN_STEPS_S[idx]
            _GLOBAL_429_STRIKES = min(_GLOBAL_429_STRIKES + 1, len(_COOLDOWN_STEPS_S))
            _GLOBAL_429_COOLDOWN_UNTIL = max(_GLOBAL_429_COOLDOWN_UNTIL, now + duration)
            _GLOBAL_429_COOLDOWN_CODE = code
            _COOLDOWN_EPOCH += 1
            return int(round(duration))

        if not video_id:
            raise ValueError("video_id is required when scope='video'")
        _prune_expired_video_cooldowns_locked(now)
        ttl = _PER_VIDEO_COOLDOWN_TTL_S
        _VIDEO_BOT_COOLDOWNS[video_id] = (now + ttl, code)
        _VIDEO_BOT_COOLDOWNS.move_to_end(video_id)
        while len(_VIDEO_BOT_COOLDOWNS) > _PER_VIDEO_COOLDOWN_MAX_ENTRIES:
            _VIDEO_BOT_COOLDOWNS.popitem(last=False)
        return int(round(ttl))


def record_youtube_success(
    video_id: str | None = None,
    *,
    epoch: int | None = None,
) -> None:
    """Clear per-``video_id`` cooldown on success; guard global 429 clear by ``epoch``.

    - Always removes ``video_id`` from ``_VIDEO_BOT_COOLDOWNS`` if provided.
    - Clears global 429 cooldown ONLY when ``epoch is not None and epoch == _COOLDOWN_EPOCH``,
      preventing late in-flight successes (started before a 429) or legacy callers without
      an epoch from wiping an active global 429 window.
    """
    global _GLOBAL_429_COOLDOWN_UNTIL, _GLOBAL_429_STRIKES
    with _STATE_LOCK:
        if video_id:
            _VIDEO_BOT_COOLDOWNS.pop(video_id, None)
        if epoch is not None and epoch == _COOLDOWN_EPOCH:
            _GLOBAL_429_COOLDOWN_UNTIL = 0.0
            _GLOBAL_429_STRIKES = 0


def pace_youtube_offline_download(
    *,
    cancelled: Callable[[], bool] | None = None,
    min_interval_s: float = 1.6,
    max_jitter_s: float = 0.8,
) -> None:
    """Pace background offline YouTube extractions with jitter and cancellation slot restore."""
    global _LAST_OFFLINE_EXTRACT_AT
    if not _guard_enabled():
        return
    raw_override = os.environ.get("IMAGEX_YTDLP_OFFLINE_PACE_S", "").strip()
    if raw_override:
        try:
            min_interval_s = max(0.0, float(raw_override))
            max_jitter_s = min(max_jitter_s, min_interval_s * 0.5)
        except ValueError:
            pass
    if min_interval_s <= 0:
        return

    with _STATE_LOCK:
        now = time.monotonic()
        prev_last_extract_at = _LAST_OFFLINE_EXTRACT_AT
        target_gap = min_interval_s + (random.uniform(0.0, max_jitter_s) if max_jitter_s > 0 else 0.0)
        wait_s = (_LAST_OFFLINE_EXTRACT_AT + target_gap) - now if _LAST_OFFLINE_EXTRACT_AT > 0 else 0.0
        if wait_s <= 0:
            _LAST_OFFLINE_EXTRACT_AT = now
            return
        scheduled_at = now + wait_s
        _LAST_OFFLINE_EXTRACT_AT = scheduled_at

    deadline = time.monotonic() + wait_s
    while True:
        if cancelled and cancelled():
            with _STATE_LOCK:
                if _LAST_OFFLINE_EXTRACT_AT == scheduled_at:
                    _LAST_OFFLINE_EXTRACT_AT = prev_last_extract_at
            raise RuntimeError("Audio download cancelled")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.1, remaining))
