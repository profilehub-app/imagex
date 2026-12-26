"""Optional, strictly opt-in local YouTube session manager for IMAGEX Music Hub.

Etapa 3 (Trilha B) — Security & Windows/PyInstaller Hardening:
- Anonymous mode is always the default; sign-in is strictly opt-in on Desktop loopback host.
- Immutable epoch-versioned cookie files (``youtube_cookies.<epoch>.txt``) eliminate
  ``WinError 32`` sharing violations on Windows when concurrent ``yt-dlp`` threads hold handles.
- Atomic writes (``0o600`` POSIX, ``flush`` + ``os.fsync`` + Windows ``PermissionError`` retry
  on ``os.replace``) strictly under ``get_app_base_dir() / "data" / "music"`` (never ``_MEIPASS``).
- Ephemeral browser profile under ``session_dir`` (``.tmp_profile_*``) with startup orphan sweep
  and symlink rejection.
- Safe headed browser discovery chain: full Playwright Chromium (``_browser_exists(headless=False)``)
  -> ``channel="msedge"`` -> ``channel="chrome"`` -> ``503 youtube_session_browser_unavailable``.
- Safe Mode polled every 1s during interactive login (immediately closes browser if activated).
- Reliable ``stale_session`` detection (>= 2 distinct ``video_id`` failures in 180s).
- Dedicated ``logging.Filter`` redacting sensitive Google/YouTube cookie tokens from logs.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import threading
import time
from typing import Any, Callable
from urllib.parse import urlencode, urlunsplit


log = logging.getLogger(__name__)

MAX_COOKIE_FILE_BYTES: int = 512 * 1024  # 512 KiB hard ceiling
STALE_SESSION_WINDOW_S: float = 180.0
STALE_SESSION_DISTINCT_THRESHOLD: int = 2
CONNECT_TIMEOUT_S: float = 300.0
SAFE_MODE_POLL_INTERVAL_S: float = 1.0

ALLOWED_COOKIE_DOMAINS: frozenset[str] = frozenset({
    "youtube.com",
    ".youtube.com",
    "www.youtube.com",
    "music.youtube.com",
    "google.com",
    ".google.com",
    "accounts.google.com",
})

REQUIRED_AUTH_COOKIE_NAMES: frozenset[str] = frozenset({
    "SAPISID",
    "__Secure-3PAPISID",
    "SID",
    "__Secure-1PSID",
    "__Secure-3PSID",
    "LOGIN_INFO",
})

STALE_TRIGGER_ERROR_CODES: frozenset[str] = frozenset({
    "stream_bot_check",
    "login_required",
    "LOGIN_REQUIRED",
})

_COOKIE_FILE_RE = re.compile(r"^youtube_cookies\.(\d+)\.txt$")
_META_FILENAME = "youtube_session_meta.json"
_TMP_PROFILE_PREFIX = ".tmp_profile_"

_SECRET_REDACT_RE = re.compile(
    r"((?:__Secure-[13]PSID(?:CC|TS)?|__Secure-3PAPISID|SAPISID|APISID|LOGIN_INFO|HSID|SSID|SID|Cookie|Set-Cookie)\s*[=:]\s*)([^\s;,\"'\\]+)",
    re.IGNORECASE,
)


def _https_origin(host: str, path: str = "/", query: str = "") -> str:
    return urlunsplit(("https", host, path, query, ""))


def _youtube_login_entry_url() -> str:
    continue_url = _https_origin("music.youtube.com", "/")
    return _https_origin(
        "accounts.google.com",
        "/ServiceLogin",
        urlencode({"service": "youtube", "continue": continue_url}),
    )


def _youtube_cookie_origins() -> list[str]:
    return [
        _https_origin("www.youtube.com", ""),
        _https_origin("music.youtube.com", ""),
        _https_origin("accounts.google.com", ""),
    ]


class YouTubeSecretRedactingFilter(logging.Filter):
    """Mask sensitive YouTube/Google authentication cookies and headers in log records."""

    @staticmethod
    def redact_text(text: str) -> str:
        if not text:
            return text
        return _SECRET_REDACT_RE.sub(r"\1[REDACTED]", text)

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            if isinstance(record.msg, str):
                record.msg = self.redact_text(record.msg)
            if record.args:
                if isinstance(record.args, dict):
                    record.args = {
                        k: self.redact_text(v) if isinstance(v, str) else v
                        for k, v in record.args.items()
                    }
                elif isinstance(record.args, tuple):
                    record.args = tuple(
                        self.redact_text(a) if isinstance(a, str) else a
                        for a in record.args
                    )
        except Exception:
            pass
        return True


def install_youtube_secret_log_filter() -> None:
    """Attach the secret-redacting filter idempotently to music_sources and imagex.music loggers."""
    for logger_name in ("src.server.music_sources", "imagex.music", __name__):
        target = logging.getLogger(logger_name)
        if not any(isinstance(f, YouTubeSecretRedactingFilter) for f in target.filters):
            target.addFilter(YouTubeSecretRedactingFilter())


install_youtube_secret_log_filter()


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _default_session_dir() -> Path:
    from src.core.runtime_paths import get_app_base_dir

    return get_app_base_dir() / "data" / "music"


# ---------------------------------------------------------------------------
# Process-local session state
# Lock hierarchy: _ASYNC_OP_LOCK (outer, async) -> _STATE_RLOCK (inner, short, zero await)
# ---------------------------------------------------------------------------

_STATE_RLOCK = threading.RLock()
_ASYNC_LOCK_LOOP: asyncio.AbstractEventLoop | None = None
_ASYNC_OP_LOCK: asyncio.Lock | None = None

_SESSION_DIR_OVERRIDE: Path | None = None
_SESSION_EPOCH: int = 0
_BOOTSTRAPPED_DIR: Path | None = None

_STATE: str = "disconnected"  # disconnected | connecting | connected | stale_session | unavailable | error
_CURRENT_COOKIE_PATH: Path | None = None
_COOKIE_COUNT: int = 0
_CONNECTED_AT: str | None = None
_STALE_REASON: str | None = None
_ERROR_CODE: str | None = None
_UPDATED_AT: str = _utc_now_iso()

# Distinct video_id -> monotonic timestamp of auth failure within 180s window.
_STALE_FAILURES: dict[str, float] = {}

# Active background connect task & cancel event.
_CONNECT_TASK: asyncio.Task | None = None
_CONNECT_CANCEL_EVENT: asyncio.Event | None = None
_ACTIVE_BROWSER_CLOSE_CB: Callable[[], Any] | None = None

# Optional injectable hooks for deterministic tests.
_BROWSER_DISCOVERY_OVERRIDE: Callable[[], tuple[bool, str | None]] | None = None
_INTERACTIVE_LOGIN_OVERRIDE: Callable[..., Any] | None = None


def _get_async_op_lock() -> asyncio.Lock:
    global _ASYNC_LOCK_LOOP, _ASYNC_OP_LOCK
    loop = asyncio.get_running_loop()
    if _ASYNC_OP_LOCK is None or _ASYNC_LOCK_LOOP is not loop:
        _ASYNC_LOCK_LOOP = loop
        _ASYNC_OP_LOCK = asyncio.Lock()
    return _ASYNC_OP_LOCK


def get_youtube_session_dir() -> Path:
    with _STATE_RLOCK:
        if _SESSION_DIR_OVERRIDE is not None:
            return _SESSION_DIR_OVERRIDE
    return _default_session_dir()


def set_youtube_session_dir_override(path: Path | None) -> None:
    """Redirect session persistence directory (used by pytest fixtures)."""
    global _SESSION_DIR_OVERRIDE, _BOOTSTRAPPED_DIR
    with _STATE_RLOCK:
        _SESSION_DIR_OVERRIDE = Path(path) if path is not None else None
        _BOOTSTRAPPED_DIR = None


def set_youtube_session_test_hooks(
    *,
    browser_discovery: Callable[[], tuple[bool, str | None]] | None = None,
    interactive_login: Callable[..., Any] | None = None,
) -> None:
    global _BROWSER_DISCOVERY_OVERRIDE, _INTERACTIVE_LOGIN_OVERRIDE
    with _STATE_RLOCK:
        _BROWSER_DISCOVERY_OVERRIDE = browser_discovery
        _INTERACTIVE_LOGIN_OVERRIDE = interactive_login


def _ensure_secure_dir(directory: Path) -> Path:
    if directory.is_symlink():
        raise ValueError("session_dir_symlink_forbidden")
    directory.mkdir(parents=True, exist_ok=True)
    if directory.is_symlink():
        raise ValueError("session_dir_symlink_forbidden")
    if os.name != "nt":
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass
    return directory


def _atomic_replace_with_retry(src: Path, dst: Path, retries: int = 8) -> None:
    delay = 0.02
    for attempt in range(retries):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == retries - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 1.5, 0.2)


def _atomic_write_bytes(target: Path, payload: bytes, *, mode: int = 0o600) -> None:
    if target.is_symlink():
        raise ValueError("target_symlink_forbidden")
    parent = _ensure_secure_dir(target.parent)
    tmp = parent / f".{target.name}.{os.getpid()}.{time.monotonic_ns()}.tmp"
    fd = os.open(
        str(tmp),
        os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
        mode if os.name != "nt" else 0o600,
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        if os.name != "nt":
            try:
                os.chmod(tmp, mode)
            except OSError:
                pass
        _atomic_replace_with_retry(tmp, target)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _secure_zero_unlink(path: Path, retries: int = 4) -> bool:
    """Zero-overwrite and unlink a cookie file, tolerating Windows open-handle locks."""
    try:
        if path.is_symlink() or not path.exists():
            return True
    except OSError:
        return False

    delay = 0.02
    for attempt in range(retries):
        try:
            size = path.stat().st_size
            if size > 0:
                with path.open("r+b") as handle:
                    handle.seek(0)
                    handle.write(b"\x00" * min(size, MAX_COOKIE_FILE_BYTES + 4096))
                    handle.flush()
                    os.fsync(handle.fileno())
            path.unlink()
            return True
        except FileNotFoundError:
            return True
        except PermissionError:
            if attempt == retries - 1:
                return False
            time.sleep(delay)
            delay = min(delay * 1.5, 0.15)
        except OSError:
            return False
    return False


def _remove_tree_safe(path: Path, retries: int = 5) -> None:
    """Remove an ephemeral profile directory without following symlinks."""
    try:
        if path.is_symlink() or not path.exists():
            return
    except OSError:
        return

    delay = 0.05
    for attempt in range(retries):
        try:
            shutil.rmtree(path, ignore_errors=False)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            if attempt == retries - 1:
                shutil.rmtree(path, ignore_errors=True)
                return
            time.sleep(delay)
            delay = min(delay * 1.5, 0.25)
        except OSError:
            if attempt == retries - 1:
                shutil.rmtree(path, ignore_errors=True)
                return
            time.sleep(delay)


def sweep_orphan_temp_profiles(session_dir: Path | None = None) -> int:
    """Remove leftover ``.tmp_profile_*`` directories without following symlinks."""
    base = session_dir or get_youtube_session_dir()
    if not base.exists() or base.is_symlink():
        return 0
    removed = 0
    try:
        entries = list(base.iterdir())
    except OSError:
        return 0
    for entry in entries:
        if not entry.name.startswith(_TMP_PROFILE_PREFIX):
            continue
        try:
            if entry.is_symlink():
                continue
            if entry.is_dir():
                _remove_tree_safe(entry)
                if not entry.exists():
                    removed += 1
        except OSError:
            continue
    return removed


def _has_forbidden_netscape_chars(value: str) -> bool:
    return any(ch in value for ch in ("\t", "\r", "\n", "\x00"))


def format_and_validate_netscape_cookies(cookies: list[dict[str, Any]]) -> tuple[bytes, int]:
    """Filter Playwright cookies to YouTube/Google domains and serialize to Netscape format.

    Raises ``ValueError`` with a stable machine-readable code if invalid, oversized,
    or missing required authentication cookies.
    """
    lines: list[str] = [
        "# Netscape HTTP Cookie File",
        "# Generated by IMAGEX Music Hub local session (strictly domain-filtered)",
    ]
    found_auth = False
    kept_count = 0

    for item in cookies:
        if not isinstance(item, dict):
            continue
        domain = str(item.get("domain") or "").strip().lower()
        if domain not in ALLOWED_COOKIE_DOMAINS:
            continue
        name = str(item.get("name") or "")
        value = str(item.get("value") or "")
        path = str(item.get("path") or "/")
        if not name:
            continue
        if (
            _has_forbidden_netscape_chars(domain)
            or _has_forbidden_netscape_chars(name)
            or _has_forbidden_netscape_chars(value)
            or _has_forbidden_netscape_chars(path)
        ):
            raise ValueError("invalid_cookie_characters")
        include_subdomains = "TRUE" if domain.startswith(".") else "FALSE"
        secure = "TRUE" if bool(item.get("secure")) else "FALSE"
        raw_expires = item.get("expires", 0)
        try:
            expires_int = max(0, int(float(raw_expires))) if raw_expires is not None else 0
        except (TypeError, ValueError):
            expires_int = 0
        lines.append(f"{domain}\t{include_subdomains}\t{path}\t{secure}\t{expires_int}\t{name}\t{value}")
        kept_count += 1
        if name in REQUIRED_AUTH_COOKIE_NAMES and value:
            found_auth = True

    if kept_count == 0 or not found_auth:
        raise ValueError("auth_cookie_missing")

    encoded = ("\n".join(lines) + "\n").encode("utf-8")
    if len(encoded) > MAX_COOKIE_FILE_BYTES:
        raise ValueError("cookie_file_too_large")
    return encoded, kept_count


def _validate_persisted_cookie_file(path: Path) -> tuple[bool, int]:
    """Validate an existing Netscape cookie file on disk (no symlinks, <= 512 KiB, auth present)."""
    try:
        if path.is_symlink() or not path.is_file():
            return False, 0
        size = path.stat().st_size
        if size <= 0 or size > MAX_COOKIE_FILE_BYTES:
            return False, 0
        raw = path.read_bytes()
        if b"\x00" in raw:
            return False, 0
        text = raw.decode("utf-8", errors="strict")
    except (OSError, UnicodeDecodeError):
        return False, 0

    kept = 0
    has_auth = False
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) != 7:
            return False, 0
        domain, _sub, _path, _sec, _exp, name, value = parts
        if domain.strip().lower() not in ALLOWED_COOKIE_DOMAINS:
            return False, 0
        if any(_has_forbidden_netscape_chars(p) for p in parts):
            return False, 0
        kept += 1
        if name in REQUIRED_AUTH_COOKIE_NAMES and value:
            has_auth = True
    return (kept > 0 and has_auth), kept


def _cleanup_old_cookie_generations(session_dir: Path, *, keep_min_epoch: int) -> None:
    if not session_dir.exists() or session_dir.is_symlink():
        return
    try:
        entries = list(session_dir.iterdir())
    except OSError:
        return
    for entry in entries:
        match = _COOKIE_FILE_RE.fullmatch(entry.name)
        if not match:
            continue
        try:
            epoch_num = int(match.group(1))
        except ValueError:
            continue
        if epoch_num < keep_min_epoch:
            _secure_zero_unlink(entry)


def _persist_meta(
    session_dir: Path,
    *,
    epoch: int,
    state: str,
    connected_at: str | None,
    cookie_count: int,
    stale_reason: str | None = None,
) -> None:
    meta_path = session_dir / _META_FILENAME
    payload = {
        "epoch": int(epoch),
        "state": state,
        "connected_at": connected_at,
        "cookie_count": int(cookie_count),
        "stale_reason": stale_reason,
        "updated_at": _utc_now_iso(),
    }
    _atomic_write_bytes(meta_path, json.dumps(payload, indent=2).encode("utf-8"), mode=0o600)


def _notify_guard_session_changed() -> None:
    try:
        from .ytdlp_guard import reset_youtube_session_adaptive_state

        reset_youtube_session_adaptive_state()
    except Exception:
        pass


def bootstrap_youtube_session(session_dir: Path | None = None) -> int:
    """Initialize epoch from disk, sweep orphan temp profiles, and restore valid session state."""
    global _SESSION_EPOCH, _BOOTSTRAPPED_DIR, _STATE, _CURRENT_COOKIE_PATH
    global _COOKIE_COUNT, _CONNECTED_AT, _STALE_REASON, _ERROR_CODE, _UPDATED_AT

    base = session_dir or get_youtube_session_dir()
    sweep_orphan_temp_profiles(base)

    max_disk_epoch = 0
    if base.exists() and not base.is_symlink():
        try:
            for entry in base.iterdir():
                if entry.is_symlink():
                    continue
                match = _COOKIE_FILE_RE.fullmatch(entry.name)
                if match:
                    max_disk_epoch = max(max_disk_epoch, int(match.group(1)))
        except OSError:
            pass

    meta_data: dict[str, Any] | None = None
    meta_path = base / _META_FILENAME
    if base.exists() and not base.is_symlink() and not meta_path.is_symlink() and meta_path.is_file():
        try:
            loaded = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta_data = loaded
                meta_epoch = int(loaded.get("epoch") or 0)
                max_disk_epoch = max(max_disk_epoch, meta_epoch)
        except (OSError, ValueError, TypeError):
            meta_data = None

    with _STATE_RLOCK:
        _SESSION_EPOCH = max(_SESSION_EPOCH, max_disk_epoch)
        _BOOTSTRAPPED_DIR = base
        _STALE_FAILURES.clear()
        _ERROR_CODE = None

        restored = False
        if meta_data is not None:
            meta_epoch = int(meta_data.get("epoch") or 0)
            meta_state = str(meta_data.get("state") or "")
            if meta_state == "stale_session":
                _STATE = "stale_session"
                _CURRENT_COOKIE_PATH = None
                _COOKIE_COUNT = int(meta_data.get("cookie_count") or 0)
                _CONNECTED_AT = meta_data.get("connected_at")
                _STALE_REASON = meta_data.get("stale_reason") or "stream_bot_check"
                _UPDATED_AT = str(meta_data.get("updated_at") or _utc_now_iso())
                restored = True
            elif meta_state == "connected":
                candidate = base / f"youtube_cookies.{meta_epoch}.txt"
                valid, count = _validate_persisted_cookie_file(candidate)
                if valid:
                    _STATE = "connected"
                    _CURRENT_COOKIE_PATH = candidate
                    _COOKIE_COUNT = count
                    _CONNECTED_AT = meta_data.get("connected_at")
                    _STALE_REASON = None
                    _UPDATED_AT = str(meta_data.get("updated_at") or _utc_now_iso())
                    restored = True

        if not restored:
            _STATE = "disconnected"
            _CURRENT_COOKIE_PATH = None
            _COOKIE_COUNT = 0
            _CONNECTED_AT = None
            _STALE_REASON = None
            _UPDATED_AT = _utc_now_iso()

        current_epoch = _SESSION_EPOCH

    if base.exists() and not base.is_symlink():
        if restored:
            _cleanup_old_cookie_generations(base, keep_min_epoch=max(1, current_epoch - 1))
        else:
            # Clean up any orphaned cookie files left from an earlier disconnect under Windows lock.
            _cleanup_old_cookie_generations(base, keep_min_epoch=current_epoch + 1)

    return current_epoch


def _ensure_bootstrapped() -> None:
    base = get_youtube_session_dir()
    with _STATE_RLOCK:
        if _BOOTSTRAPPED_DIR is not None:
            return
    bootstrap_youtube_session(base)


def get_session_epoch() -> int:
    _ensure_bootstrapped()
    with _STATE_RLOCK:
        return _SESSION_EPOCH


def get_youtube_session_snapshot(*, safe_mode_blocked: bool = False) -> tuple[int, str | None]:
    """Fast RLock-only snapshot (zero await) returning ``(session_epoch, cookie_path)``."""
    _ensure_bootstrapped()
    with _STATE_RLOCK:
        epoch = _SESSION_EPOCH
        if safe_mode_blocked or _STATE != "connected" or _CURRENT_COOKIE_PATH is None:
            return epoch, None
        path = _CURRENT_COOKIE_PATH
    try:
        if path.is_symlink() or not path.is_file():
            return epoch, None
        return epoch, str(path)
    except OSError:
        return epoch, None


def save_youtube_session_cookies(
    cookies: list[dict[str, Any]],
    *,
    session_dir: Path | None = None,
) -> dict[str, Any]:
    """Validate, filter, and atomically persist epoch-versioned cookies."""
    global _SESSION_EPOCH, _STATE, _CURRENT_COOKIE_PATH, _COOKIE_COUNT
    global _CONNECTED_AT, _STALE_REASON, _ERROR_CODE, _UPDATED_AT, _BOOTSTRAPPED_DIR

    base = _ensure_secure_dir(session_dir or get_youtube_session_dir())
    _ensure_bootstrapped()
    encoded, kept_count = format_and_validate_netscape_cookies(cookies)

    with _STATE_RLOCK:
        next_epoch = _SESSION_EPOCH + 1

    target_path = base / f"youtube_cookies.{next_epoch}.txt"
    _atomic_write_bytes(target_path, encoded, mode=0o600)

    now_iso = _utc_now_iso()
    _persist_meta(
        base,
        epoch=next_epoch,
        state="connected",
        connected_at=now_iso,
        cookie_count=kept_count,
        stale_reason=None,
    )

    with _STATE_RLOCK:
        _SESSION_EPOCH = next_epoch
        _BOOTSTRAPPED_DIR = base
        _STATE = "connected"
        _CURRENT_COOKIE_PATH = target_path
        _COOKIE_COUNT = kept_count
        _CONNECTED_AT = now_iso
        _STALE_REASON = None
        _ERROR_CODE = None
        _UPDATED_AT = now_iso
        _STALE_FAILURES.clear()

    _cleanup_old_cookie_generations(base, keep_min_epoch=max(1, next_epoch - 1))
    _notify_guard_session_changed()
    return {
        "session_epoch": next_epoch,
        "cookie_count": kept_count,
        "connected_at": now_iso,
        "cookie_path": str(target_path),
    }


def record_auth_session_failure(video_id: str, error_code: str, session_epoch: int) -> bool:
    """Track distinct-video_id auth failures; transition to ``stale_session`` at >= 2 in 180s.

    Returns ``True`` if this call caused the transition to ``stale_session``.
    """
    global _SESSION_EPOCH, _STATE, _CURRENT_COOKIE_PATH, _STALE_REASON, _UPDATED_AT

    if not video_id or error_code not in STALE_TRIGGER_ERROR_CODES:
        return False

    now = time.monotonic()
    transitioned = False
    base = get_youtube_session_dir()
    meta_args: dict[str, Any] | None = None

    with _STATE_RLOCK:
        if _STATE != "connected" or session_epoch != _SESSION_EPOCH:
            return False
        expired = [vid for vid, ts in _STALE_FAILURES.items() if (now - ts) > STALE_SESSION_WINDOW_S]
        for vid in expired:
            _STALE_FAILURES.pop(vid, None)
        _STALE_FAILURES[video_id] = now
        if len(_STALE_FAILURES) >= STALE_SESSION_DISTINCT_THRESHOLD:
            _SESSION_EPOCH += 1
            _STATE = "stale_session"
            _CURRENT_COOKIE_PATH = None
            _STALE_REASON = error_code
            _UPDATED_AT = _utc_now_iso()
            _STALE_FAILURES.clear()
            transitioned = True
            meta_args = {
                "epoch": _SESSION_EPOCH,
                "state": "stale_session",
                "connected_at": _CONNECTED_AT,
                "cookie_count": _COOKIE_COUNT,
                "stale_reason": error_code,
            }

    if transitioned:
        if meta_args is not None:
            try:
                _persist_meta(base, **meta_args)
            except OSError:
                pass
        _notify_guard_session_changed()
    return transitioned


def record_auth_session_success(video_id: str, session_epoch: int) -> None:
    """Clear stale-failure record for ``video_id`` on authenticated success."""
    with _STATE_RLOCK:
        if session_epoch == _SESSION_EPOCH and video_id:
            _STALE_FAILURES.pop(video_id, None)


def _find_edge_or_chrome_channel() -> str | None:
    if sys.platform == "win32":
        edge_candidates = (
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
        )
        if any(p.is_file() for p in edge_candidates) or shutil.which("msedge"):
            return "msedge"
        chrome_candidates = (
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Google" / "Chrome" / "Application" / "chrome.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / "Google" / "Chrome" / "Application" / "chrome.exe",
        )
        if any(p.is_file() for p in chrome_candidates) or shutil.which("chrome"):
            return "chrome"
        return None
    if shutil.which("microsoft-edge") or shutil.which("msedge"):
        return "msedge"
    if shutil.which("google-chrome") or shutil.which("chrome"):
        return "chrome"
    return None


def detect_headed_browser_availability() -> tuple[bool, str | None]:
    """Detect whether a full headed browser is available for interactive YouTube login.

    Order:
    1. Playwright full Chromium headed (``_browser_exists(headless=False)`` when managed)
    2. ``msedge``
    3. ``chrome``
    4. Unavailable (``(False, None)``)
    """
    with _STATE_RLOCK:
        override = _BROWSER_DISCOVERY_OVERRIDE
    if override is not None:
        return override()

    try:
        from src.browser import provisioning as pw_prov

        if pw_prov.is_managed():
            try:
                if pw_prov._browser_exists(False):
                    return True, "chromium"
            except Exception:
                pass
        else:
            try:
                from playwright.sync_api import sync_playwright  # noqa: F401
                pw_path = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
                roots = [Path(pw_path)] if pw_path else [
                    Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright",
                    Path.home() / ".cache" / "ms-playwright",
                ]
                for root in roots:
                    if root.is_dir() and any(
                        p.is_file()
                        for p in list(root.glob("chromium-*/chrome-win*/chrome.exe"))
                        + list(root.glob("chromium-*/chrome-linux*/chrome"))
                    ):
                        return True, "chromium"
            except Exception:
                pass
    except Exception:
        pass

    channel = _find_edge_or_chrome_channel()
    if channel:
        return True, channel
    return False, None


def _build_browser_launch_candidates() -> list[tuple[str, dict[str, Any]]]:
    """Ordered launch candidates: full Playwright Chromium -> msedge -> chrome."""
    candidates: list[tuple[str, dict[str, Any]]] = []
    try:
        from src.browser import provisioning as pw_prov

        if pw_prov.is_managed():
            try:
                if pw_prov._browser_exists(False):
                    candidates.append(("chromium", {}))
            except Exception:
                pass
        else:
            candidates.append(("chromium", {}))
    except Exception:
        candidates.append(("chromium", {}))

    candidates.append(("msedge", {"channel": "msedge"}))
    candidates.append(("chrome", {"channel": "chrome"}))
    return candidates


async def _run_playwright_interactive_login(
    *,
    session_dir: Path,
    safe_mode_check: Callable[[], bool],
    cancel_event: asyncio.Event,
    timeout_s: float = CONNECT_TIMEOUT_S,
) -> list[dict[str, Any]]:
    """Launch an ephemeral headed browser, wait for YouTube login, and return cookies."""
    global _ACTIVE_BROWSER_CLOSE_CB

    with _STATE_RLOCK:
        override = _INTERACTIVE_LOGIN_OVERRIDE
    if override is not None:
        return await override(
            session_dir=session_dir,
            safe_mode_check=safe_mode_check,
            cancel_event=cancel_event,
            timeout_s=timeout_s,
        )

    from playwright.async_api import async_playwright

    _ensure_secure_dir(session_dir)
    profile_dir = Path(tempfile.mkdtemp(prefix=_TMP_PROFILE_PREFIX, dir=str(session_dir)))
    if os.name != "nt":
        try:
            os.chmod(profile_dir, 0o700)
        except OSError:
            pass

    context = None
    playwright_mgr = None
    try:
        playwright_mgr = await async_playwright().start()
        launch_error: Exception | None = None
        for mode_name, extra_kwargs in _build_browser_launch_candidates():
            try:
                context = await playwright_mgr.chromium.launch_persistent_context(
                    user_data_dir=str(profile_dir),
                    headless=False,
                    args=["--disable-blink-features=AutomationControlled"],
                    **extra_kwargs,
                )
                log.info("YouTube session browser launched (mode=%s)", mode_name)
                break
            except Exception as exc:
                launch_error = exc
                log.warning("YouTube session browser candidate %s unavailable: %s", mode_name, type(exc).__name__)
                context = None

        if context is None:
            raise RuntimeError("youtube_session_browser_unavailable") from launch_error

        async def _close_ctx() -> None:
            try:
                await context.close()
            except Exception:
                pass

        with _STATE_RLOCK:
            _ACTIVE_BROWSER_CLOSE_CB = _close_ctx

        page = context.pages[0] if context.pages else await context.new_page()
        await page.goto(_youtube_login_entry_url(), wait_until="domcontentloaded")

        cookie_origins = _youtube_cookie_origins()
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if safe_mode_check():
                raise PermissionError("safe_mode_blocked")
            if cancel_event.is_set():
                raise asyncio.CancelledError("connect_cancelled")

            try:
                cookies = await context.cookies(cookie_origins)
            except Exception as exc:
                raise RuntimeError("connect_browser_closed") from exc

            try:
                format_and_validate_netscape_cookies(cookies)
                current_url = (page.url or "").lower()
                if "youtube.com" in current_url:
                    return cookies
            except ValueError:
                pass

            try:
                await asyncio.wait_for(cancel_event.wait(), timeout=SAFE_MODE_POLL_INTERVAL_S)
            except asyncio.TimeoutError:
                pass

        raise TimeoutError("connect_timeout")
    finally:
        with _STATE_RLOCK:
            _ACTIVE_BROWSER_CLOSE_CB = None
        if context is not None:
            try:
                await context.close()
            except Exception:
                pass
        if playwright_mgr is not None:
            try:
                await playwright_mgr.stop()
            except Exception:
                pass
        _remove_tree_safe(profile_dir)


async def start_youtube_session_connect(
    *,
    safe_mode_check: Callable[[], bool],
    session_dir: Path | None = None,
    timeout_s: float = CONNECT_TIMEOUT_S,
) -> dict[str, Any]:
    """Start asynchronous interactive login (202 Accepted); raises RuntimeError on 409/503."""
    global _CONNECT_TASK, _CONNECT_CANCEL_EVENT, _STATE, _ERROR_CODE, _UPDATED_AT

    _ensure_bootstrapped()
    if safe_mode_check():
        raise PermissionError("safe_mode_blocked")

    op_lock = _get_async_op_lock()
    async with op_lock:
        with _STATE_RLOCK:
            if _STATE == "connecting" and _CONNECT_TASK is not None and not _CONNECT_TASK.done():
                raise RuntimeError("connect_already_in_progress")

        browser_ok, _browser_mode = detect_headed_browser_availability()
        if not browser_ok:
            with _STATE_RLOCK:
                _STATE = "unavailable"
                _ERROR_CODE = "youtube_session_browser_unavailable"
                _UPDATED_AT = _utc_now_iso()
            raise RuntimeError("youtube_session_browser_unavailable")

        base = session_dir or get_youtube_session_dir()
        cancel_event = asyncio.Event()

        with _STATE_RLOCK:
            started_epoch = _SESSION_EPOCH
            _STATE = "connecting"
            _ERROR_CODE = None
            _UPDATED_AT = _utc_now_iso()
            _CONNECT_CANCEL_EVENT = cancel_event

        async def _connect_worker() -> None:
            global _STATE, _ERROR_CODE, _UPDATED_AT, _CONNECT_TASK, _CONNECT_CANCEL_EVENT
            try:
                cookies = await _run_playwright_interactive_login(
                    session_dir=base,
                    safe_mode_check=safe_mode_check,
                    cancel_event=cancel_event,
                    timeout_s=timeout_s,
                )
                if safe_mode_check():
                    raise PermissionError("safe_mode_blocked")
                if cancel_event.is_set():
                    raise asyncio.CancelledError("connect_cancelled")
                with _STATE_RLOCK:
                    if _SESSION_EPOCH != started_epoch:
                        raise asyncio.CancelledError("connect_superseded_by_disconnect")
                save_youtube_session_cookies(cookies, session_dir=base)
            except asyncio.CancelledError:
                with _STATE_RLOCK:
                    if _STATE == "connecting":
                        _STATE = "connected" if _CURRENT_COOKIE_PATH is not None else "disconnected"
                        _ERROR_CODE = None
                        _UPDATED_AT = _utc_now_iso()
            except PermissionError:
                with _STATE_RLOCK:
                    _STATE = "disconnected" if _CURRENT_COOKIE_PATH is None else "connected"
                    _ERROR_CODE = "safe_mode_blocked"
                    _UPDATED_AT = _utc_now_iso()
            except TimeoutError:
                with _STATE_RLOCK:
                    _STATE = "error"
                    _ERROR_CODE = "connect_timeout"
                    _UPDATED_AT = _utc_now_iso()
            except ValueError as exc:
                with _STATE_RLOCK:
                    _STATE = "error"
                    _ERROR_CODE = str(exc) or "invalid_session"
                    _UPDATED_AT = _utc_now_iso()
            except RuntimeError as exc:
                code = str(exc) or "connect_failed"
                with _STATE_RLOCK:
                    if code == "youtube_session_browser_unavailable":
                        _STATE = "unavailable"
                    elif code == "connect_browser_closed":
                        _STATE = "connected" if _CURRENT_COOKIE_PATH is not None else "disconnected"
                    else:
                        _STATE = "error"
                    _ERROR_CODE = None if code == "connect_browser_closed" else code
                    _UPDATED_AT = _utc_now_iso()
            except Exception as exc:
                log.warning("YouTube session connect failed: %s", type(exc).__name__)
                with _STATE_RLOCK:
                    _STATE = "error"
                    _ERROR_CODE = "connect_failed"
                    _UPDATED_AT = _utc_now_iso()
            finally:
                with _STATE_RLOCK:
                    _CONNECT_TASK = None
                    _CONNECT_CANCEL_EVENT = None

        task = asyncio.create_task(_connect_worker())
        with _STATE_RLOCK:
            _CONNECT_TASK = task

    return get_youtube_session_status(
        is_loopback=True,
        desktop_host=True,
        safe_mode_blocked=safe_mode_check(),
    )


async def cancel_youtube_session_connect() -> dict[str, Any]:
    """Cancel an in-progress interactive login and close any open browser immediately."""
    global _STATE, _ERROR_CODE, _UPDATED_AT

    _ensure_bootstrapped()
    op_lock = _get_async_op_lock()
    async with op_lock:
        with _STATE_RLOCK:
            cancel_ev = _CONNECT_CANCEL_EVENT
            task = _CONNECT_TASK
            close_cb = _ACTIVE_BROWSER_CLOSE_CB

        if cancel_ev is not None:
            cancel_ev.set()
        if close_cb is not None:
            try:
                maybe_coro = close_cb()
                if asyncio.iscoroutine(maybe_coro):
                    await maybe_coro
            except Exception:
                pass
        if task is not None and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=2.0)
            except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                pass

        with _STATE_RLOCK:
            if _STATE == "connecting":
                _STATE = "connected" if _CURRENT_COOKIE_PATH is not None else "disconnected"
                _ERROR_CODE = None
                _UPDATED_AT = _utc_now_iso()

    return get_youtube_session_status(is_loopback=True, desktop_host=True, safe_mode_blocked=False)


async def disconnect_youtube_session(*, session_dir: Path | None = None) -> dict[str, Any]:
    """Disconnect local YouTube session: bump epoch, clear memory/meta first, zero-unlink files."""
    global _SESSION_EPOCH, _STATE, _CURRENT_COOKIE_PATH, _COOKIE_COUNT
    global _CONNECTED_AT, _STALE_REASON, _ERROR_CODE, _UPDATED_AT

    _ensure_bootstrapped()
    await cancel_youtube_session_connect()

    base = session_dir or get_youtube_session_dir()
    op_lock = _get_async_op_lock()
    async with op_lock:
        with _STATE_RLOCK:
            _SESSION_EPOCH += 1
            _STATE = "disconnected"
            _CURRENT_COOKIE_PATH = None
            _COOKIE_COUNT = 0
            _CONNECTED_AT = None
            _STALE_REASON = None
            _ERROR_CODE = None
            _UPDATED_AT = _utc_now_iso()
            _STALE_FAILURES.clear()

        meta_path = base / _META_FILENAME
        try:
            if not meta_path.is_symlink() and meta_path.exists():
                meta_path.unlink(missing_ok=True)
        except OSError:
            pass

        if base.exists() and not base.is_symlink():
            try:
                for entry in list(base.iterdir()):
                    if _COOKIE_FILE_RE.fullmatch(entry.name) and not entry.is_symlink():
                        _secure_zero_unlink(entry)
            except OSError:
                pass

    _notify_guard_session_changed()
    return get_youtube_session_status(is_loopback=True, desktop_host=True, safe_mode_blocked=False)


async def shutdown_youtube_session() -> None:
    """FastAPI shutdown hook: cancel active interactive login and close any open Playwright browser."""
    try:
        await cancel_youtube_session_connect()
    except Exception:
        pass


def get_youtube_session_status(
    *,
    is_loopback: bool,
    desktop_host: bool,
    safe_mode_blocked: bool,
) -> dict[str, Any]:
    """Build the canonical ``GET /api/music/youtube/session/status`` JSON payload."""
    _ensure_bootstrapped()
    browser_ok, browser_mode = detect_headed_browser_availability()

    js_runtime: str | None = None
    js_runtime_ok = False
    try:
        from .ytdlp_guard import get_js_runtime_health

        health = get_js_runtime_health()
        js_runtime = health.get("runtime")
        js_runtime_ok = bool(health.get("ok"))
    except Exception:
        pass

    with _STATE_RLOCK:
        raw_state = _STATE
        epoch = _SESSION_EPOCH
        cookie_count = _COOKIE_COUNT
        connected_at = _CONNECTED_AT
        stale_reason = _STALE_REASON
        error_code = _ERROR_CODE
        updated_at = _UPDATED_AT

    can_connect = bool(is_loopback and desktop_host and not safe_mode_blocked and browser_ok)
    effective_state = raw_state
    effective_error = error_code

    if not is_loopback or not desktop_host:
        effective_state = "unavailable"
        effective_error = "desktop_host_required"
    elif safe_mode_blocked and raw_state in {"disconnected", "unavailable"}:
        effective_state = "unavailable"
        effective_error = "safe_mode_blocked"
    elif not browser_ok and raw_state == "disconnected":
        effective_state = "unavailable"
        effective_error = "youtube_session_browser_unavailable"

    return {
        "state": effective_state,
        "available": bool(desktop_host and browser_ok),
        "enabled": True,
        "connected": bool(raw_state == "connected" and not safe_mode_blocked),
        "connecting": bool(raw_state == "connecting"),
        "can_connect": can_connect,
        "is_loopback": bool(is_loopback),
        "platform_scope": "desktop_host" if desktop_host else "lan_client",
        "safe_mode_blocked": bool(safe_mode_blocked),
        "browser_available": bool(browser_ok),
        "browser_mode": browser_mode,
        "session_epoch": int(epoch),
        "cookie_count": int(cookie_count if raw_state in {"connected", "stale_session"} else 0),
        "connected_at": connected_at if raw_state in {"connected", "stale_session"} else None,
        "stale_reason": stale_reason if raw_state == "stale_session" else None,
        "error_code": effective_error,
        "js_runtime": js_runtime,
        "js_runtime_ok": js_runtime_ok,
        "updated_at": updated_at,
        "anonymous_default": True,
    }


def reset_youtube_session_state_for_tests(*, session_dir: Path | None = None) -> None:
    """Deterministic reset of all in-memory session state (called by ``tests/conftest.py``)."""
    global _SESSION_EPOCH, _BOOTSTRAPPED_DIR, _STATE, _CURRENT_COOKIE_PATH
    global _COOKIE_COUNT, _CONNECTED_AT, _STALE_REASON, _ERROR_CODE, _UPDATED_AT
    global _CONNECT_TASK, _CONNECT_CANCEL_EVENT, _ACTIVE_BROWSER_CLOSE_CB
    global _BROWSER_DISCOVERY_OVERRIDE, _INTERACTIVE_LOGIN_OVERRIDE, _SESSION_DIR_OVERRIDE

    with _STATE_RLOCK:
        _SESSION_DIR_OVERRIDE = Path(session_dir) if session_dir is not None else None
        _SESSION_EPOCH = 0
        _BOOTSTRAPPED_DIR = None
        _STATE = "disconnected"
        _CURRENT_COOKIE_PATH = None
        _COOKIE_COUNT = 0
        _CONNECTED_AT = None
        _STALE_REASON = None
        _ERROR_CODE = None
        _UPDATED_AT = _utc_now_iso()
        _STALE_FAILURES.clear()
        _CONNECT_TASK = None
        _CONNECT_CANCEL_EVENT = None
        _ACTIVE_BROWSER_CLOSE_CB = None
        _BROWSER_DISCOVERY_OVERRIDE = None
        _INTERACTIVE_LOGIN_OVERRIDE = None
