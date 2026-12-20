"""Ephemeral session-scoped server logger with 24-hour TTL pruning and redaction.

Why this exists:
- Packaged Windows `IMAGEX.exe` builds run with `console=False` and discard
  `stdout`/`stderr` to `os.devnull`, making runtime/offline failures impossible to inspect.
- To avoid hoarding data or leaking secrets across sessions, logs live ONLY for the
  current session (deleted on clean shutdown and truncated on next startup if leftover
  from a crash), stay capped at 2 MiB, and prune any entry older than 24 hours even
  when the app stays running continuously.
"""

from __future__ import annotations

import atexit
import logging
import os
import re
import threading
import time
from collections import deque
from pathlib import Path
from typing import Optional

MAX_SESSION_LOG_BYTES = 2 * 1024 * 1024  # 2 MiB hard cap
SESSION_LOG_TTL_SECONDS = 24 * 60 * 60   # 24 hours
PRUNE_INTERVAL_SECONDS = 15 * 60         # prune at most every 15 min on writes
SESSION_LOG_FILENAME = "session_server.log"

_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(/api/music/media/catalog/)[^\s?\"']+"), r"\1[redacted]"),
    (re.compile(r"([?&](?:token|key|api_key|sig|signature|auth|password|lan_token)=)[^&\s\"']+", re.I), r"\1[redacted]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]+", re.I), r"\1[redacted]"),
    (re.compile(r"(X-ImageX-Token[\"']?\s*[:=]\s*[\"']?)[^\s\"',}]+", re.I), r"\1[redacted]"),
)

_LOCK = threading.RLock()
_ACTIVE_HANDLER: Optional["EphemeralSessionLogHandler"] = None
_ACTIVE_PATH: Optional[Path] = None
_ATEXIT_REGISTERED = False


def redact_sensitive_text(text: str) -> str:
    out = text
    for pattern, repl in _REDACT_PATTERNS:
        out = pattern.sub(repl, out)
    return out


class EphemeralSessionLogHandler(logging.Handler):
    """Thread-safe ephemeral file handler with 24h TTL pruning, byte cap, and secret redaction."""

    def __init__(
        self,
        log_path: Path,
        *,
        max_bytes: int = MAX_SESSION_LOG_BYTES,
        ttl_seconds: float = SESSION_LOG_TTL_SECONDS,
        clock=time.time,
    ) -> None:
        super().__init__(level=logging.INFO)
        self.log_path = Path(log_path)
        self.max_bytes = max(4096, int(max_bytes))
        self.ttl_seconds = max(1.0, float(ttl_seconds))
        self._clock = clock
        self._lock = threading.RLock()
        self._entries: deque[tuple[float, str]] = deque()
        self._total_bytes = 0
        self._last_prune = self._clock()
        self.setFormatter(
            logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")
        )
        self._reset_file()

    def _reset_file(self) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            self.log_path.write_text("", encoding="utf-8")
        except OSError:
            pass

    def _prune_unlocked(self, now: float) -> bool:
        cutoff = now - self.ttl_seconds
        changed = False
        while self._entries and self._entries[0][0] < cutoff:
            _, old_line = self._entries.popleft()
            self._total_bytes -= len(old_line.encode("utf-8", errors="replace"))
            changed = True
        while self._entries and self._total_bytes > self.max_bytes:
            _, old_line = self._entries.popleft()
            self._total_bytes -= len(old_line.encode("utf-8", errors="replace"))
            changed = True
        self._last_prune = now
        return changed

    def _rewrite_unlocked(self) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.log_path.with_suffix(".log.tmp")
            payload = "".join(line for _, line in self._entries)
            tmp.write_text(payload, encoding="utf-8")
            os.replace(tmp, self.log_path)
        except OSError:
            pass

    def emit(self, record: logging.LogRecord) -> None:
        try:
            raw = self.format(record)
            line = redact_sensitive_text(raw) + "\n"
            encoded = line.encode("utf-8", errors="replace")
            if len(encoded) > self.max_bytes:
                line = line[: max(256, self.max_bytes // 2)] + "...[truncated]\n"
                encoded = line.encode("utf-8", errors="replace")
            now = float(self._clock())
            with self._lock:
                self._entries.append((now, line))
                self._total_bytes += len(encoded)
                needs_rewrite = (
                    (now - self._last_prune >= min(PRUNE_INTERVAL_SECONDS, self.ttl_seconds))
                    or self._total_bytes > self.max_bytes
                )
                if needs_rewrite and self._prune_unlocked(now):
                    self._rewrite_unlocked()
                else:
                    try:
                        self.log_path.parent.mkdir(parents=True, exist_ok=True)
                        with open(self.log_path, "a", encoding="utf-8") as fh:
                            fh.write(line)
                    except OSError:
                        pass
        except Exception:
            self.handleError(record)

    def prune_now(self) -> int:
        """Manually prune entries older than TTL or beyond byte cap; returns removed count."""
        with self._lock:
            before = len(self._entries)
            if self._prune_unlocked(float(self._clock())):
                self._rewrite_unlocked()
            return before - len(self._entries)

    def clear_and_delete(self) -> None:
        """Clear in-memory entries and delete the ephemeral session file."""
        with self._lock:
            self._entries.clear()
            self._total_bytes = 0
            for p in (self.log_path, self.log_path.with_suffix(".log.tmp")):
                try:
                    if p.exists():
                        p.unlink()
                except OSError:
                    pass

    def close(self) -> None:
        try:
            self.clear_and_delete()
        finally:
            super().close()


def install_session_log_handler(data_dir: Path, *, level: int = logging.INFO) -> Optional[Path]:
    """Attach the ephemeral session log handler to the root and uvicorn loggers."""
    global _ACTIVE_HANDLER, _ACTIVE_PATH, _ATEXIT_REGISTERED
    with _LOCK:
        target = Path(data_dir) / SESSION_LOG_FILENAME
        if _ACTIVE_HANDLER is not None and _ACTIVE_PATH == target:
            return _ACTIVE_PATH
        if _ACTIVE_HANDLER is not None:
            shutdown_session_log_handler()
        try:
            handler = EphemeralSessionLogHandler(target)
        except OSError:
            return None
        handler.setLevel(level)
        root = logging.getLogger()
        root.addHandler(handler)
        for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "agent_server", "imagex.music.stream"):
            lg = logging.getLogger(name)
            if handler not in lg.handlers and not lg.propagate:
                lg.addHandler(handler)
        _ACTIVE_HANDLER = handler
        _ACTIVE_PATH = target
        if not _ATEXIT_REGISTERED:
            atexit.register(shutdown_session_log_handler)
            _ATEXIT_REGISTERED = True
        return target


def shutdown_session_log_handler() -> None:
    """Detach the ephemeral session log handler and delete the session log file."""
    global _ACTIVE_HANDLER, _ACTIVE_PATH
    with _LOCK:
        handler = _ACTIVE_HANDLER
        _ACTIVE_HANDLER = None
        _ACTIVE_PATH = None
    if handler is None:
        return
    root = logging.getLogger()
    root.removeHandler(handler)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "agent_server", "imagex.music.stream"):
        logging.getLogger(name).removeHandler(handler)
    handler.close()


def prune_session_log() -> int:
    with _LOCK:
        handler = _ACTIVE_HANDLER
    return handler.prune_now() if handler is not None else 0
