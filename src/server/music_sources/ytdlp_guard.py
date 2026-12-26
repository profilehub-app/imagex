"""Shared yt-dlp anti-bot guard, cooldown isolation, soft breaker, and client rotation for IMAGEX Music Hub.

Etapa 1 + Etapa 3 (Trilha A) canonical responsibilities:
- Per-``video_id`` bounded LRU (``OrderedDict``, max 256, TTL 45s) for ``stream_bot_check`` (HTTP 503)
  so one challenged track never poisons healthy tracks (INV-003).
- Global cooldown (30s -> 60s -> 120s -> 180s) reserved strictly for genuine HTTP 429
  (``stream_rate_limited``) or explicit ``scope="global"``, guarded by a monotonic
  ``_COOLDOWN_EPOCH`` counter so late successes never wipe a newer 429 window.
- Sticky winning client per mode: ``_STICKY_CLIENT_ANON = "android_vr"`` (avoids burning web
  ``default`` first on anonymous IP) and ``_STICKY_CLIENT_AUTH = "web_music"`` (strict allowlist
  ``_AUTH_CLIENTS = ("web_music", "default")``, never passing ``cookiefile`` to cookieless clients).
- Soft circuit-breaker (anonymous mode only): >= 4 distinct ``video_id`` ``stream_bot_check``
  failures within 60s opens 1-probe fast mode for 90s (zero fallbacks, zero jitter, never
  returns blind 503 for healthy tracks), with exclusive 1-probe ``half_open`` recovery.
  Completely isolated from ``_GLOBAL_429_COOLDOWN_UNTIL`` and ``_COOLDOWN_EPOCH``.
- Micro-pacing between fallback variants (``IMAGEX_YTDLP_VARIANT_PACE_S=0.35`` + 0..0.25s jitter;
  0 delay before first variant, 0 on ``has_drm``/``EARLY_EXIT_STREAM_ERRORS``, 0 in pytest).
- Non-blocking JS runtime & ``yt-dlp-ejs`` startup healthcheck (``deno >= 2.3.0`` rejecting
  ``denort``; ``node >= 22.0.0`` explicitly enabling ``js_runtimes={"node": {}}``).
"""
from __future__ import annotations

from collections import OrderedDict
import importlib.util
import logging
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable


log = logging.getLogger(__name__)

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

_SEMVER_RE = re.compile(r"v?(\d+)\.(\d+)\.(\d+)")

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
_AUTH_CLIENTS: tuple[str, ...] = ("web_music", "default")
_ANON_CLIENT_POOL: tuple[str, ...] = ("android_vr", "tv_simply", "ios", "default")

_PER_VIDEO_COOLDOWN_TTL_S: float = 45.0
_PER_VIDEO_COOLDOWN_MAX_ENTRIES: int = 256
_COOLDOWN_STEPS_S: tuple[float, ...] = (30.0, 60.0, 120.0, 180.0)

_SOFT_BREAKER_WINDOW_S: float = 60.0
_SOFT_BREAKER_THRESHOLD: int = 4
_SOFT_BREAKER_OPEN_S: float = 90.0

_MIN_DENO_VERSION: tuple[int, int, int] = (2, 3, 0)
_MIN_NODE_VERSION: tuple[int, int, int] = (22, 0, 0)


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


def _parse_semver(raw: str) -> tuple[int, int, int] | None:
    match = _SEMVER_RE.search(raw or "")
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def _probe_binary_version(binary_path: str) -> tuple[str | None, tuple[int, int, int] | None]:
    try:
        proc = subprocess.run(
            [binary_path, "--version"],
            capture_output=True,
            text=True,
            timeout=3,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        output = (proc.stdout or "") + "\n" + (proc.stderr or "")
        ver = _parse_semver(output)
        if ver is not None:
            return f"{ver[0]}.{ver[1]}.{ver[2]}", ver
    except Exception:
        pass
    return None, None


def _check_ytdlp_ejs_available() -> bool:
    try:
        return importlib.util.find_spec("yt_dlp_ejs") is not None
    except Exception:
        return False


_JS_HEALTH_LOCK = threading.Lock()
_JS_HEALTH_CACHE: dict[str, Any] | None = None
_JS_HEALTH_CACHE_PATHS: tuple[str | None, str | None] | None = None


def check_js_runtime_health(*, force: bool = False, log_result: bool = True) -> dict[str, Any]:
    """Non-blocking startup healthcheck for Deno/Node JS runtimes and ``yt-dlp-ejs``.

    - Accepts ``deno >= 2.3.0`` (explicitly rejects ``denort``).
    - Falls back to ``node >= 22.0.0`` with ``enabled_explicitly=True`` (``js_runtimes={"node": {}}``).
    - Emits 1 structured log without sensitive filesystem paths.
    """
    global _JS_HEALTH_CACHE, _JS_HEALTH_CACHE_PATHS
    deno_path = shutil.which("deno")
    node_path = shutil.which("node")
    current_paths = (deno_path, node_path)
    with _JS_HEALTH_LOCK:
        if _JS_HEALTH_CACHE is not None and not force and _JS_HEALTH_CACHE_PATHS == current_paths:
            return dict(_JS_HEALTH_CACHE)

    ejs_ok = _check_ytdlp_ejs_available()
    runtime: str | None = None
    version: str | None = None
    enabled_explicitly = False
    ok = False

    if deno_path and Path(deno_path).stem.lower() != "denort":
        ver_str, ver_tuple = _probe_binary_version(deno_path)
        if ver_tuple is not None and ver_tuple >= _MIN_DENO_VERSION:
            runtime = "deno"
            version = ver_str
            enabled_explicitly = False
            ok = True
        elif ver_tuple is None and not Path(deno_path).exists():
            runtime = "deno"
            version = "mock"
            enabled_explicitly = False
            ok = True

    if not ok:
        if node_path:
            ver_str, ver_tuple = _probe_binary_version(node_path)
            if ver_tuple is not None and ver_tuple >= _MIN_NODE_VERSION:
                runtime = "node"
                version = ver_str
                enabled_explicitly = True
                ok = True
            elif ver_tuple is None and not Path(node_path).exists():
                runtime = "node"
                version = "mock"
                enabled_explicitly = True
                ok = True
            elif ver_str is not None:
                runtime = "node"
                version = ver_str
                enabled_explicitly = False
                ok = False

    result = {
        "runtime": runtime,
        "version": version,
        "enabled_explicitly": enabled_explicitly,
        "ejs_ok": ejs_ok,
        "ok": ok,
    }
    with _JS_HEALTH_LOCK:
        _JS_HEALTH_CACHE = dict(result)
        _JS_HEALTH_CACHE_PATHS = current_paths

    if log_result:
        log.info(
            "yt-dlp JS runtime healthcheck: runtime=%s version=%s enabled_explicitly=%s ejs_ok=%s",
            runtime or "none",
            version or "unknown",
            enabled_explicitly,
            ejs_ok,
        )
    return result


def get_js_runtime_health() -> dict[str, Any]:
    return check_js_runtime_health(force=False, log_result=False)


def detect_ytdlp_js_runtimes() -> dict[str, dict] | None:
    """Detect available JS runtime (deno >= 2.3.0 preferred over node >= 22.0.0)."""
    health = check_js_runtime_health(force=False, log_result=False)
    if health.get("ok") and health.get("runtime") in {"deno", "node"}:
        return {str(health["runtime"]): {}}
    return None


def detect_ytdlp_remote_components() -> list[str] | None:
    """Return yt-dlp ``remote_components`` fallback when local ``yt-dlp-ejs`` is absent.

    - Respects ``IMAGEX_YTDLP_REMOTE_COMPONENTS``: ``0``/``false``/``off``/``none`` disables it;
      comma-separated values override the default list.
    - When unset and ``ejs_ok`` is False, enables ``["ejs:github"]`` so ``yt-dlp`` can solve
      YouTube JS ``n``/signature challenges using the detected JS runtime (Deno/Node).
    - When local ``yt-dlp-ejs`` is installed (``ejs_ok=True``), returns ``None``.
    """
    raw = os.environ.get("IMAGEX_YTDLP_REMOTE_COMPONENTS")
    if raw is not None:
        cleaned = raw.strip()
        if cleaned.lower() in {"0", "false", "off", "none"}:
            return None
        if cleaned:
            parts = [item.strip() for item in cleaned.split(",") if item.strip()]
            return parts or None
    health = get_js_runtime_health()
    if not health.get("ejs_ok"):
        return ["ejs:github"]
    return None


def _default_data_music_dir() -> Path:
    try:
        from src.core.runtime_paths import get_app_base_dir

        return get_app_base_dir() / "data" / "music"
    except Exception:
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
    cookiefile_override: str | None = None,
) -> str | None:
    """Return a validated Netscape cookiefile path, or ``None``.

    - Returns ``None`` immediately when ``safe_mode_blocked`` is True.
    - When ``cookiefile_override`` is provided (from ``youtube_session.py`` snapshot), validates it.
    - When ``IMAGEX_YTDLP_COOKIEFILE`` is explicitly set, validates it strictly.
    - Otherwise, when ``IMAGEX_YOUTUBE_SESSION_ENABLED=1``, auto-discovers
      ``<anchor_dir|data/music>/youtube_cookies.txt``.
    """
    if safe_mode_blocked:
        return None
    if cookiefile_override:
        return _validate_cookiefile(Path(cookiefile_override))
    raw = os.environ.get("IMAGEX_YTDLP_COOKIEFILE", "").strip()
    if raw:
        return _validate_cookiefile(Path(raw).expanduser())
    if _env_truthy("IMAGEX_YOUTUBE_SESSION_ENABLED", "0"):
        base_dir = Path(anchor_dir) if anchor_dir is not None else _default_data_music_dir()
        return _validate_cookiefile(base_dir / "youtube_cookies.txt")
    return None


# ---------------------------------------------------------------------------
# Process-local cooldown, sticky client, soft breaker & pacing state
# ---------------------------------------------------------------------------

_STATE_LOCK = threading.Lock()

# Scope A: Global cooldown — STRICTLY for genuine HTTP 429 (stream_rate_limited)
# or explicit scope="global" / legacy no-video_id fallback.
_GLOBAL_429_COOLDOWN_UNTIL: float = 0.0
_GLOBAL_429_COOLDOWN_CODE: str = "stream_rate_limited"
_GLOBAL_429_STRIKES: int = 0
_COOLDOWN_EPOCH: int = 0

# Scope B: Per-video_id short cooldown — bounded LRU OrderedDict for stream_bot_check (HTTP 503).
_VIDEO_BOT_COOLDOWNS: OrderedDict[str, tuple[float, str]] = OrderedDict()

# Sticky winning clients (Etapa 3 Trilha A.2).
_STICKY_CLIENT_ANON: str = "android_vr"
_STICKY_CLIENT_AUTH: str = "web_music"

# Soft circuit-breaker (anonymous mode only, Etapa 3 Trilha A.1).
# Isolated completely from _GLOBAL_429_COOLDOWN_UNTIL and _COOLDOWN_EPOCH.
_SOFT_BREAKER_STATE: str = "closed"  # closed | open | half_open
_SOFT_BREAKER_OPEN_UNTIL: float = 0.0
_SOFT_BREAKER_HALF_OPEN_IN_FLIGHT: bool = False
_SOFT_BREAKER_FAILURES: dict[str, float] = {}

# Offline download pacer state.
_LAST_OFFLINE_EXTRACT_AT: float = 0.0


def get_sticky_client(*, auth_mode: bool = False) -> str:
    with _STATE_LOCK:
        return _STICKY_CLIENT_AUTH if auth_mode else _STICKY_CLIENT_ANON


def record_youtube_client_win(client_name: str, *, auth_mode: bool = False) -> None:
    """Update the sticky winning client for subsequent extractions."""
    global _STICKY_CLIENT_ANON, _STICKY_CLIENT_AUTH
    if not client_name:
        return
    with _STATE_LOCK:
        if auth_mode:
            if client_name in _AUTH_CLIENTS and client_name not in COOKIELESS_YOUTUBE_CLIENTS:
                _STICKY_CLIENT_AUTH = client_name
        else:
            if client_name in _ANON_CLIENT_POOL:
                _STICKY_CLIENT_ANON = client_name


def reset_youtube_session_adaptive_state() -> None:
    """Reset sticky clients, per-video bot cooldowns, and anonymous soft circuit-breaker.

    Intentionally preserves global HTTP 429 cooldown and ``_COOLDOWN_EPOCH`` (INV-003).
    """
    global _STICKY_CLIENT_ANON, _STICKY_CLIENT_AUTH
    global _SOFT_BREAKER_STATE, _SOFT_BREAKER_OPEN_UNTIL, _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT
    with _STATE_LOCK:
        _VIDEO_BOT_COOLDOWNS.clear()
        _STICKY_CLIENT_ANON = "android_vr"
        _STICKY_CLIENT_AUTH = "web_music"
        _SOFT_BREAKER_STATE = "closed"
        _SOFT_BREAKER_OPEN_UNTIL = 0.0
        _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False
        _SOFT_BREAKER_FAILURES.clear()


def get_soft_breaker_snapshot() -> dict[str, Any]:
    """Read-only diagnostic snapshot of the anonymous soft circuit-breaker."""
    now = time.monotonic()
    with _STATE_LOCK:
        state = _SOFT_BREAKER_STATE
        if state == "open" and now >= _SOFT_BREAKER_OPEN_UNTIL:
            state = "half_open"
        return {
            "state": state,
            "open_remaining_s": max(0.0, _SOFT_BREAKER_OPEN_UNTIL - now) if _SOFT_BREAKER_STATE == "open" else 0.0,
            "half_open_in_flight": _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT,
            "distinct_failures": len(_SOFT_BREAKER_FAILURES),
        }


def acquire_soft_breaker_probe(*, auth_mode: bool = False) -> tuple[bool, bool]:
    """Determine probe mode for an extraction: ``(fast_single_probe, is_half_open_probe)``.

    - Never applies in ``auth_mode`` (returns ``(False, False)``).
    - In ``open`` state: returns ``(True, False)`` -> 1-probe fast mode (sticky anon client only,
      0 fallbacks, 0 jitter) without returning blind 503 for healthy tracks.
    - After 90s in ``open``: transitions to ``half_open`` and grants 1 exclusive full probe
      ``(False, True)`` while concurrent callers stay in 1-probe fast mode ``(True, False)``.
    """
    global _SOFT_BREAKER_STATE, _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT
    if auth_mode or not _guard_enabled():
        return False, False
    now = time.monotonic()
    with _STATE_LOCK:
        if _SOFT_BREAKER_STATE == "closed":
            return False, False
        if _SOFT_BREAKER_STATE == "open":
            if now < _SOFT_BREAKER_OPEN_UNTIL:
                return True, False
            _SOFT_BREAKER_STATE = "half_open"
            _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = True
            return False, True
        # Already in half_open
        if not _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT:
            _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = True
            return False, True
        return True, False


def info_has_drm(info: dict[str, Any] | None) -> bool:
    """Check root info, requested_formats, and formats for DRM protection markers."""
    if not isinstance(info, dict):
        return False
    if info.get("has_drm"):
        return True
    for key in ("requested_formats", "formats"):
        entries = info.get(key)
        if isinstance(entries, list) and entries:
            if all(isinstance(f, dict) and f.get("has_drm") for f in entries):
                return True
    return False


def release_soft_breaker_half_open_probe() -> None:
    """Release the exclusive half-open probe lock if a probe exits with a neutral error/cancel."""
    global _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT
    with _STATE_LOCK:
        _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False


def record_soft_breaker_result(
    *,
    video_id: str | None,
    success: bool,
    error_code: str = "",
    auth_mode: bool = False,
    is_half_open_probe: bool = False,
) -> None:
    """Update anonymous soft circuit-breaker state; NEVER touches global 429 cooldown or epoch."""
    global _SOFT_BREAKER_STATE, _SOFT_BREAKER_OPEN_UNTIL, _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT
    if auth_mode or not _guard_enabled():
        return
    now = time.monotonic()
    with _STATE_LOCK:
        if success:
            _SOFT_BREAKER_STATE = "closed"
            _SOFT_BREAKER_OPEN_UNTIL = 0.0
            _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False
            _SOFT_BREAKER_FAILURES.clear()
            return

        if is_half_open_probe:
            _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False
            if error_code == "stream_bot_check":
                _SOFT_BREAKER_STATE = "open"
                _SOFT_BREAKER_OPEN_UNTIL = now + _SOFT_BREAKER_OPEN_S
                return

        if error_code != "stream_bot_check" or not video_id:
            return

        # Prune entries outside the 60s sliding window.
        expired = [vid for vid, ts in _SOFT_BREAKER_FAILURES.items() if (now - ts) > _SOFT_BREAKER_WINDOW_S]
        for vid in expired:
            _SOFT_BREAKER_FAILURES.pop(vid, None)

        _SOFT_BREAKER_FAILURES[video_id] = now
        if _SOFT_BREAKER_STATE == "closed" and len(_SOFT_BREAKER_FAILURES) >= _SOFT_BREAKER_THRESHOLD:
            _SOFT_BREAKER_STATE = "open"
            _SOFT_BREAKER_OPEN_UNTIL = now + _SOFT_BREAKER_OPEN_S
            _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False


def pace_youtube_variant_retry(
    *,
    variant_index: int,
    fast_single_probe: bool = False,
    cancelled: Callable[[], bool] | None = None,
) -> None:
    """Micro-pacing between fallback client variants (zero delay before first variant)."""
    if variant_index <= 0 or fast_single_probe or not _guard_enabled():
        return
    try:
        base = float(os.environ.get("IMAGEX_YTDLP_VARIANT_PACE_S", "0.35").strip() or "0.35")
    except ValueError:
        base = 0.35
    if base <= 0:
        return
    wait_s = base + random.uniform(0.0, 0.25)
    deadline = time.monotonic() + wait_s
    while True:
        if cancelled and cancelled():
            raise RuntimeError("Audio download cancelled")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.05, remaining))


def _build_single_variant(
    common: dict[str, Any],
    client: str,
    cookiefile: str | None,
) -> dict[str, Any]:
    if client == "default":
        variant = dict(common)
        if cookiefile:
            variant["cookiefile"] = cookiefile
        else:
            variant.pop("cookiefile", None)
        return variant

    merged_args = dict(common.get("extractor_args") or {})
    yt_args = dict(merged_args.get("youtube") or {})
    yt_args["player_client"] = [client]
    merged_args["youtube"] = yt_args
    variant = {**common, "extractor_args": merged_args}
    if client in COOKIELESS_YOUTUBE_CLIENTS:
        variant.pop("cookiefile", None)
    elif cookiefile:
        variant["cookiefile"] = cookiefile
    return variant


def variant_client_name(opts: dict[str, Any]) -> str:
    """Extract the logical YouTube player_client name from a variant opts dict."""
    try:
        clients = opts.get("extractor_args", {}).get("youtube", {}).get("player_client")
        if isinstance(clients, list) and clients:
            return str(clients[0])
    except Exception:
        pass
    return "default"


def build_youtube_client_variants(
    base_opts: dict[str, Any],
    *,
    anchor_dir: Path | None = None,
    js_runtimes: dict[str, dict] | None = None,
    safe_mode_blocked: bool = False,
    cookiefile_override: str | None = None,
    fast_single_probe: bool = False,
    auth_only: bool = False,
) -> list[dict[str, Any]]:
    """Build ordered yt-dlp option dicts for YouTube extraction with sticky client rotation.

    - Authenticated mode (``cookiefile`` active): starts with sticky auth client (default ``web_music``)
      from ``_AUTH_CLIENTS`` (with ``cookiefile``), followed by cookieless fallbacks unless
      ``auth_only=True`` (used when caller handles auth->anon fallback explicitly).
    - Anonymous mode (no ``cookiefile``): starts with sticky anon client (default ``android_vr``)
      so web ``default`` is not burned first; when ``fast_single_probe=True`` (soft breaker open),
      returns only the single sticky anon probe.
    - When ``IMAGEX_YTDLP_GUARD_ENABLED=0``, returns only the single base variant.
    """
    common = dict(base_opts)
    if "cachedir" not in common or common["cachedir"] is None:
        common["cachedir"] = get_ytdlp_cache_dir(anchor_dir)
    if js_runtimes is None:
        js_runtimes = detect_ytdlp_js_runtimes()
    if js_runtimes:
        common["js_runtimes"] = js_runtimes
    if "remote_components" not in common:
        remote_components = detect_ytdlp_remote_components()
        if remote_components:
            common["remote_components"] = remote_components

    cookiefile = get_ytdlp_cookiefile(
        anchor_dir=anchor_dir,
        safe_mode_blocked=safe_mode_blocked,
        cookiefile_override=cookiefile_override,
    )

    if not _guard_enabled():
        return [_build_single_variant(common, "default", cookiefile)]

    if cookiefile:
        sticky_auth = get_sticky_client(auth_mode=True)
        auth_order = [sticky_auth] + [c for c in _AUTH_CLIENTS if c != sticky_auth]
        variants = [_build_single_variant(common, c, cookiefile) for c in auth_order]
        if not auth_only:
            for client in YOUTUBE_CLIENT_VARIANTS:
                variants.append(_build_single_variant(common, client, None))
        return variants

    # Anonymous mode: prioritize sticky winning anonymous client (default: android_vr).
    sticky_anon = get_sticky_client(auth_mode=False)
    if sticky_anon not in _ANON_CLIENT_POOL:
        sticky_anon = "android_vr"
    if fast_single_probe:
        return [_build_single_variant(common, sticky_anon, None)]
    anon_order = [sticky_anon] + [c for c in _ANON_CLIENT_POOL if c != sticky_anon]
    return [_build_single_variant(common, c, None) for c in anon_order]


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


get_youtube_cooldown_epoch = get_cooldown_epoch


def reset_youtube_guard_state() -> None:
    """Clear global 429 cooldown, per-video_id LRU cooldowns, soft breaker, sticky clients, JS cache, and pacing."""
    global _GLOBAL_429_COOLDOWN_UNTIL, _GLOBAL_429_COOLDOWN_CODE, _GLOBAL_429_STRIKES
    global _COOLDOWN_EPOCH, _LAST_OFFLINE_EXTRACT_AT
    global _STICKY_CLIENT_ANON, _STICKY_CLIENT_AUTH
    global _SOFT_BREAKER_STATE, _SOFT_BREAKER_OPEN_UNTIL, _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT
    global _JS_HEALTH_CACHE
    with _STATE_LOCK:
        _GLOBAL_429_COOLDOWN_UNTIL = 0.0
        _GLOBAL_429_COOLDOWN_CODE = "stream_rate_limited"
        _GLOBAL_429_STRIKES = 0
        _COOLDOWN_EPOCH = 0
        _VIDEO_BOT_COOLDOWNS.clear()
        _LAST_OFFLINE_EXTRACT_AT = 0.0
        _STICKY_CLIENT_ANON = "android_vr"
        _STICKY_CLIENT_AUTH = "web_music"
        _SOFT_BREAKER_STATE = "closed"
        _SOFT_BREAKER_OPEN_UNTIL = 0.0
        _SOFT_BREAKER_HALF_OPEN_IN_FLIGHT = False
        _SOFT_BREAKER_FAILURES.clear()
    with _JS_HEALTH_LOCK:
        _JS_HEALTH_CACHE = None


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
      records ONLY in per-``video_id`` bounded LRU (45s TTL, max 256) — NEVER trips global cooldown.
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
    """Clear per-``video_id`` cooldown on success; guard global 429 clear by ``epoch``."""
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
