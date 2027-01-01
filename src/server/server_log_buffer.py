"""Local-only server log buffering, secret redaction, Safe Mode gating, and SSE streaming.

Phase 1 observability stack for ImageX (100% local, zero cloud dependencies).
"""

from __future__ import annotations

import asyncio
import collections
from datetime import datetime, timezone
import faulthandler
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import threading
from typing import Any, AsyncIterator, Iterable, Optional, TextIO

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

try:
    from src.core.runtime_paths import get_app_base_dir
except ImportError:  # pragma: no cover
    def get_app_base_dir() -> Path:
        return Path.cwd()

try:
    from .content_safety_service import (
        get_content_safety_service,
        register_global_state_change_hook,
    )
except ImportError:  # pragma: no cover
    get_content_safety_service = None  # type: ignore[assignment]
    register_global_state_change_hook = None  # type: ignore[assignment]

RING_BUFFER_CAPACITY = 1000
RING_BUFFER_MAX_LINE_CHARS = 2048
LOG_FILE_MAX_BYTES = 5 * 1024 * 1024
LOG_FILE_BACKUP_COUNT = 3
SSE_QUEUE_MAXSIZE = 256
SSE_KEEPALIVE_SECONDS = 15.0
DEFAULT_LOG_FORMAT = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "testclient"})
NO_STORE_HEADERS = {"Cache-Control": "no-store"}

_STRUCTURED_TAG_RE = re.compile(r"\[(NOTIF-WATCH|WATCH-FETCH|STREAM-ERR|DATE-CACHE|LOOP-STALL|CRASH-LOG)\]")

_COOKIE_HEADER_RE = re.compile(
    r"""(?i)(['"]?(?:set-cookie|cookie)['"]?\s*[:=]\s*)"""
    r"""(?:(['"])([^'"\r\n]+)\2|((?:[^\s;,'"\r\n]+=[^\s;,'"\r\n]+(?:\s*;\s*[^\s;,'"\r\n]+(?:=[^\s;,'"\r\n]+)?)*|[^\s;,'"\r\n]+)))"""
)
_AUTH_HEADER_RE = re.compile(
    r"""(?i)(['"]?(?:authorization|x-api-key|client-id)['"]?\s*[:=]\s*)"""
    r"""(?:(['"])([^'"\r\n]+)\2|((?:(?:bearer|basic|token|client-id)\s+)?[^\s,'"\r\n}\]]+))"""
)
_BEARER_RE = re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9\-._~+/]+=*")
_SENSITIVE_QUERY_PARAM_RE = re.compile(
    r"(?i)(?<![A-Za-z0-9_-])"
    r"(token|auth|sig|signature|expires|key|apikey|api_key|access_token|"
    r"refresh_token|id_token|client_secret|jwt|password|passwd|secret|"
    r"session|sessionid|sid|phpsessid|x-amz-signature|x-amz-security-token|"
    r"x-goog-signature)"
    r"=([^&\s\"'#}\]]+)"
)
_BARE_HOST_RE = re.compile(
    r"(?i)\b(?:host|domain|origin)=([a-z0-9.-]+\.[a-z]{2,})\b"
)
_LOGS_ACCESS_RE = re.compile(
    r'"(?:GET|HEAD|OPTIONS)\s+/api/logs(?:/|\?|\s)'
)

_URL_RE = re.compile(r"https?://[^\s\"'<>)\]]+", re.IGNORECASE)
_STATUS_CODE_RE = re.compile(
    r"\b(?:status(?:_code)?\s*[:=]\s*|HTTP(?:/\d\.\d)?\s+)([1-5]\d{2})\b",
    re.IGNORECASE,
)

_NSFW_CLASSIFICATION_VALUES = frozenset(
    {"nsfw", "adult", "explicit", "restricted", "blocked", "unsafe"}
)
_SAFE_MODE_PLACEHOLDER = "[REDACTED: safe_mode]"


def _redact_header_match(match: re.Match[str]) -> str:
    quote = match.group(2) or ""
    return f"{match.group(1)}{quote}[REDACTED]{quote}"


def scrub_secrets(text: str) -> str:
    """Scrub auth headers, cookies, Bearer tokens, and sensitive query params."""
    if not text:
        return text
    out = _COOKIE_HEADER_RE.sub(_redact_header_match, text)
    out = _AUTH_HEADER_RE.sub(_redact_header_match, out)
    out = _BEARER_RE.sub(r"\1[REDACTED]", out)
    out = _SENSITIVE_QUERY_PARAM_RE.sub(r"\1=[REDACTED]", out)
    return out


def truncate_line(text: str, max_chars: int = RING_BUFFER_MAX_LINE_CHARS) -> str:
    """Truncate a single log line cleanly to max_chars."""
    if len(text) <= max_chars:
        return text
    suffix = "...[truncated]"
    if max_chars <= len(suffix):
        return text[:max_chars]
    return text[: max_chars - len(suffix)] + suffix


def extract_tag(message: str) -> str:
    """Extract structured ImageX log tag or return empty string."""
    match = _STRUCTURED_TAG_RE.search(message)
    return match.group(1) if match else ""


def _is_nsfw_classification(result: Any) -> bool:
    if isinstance(result, bool):
        return result
    if hasattr(result, "is_nsfw"):
        return bool(getattr(result, "is_nsfw"))
    if isinstance(result, str):
        return result.strip().lower() in _NSFW_CLASSIFICATION_VALUES
    if isinstance(result, dict):
        for key in ("is_nsfw", "nsfw", "blocked", "is_blocked", "restricted"):
            if result.get(key) is True:
                return True
        for key in ("classification", "category", "label", "risk", "verdict"):
            val = result.get(key)
            if isinstance(val, str) and val.strip().lower() in _NSFW_CLASSIFICATION_VALUES:
                return True
    return False


def _get_safety_service() -> Any:
    if get_content_safety_service is None:
        return None
    try:
        return get_content_safety_service()
    except Exception:
        return None


def is_safe_mode_locked() -> bool:
    svc = _get_safety_service()
    if svc is None:
        return False
    try:
        return bool(svc.is_enabled())
    except Exception:
        return False


def _message_matches_nsfw(message: str, safety_svc: Any) -> bool:
    if safety_svc is None:
        return False
    urls = _URL_RE.findall(message)
    bare_hosts = _BARE_HOST_RE.findall(message)
    if hasattr(safety_svc, "classify_url"):
        candidates = list(urls) + [f"https://{h}" for h in bare_hosts]
        for url in candidates:
            try:
                if _is_nsfw_classification(safety_svc.classify_url(url)):
                    return True
            except Exception:
                continue
    if hasattr(safety_svc, "classify_text"):
        try:
            if _is_nsfw_classification(safety_svc.classify_text(message)):
                return True
        except Exception:
            pass
    return False


def redact_message_for_safe_mode(message: str, safety_svc: Any = None) -> str:
    """Redact NSFW-matched line content while keeping non-sensitive status codes."""
    if not _message_matches_nsfw(message, safety_svc):
        return message
    tag_match = _STRUCTURED_TAG_RE.search(message)
    tag_prefix = f"[{tag_match.group(1)}] " if tag_match else ""
    status_match = _STATUS_CODE_RE.search(message)
    status_suffix = f" (status={status_match.group(1)})" if status_match else ""
    return f"{tag_prefix}{_SAFE_MODE_PLACEHOLDER}{status_suffix}"


def apply_safe_mode_to_entry(entry: dict[str, Any], locked: bool) -> dict[str, Any]:
    if not locked:
        return entry
    svc = _get_safety_service()
    redacted_msg = redact_message_for_safe_mode(entry.get("message", ""), svc)
    if redacted_msg == entry.get("message", ""):
        return entry
    out = dict(entry)
    out["message"] = redacted_msg
    out["safeModeRedacted"] = True
    return out


class RedactingLogFilter(logging.Filter):
    """Scrubs secrets/tokens in-place before disk or ring buffer handlers run."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except Exception:
            rendered = str(record.msg)
        scrubbed = scrub_secrets(rendered)
        record.msg = scrubbed
        record.args = None
        if getattr(record, "exc_text", None):
            record.exc_text = scrub_secrets(record.exc_text)
        return True


class RedactingFormatter(logging.Formatter):
    """Formatter that scrubs secrets from the full rendered record including exc_info/stack_info."""

    def format(self, record: logging.LogRecord) -> str:
        return scrub_secrets(super().format(record))


def _enqueue_drop_oldest(queue: asyncio.Queue[dict[str, Any]], item: dict[str, Any]) -> None:
    if queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        queue.put_nowait(item)
    except asyncio.QueueFull:
        pass


class RingBufferLogHandler(logging.Handler):
    """Thread-safe ring buffer handler with non-blocking SSE fan-out."""

    def __init__(
        self,
        capacity: int = RING_BUFFER_CAPACITY,
        max_line_chars: int = RING_BUFFER_MAX_LINE_CHARS,
    ) -> None:
        super().__init__()
        self.capacity = capacity
        self.max_line_chars = max_line_chars
        self._buffer: collections.deque[dict[str, Any]] = collections.deque(maxlen=capacity)
        self._lock = threading.Lock()
        self._seq: int = 0
        self._sub_lock = threading.Lock()
        self._next_sub_id: int = 1
        self._subscribers: dict[
            int, tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]
        ] = {}
        self._reentrant = threading.local()

    def _should_ignore(self, message: str) -> bool:
        return bool(_LOGS_ACCESS_RE.search(message) or "/api/logs/stream" in message)

    def emit(self, record: logging.LogRecord) -> None:
        if getattr(self._reentrant, "active", False):
            return
        self._reentrant.active = True
        try:
            message = self.format(record) if self.formatter else record.getMessage()
            if self._should_ignore(message):
                return
            scrubbed = scrub_secrets(message)
            truncated = truncate_line(scrubbed, self.max_line_chars)
            tag = extract_tag(truncated)
            ts = datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat()

            with self._lock:
                self._seq += 1
                entry = {
                    "seq": self._seq,
                    "ts": ts,
                    "level": record.levelname,
                    "logger": record.name,
                    "tag": tag,
                    "message": truncated,
                }
                self._buffer.append(entry)

            self._broadcast({"event": "log", "data": entry})
        except Exception:
            self.handleError(record)
        finally:
            self._reentrant.active = False

    def broadcast_safe_mode_sync(self, locked: Optional[bool] = None) -> None:
        if locked is None:
            locked = is_safe_mode_locked()
        with self._lock:
            latest_seq = self._seq
        self._broadcast(
            {
                "event": "safe_mode_sync",
                "data": {"safeModeLocked": bool(locked), "latestSeq": latest_seq},
            }
        )

    def _broadcast(self, payload: dict[str, Any]) -> None:
        with self._sub_lock:
            items = list(self._subscribers.items())
        stale_ids: list[int] = []
        for sub_id, (loop, queue) in items:
            if loop.is_closed():
                stale_ids.append(sub_id)
                continue
            try:
                loop.call_soon_threadsafe(_enqueue_drop_oldest, queue, payload)
            except RuntimeError:
                stale_ids.append(sub_id)
        if stale_ids:
            with self._sub_lock:
                for sub_id in stale_ids:
                    self._subscribers.pop(sub_id, None)

    def subscribe(
        self, loop: asyncio.AbstractEventLoop, maxsize: int = SSE_QUEUE_MAXSIZE
    ) -> tuple[int, asyncio.Queue[dict[str, Any]]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=maxsize)
        with self._sub_lock:
            sub_id = self._next_sub_id
            self._next_sub_id += 1
            self._subscribers[sub_id] = (loop, queue)
        return sub_id, queue

    def unsubscribe(self, sub_id: int) -> None:
        with self._sub_lock:
            self._subscribers.pop(sub_id, None)

    def snapshot(self) -> tuple[list[dict[str, Any]], int, int]:
        with self._lock:
            entries = list(self._buffer)
            latest_seq = self._seq
            oldest_seq = entries[0]["seq"] if entries else 0
            return entries, oldest_seq, latest_seq

    @property
    def latest_seq(self) -> int:
        with self._lock:
            return self._seq

    def query(
        self,
        *,
        limit: int = 300,
        level: str = "",
        logger_name: str = "",
        tag: str = "",
        q: str = "",
        since_seq: Optional[int] = None,
        safe_mode_locked: Optional[bool] = None,
    ) -> dict[str, Any]:
        locked = is_safe_mode_locked() if safe_mode_locked is None else bool(safe_mode_locked)
        entries, oldest_seq, latest_seq = self.snapshot()
        buffer_size = len(entries)

        level_u = level.strip().upper()
        logger_l = logger_name.strip().lower()
        tag_u = tag.strip().upper()
        q_l = q.strip().lower()
        clamped_limit = max(1, min(int(limit), self.capacity))

        filtered: list[dict[str, Any]] = []
        for entry in entries:
            if since_seq is not None and entry["seq"] <= since_seq:
                continue
            if level_u and entry["level"].upper() != level_u:
                continue
            if logger_l and logger_l not in entry["logger"].lower():
                continue
            if tag_u and entry["tag"].upper() != tag_u:
                continue
            effective = apply_safe_mode_to_entry(entry, locked)
            if q_l and q_l not in effective["message"].lower():
                continue
            filtered.append(effective)

        if len(filtered) > clamped_limit:
            filtered = filtered[-clamped_limit:]

        return {
            "items": filtered,
            "latestSeq": latest_seq,
            "oldestSeq": oldest_seq,
            "bufferSize": buffer_size,
            "bufferCapacity": self.capacity,
            "safeModeLocked": locked,
        }


CRASH_LOG_MAX_BYTES = 5 * 1024 * 1024

_crash_fh: Optional[TextIO] = None
_crash_log_path: Optional[Path] = None
_crash_fh_lock = threading.Lock()  # Leaf lock: never call logger.* while holding this lock.


def get_default_log_path() -> Path:
    return get_app_base_dir() / "data" / "logs" / "imagex_server.log"


def get_default_crash_log_path() -> Path:
    return get_app_base_dir() / "data" / "logs" / "imagex_crash.log"


def setup_crash_logging(
    crash_path: Optional[Path] = None,
    *,
    max_bytes: int = CRASH_LOG_MAX_BYTES,
) -> Optional[Path]:
    """Open/rotate imagex_crash.log and enable faulthandler across all threads.

    Logs OSError strictly outside _crash_fh_lock to preserve the leaf-lock invariant.
    """
    global _crash_fh, _crash_log_path
    target = crash_path or get_default_crash_log_path()
    open_err: Optional[OSError] = None

    with _crash_fh_lock:
        if _crash_fh is not None and not _crash_fh.closed:
            return _crash_log_path
        fh: Optional[TextIO] = None
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists() and target.stat().st_size > max_bytes:
                backup = target.with_name(target.name + ".1")
                os.replace(target, backup)
            fh = open(target, "a", encoding="utf-8")
            faulthandler.enable(file=fh, all_threads=True)
            _crash_fh = fh
            _crash_log_path = target
            return _crash_log_path
        except OSError as exc:
            if fh is not None and not fh.closed:
                try:
                    fh.close()
                except OSError:
                    pass
            open_err = exc

    if open_err is not None:
        logging.getLogger(__name__).warning(
            "[CRASH-LOG] failed_to_open_or_rotate err=%s", open_err
        )
    return None


def dump_crash_traceback(*, header: Optional[str] = None) -> bool:
    """Dump all-thread tracebacks to the active crash log file."""
    with _crash_fh_lock:
        if _crash_fh is None or _crash_fh.closed:
            return False
        try:
            ts = datetime.now(timezone.utc).isoformat()
            if header:
                _crash_fh.write(f"\n=== [CRASH-LOG] {ts} {header} ===\n")
            else:
                _crash_fh.write(f"\n=== [CRASH-LOG] {ts} ===\n")
            faulthandler.dump_traceback(file=_crash_fh, all_threads=True)
            _crash_fh.flush()
            return True
        except (OSError, ValueError):
            return False


def close_crash_log() -> None:
    """Disable faulthandler and flush/close the crash log handle."""
    global _crash_fh, _crash_log_path
    with _crash_fh_lock:
        try:
            faulthandler.disable()
        except Exception:
            pass
        fh = _crash_fh
        _crash_fh = None
        _crash_log_path = None
        if fh is not None:
            try:
                if not fh.closed:
                    fh.flush()
            except (OSError, ValueError):
                pass
            try:
                if not fh.closed:
                    fh.close()
            except (OSError, ValueError):
                pass


def create_rotating_file_handler(
    log_path: Optional[Path] = None,
    formatter: Optional[logging.Formatter] = None,
) -> Optional[RotatingFileHandler]:
    target = log_path or get_default_log_path()
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if not os.access(target.parent, os.W_OK):
            return None
        handler = RotatingFileHandler(
            filename=str(target),
            maxBytes=LOG_FILE_MAX_BYTES,
            backupCount=LOG_FILE_BACKUP_COUNT,
            encoding="utf-8",
            delay=True,
        )
        handler.setFormatter(formatter or RedactingFormatter(DEFAULT_LOG_FORMAT))
        handler.addFilter(RedactingLogFilter())
        return handler
    except OSError:
        return None


_ring_handler: Optional[RingBufferLogHandler] = None
_file_handler: Optional[RotatingFileHandler] = None
_log_file_path: Optional[Path] = None
_hook_registered: bool = False
_setup_lock = threading.Lock()


def get_ring_buffer_handler() -> RingBufferLogHandler:
    global _ring_handler
    if _ring_handler is None:
        _ring_handler = RingBufferLogHandler()
        _ring_handler.setFormatter(RedactingFormatter("%(message)s"))
        _ring_handler.addFilter(RedactingLogFilter())
    return _ring_handler


def setup_server_logging(
    root_logger: Optional[logging.Logger] = None,
    log_path: Optional[Path] = None,
) -> RingBufferLogHandler:
    global _file_handler, _log_file_path, _hook_registered
    logger = root_logger or logging.getLogger()

    with _setup_lock:
        ring = get_ring_buffer_handler()

        for existing in logger.handlers:
            if not any(isinstance(f, RedactingLogFilter) for f in existing.filters):
                existing.addFilter(RedactingLogFilter())

        if ring not in logger.handlers:
            logger.addHandler(ring)

        target_path = log_path or get_default_log_path()
        _log_file_path = target_path
        if _file_handler is None:
            fh = create_rotating_file_handler(target_path)
            if fh is not None:
                logger.addHandler(fh)
                _file_handler = fh
            else:
                logger.warning("RotatingFileHandler disabled: unable to write to %s", target_path)

        if not _hook_registered and register_global_state_change_hook is not None:
            def _on_safe_mode_change(*_args: Any, **_kwargs: Any) -> None:
                ring.broadcast_safe_mode_sync()

            try:
                register_global_state_change_hook(_on_safe_mode_change)
                _hook_registered = True
            except Exception:
                logger.warning("Failed to register Safe Mode log sync hook")

    crash_path = target_path.with_name("imagex_crash.log") if log_path is not None else None
    setup_crash_logging(crash_path)
    return ring


def _require_loopback(request: Request) -> None:
    client_host = request.client.host if request.client else ""
    if client_host not in LOOPBACK_HOSTS:
        raise HTTPException(
            status_code=403,
            detail="Forbidden: server logs are restricted to loopback access.",
            headers=NO_STORE_HEADERS,
        )


def _parse_since_seq(request: Request, since_seq: Optional[int]) -> Optional[int]:
    if since_seq is not None:
        return since_seq
    last_event_id = request.headers.get("last-event-id", "").strip()
    if last_event_id:
        try:
            return int(last_event_id)
        except ValueError:
            return None
    return None


def _format_sse(event: str, data: dict[str, Any], event_id: Optional[int] = None) -> str:
    lines: list[str] = []
    if event_id is not None:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event}")
    lines.append(f"data: {json.dumps(data, ensure_ascii=False)}")
    return "\n".join(lines) + "\n\n"


def _iter_export_lines(
    ring: RingBufferLogHandler,
    log_path: Optional[Path],
    locked: bool,
) -> Iterable[bytes]:
    svc = _get_safety_service() if locked else None
    target = log_path or get_default_log_path()
    if target.is_file():
        try:
            with target.open("r", encoding="utf-8", errors="replace") as fh:
                for raw_line in fh:
                    scrubbed = scrub_secrets(raw_line.rstrip("\r\n"))
                    if locked:
                        scrubbed = redact_message_for_safe_mode(scrubbed, svc)
                    yield (scrubbed + "\n").encode("utf-8")
            return
        except OSError:
            pass

    entries, _oldest, _latest = ring.snapshot()
    for entry in entries:
        effective = apply_safe_mode_to_entry(entry, locked)
        tag_part = f" [{effective['tag']}]" if effective["tag"] else ""
        line = (
            f"{effective['ts']} [{effective['level']}] {effective['logger']}:{tag_part} "
            f"{effective['message']}\n"
        )
        yield line.encode("utf-8")


def create_logs_router(
    ring_handler: Optional[RingBufferLogHandler] = None,
    log_path: Optional[Path] = None,
) -> APIRouter:
    router = APIRouter()

    def _get_ring() -> RingBufferLogHandler:
        return ring_handler if ring_handler is not None else get_ring_buffer_handler()

    @router.get("/api/logs")
    async def get_logs(
        request: Request,
        limit: int = Query(default=300, ge=1, le=RING_BUFFER_CAPACITY),
        level: str = Query(default=""),
        logger: str = Query(default=""),
        tag: str = Query(default=""),
        q: str = Query(default=""),
        since_seq: Optional[int] = Query(default=None),
    ) -> JSONResponse:
        _require_loopback(request)
        payload = _get_ring().query(
            limit=limit,
            level=level,
            logger_name=logger,
            tag=tag,
            q=q,
            since_seq=since_seq,
        )
        return JSONResponse(content=payload, headers=NO_STORE_HEADERS)

    @router.get("/api/logs/stream")
    async def stream_logs(
        request: Request,
        since_seq: Optional[int] = Query(default=None),
    ) -> StreamingResponse:
        _require_loopback(request)
        ring = _get_ring()
        requested_since = _parse_since_seq(request, since_seq)
        loop = asyncio.get_running_loop()
        sub_id, queue = ring.subscribe(loop)

        async def event_generator() -> AsyncIterator[str]:
            try:
                entries, oldest_seq, latest_seq = ring.snapshot()
                last_sent_seq = requested_since if requested_since is not None else latest_seq

                if (
                    requested_since is not None
                    and oldest_seq > 0
                    and requested_since < oldest_seq - 1
                ):
                    yield _format_sse(
                        "gap_detected",
                        {
                            "requestedSinceSeq": requested_since,
                            "oldestSeq": oldest_seq,
                            "latestSeq": latest_seq,
                        },
                    )

                if requested_since is not None:
                    locked = is_safe_mode_locked()
                    for entry in entries:
                        if entry["seq"] > requested_since:
                            effective = apply_safe_mode_to_entry(entry, locked)
                            yield _format_sse("log", effective, event_id=effective["seq"])
                            last_sent_seq = max(last_sent_seq, entry["seq"])

                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        payload = await asyncio.wait_for(
                            queue.get(), timeout=SSE_KEEPALIVE_SECONDS
                        )
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
                        continue

                    event_type = payload.get("event")
                    data = payload.get("data", {})
                    if event_type == "log":
                        seq = int(data.get("seq", 0))
                        if seq <= last_sent_seq:
                            continue
                        last_sent_seq = seq
                        effective = apply_safe_mode_to_entry(data, is_safe_mode_locked())
                        yield _format_sse("log", effective, event_id=seq)
                    elif event_type == "safe_mode_sync":
                        yield _format_sse("safe_mode_sync", data)
            finally:
                ring.unsubscribe(sub_id)

        headers = {
            **NO_STORE_HEADERS,
            "Content-Type": "text/event-stream",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
        return StreamingResponse(event_generator(), headers=headers, media_type="text/event-stream")

    @router.get("/api/logs/export")
    async def export_logs(request: Request) -> StreamingResponse:
        _require_loopback(request)
        ring = _get_ring()
        locked = is_safe_mode_locked()
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        filename = f"imagex_server_{timestamp}.log"
        headers = {
            **NO_STORE_HEADERS,
            "Content-Disposition": f'attachment; filename="{filename}"',
        }
        return StreamingResponse(
            _iter_export_lines(ring, log_path or _log_file_path, locked),
            media_type="text/plain; charset=utf-8",
            headers=headers,
        )

    return router


__all__ = [
    "RING_BUFFER_CAPACITY",
    "RING_BUFFER_MAX_LINE_CHARS",
    "RedactingLogFilter",
    "RingBufferLogHandler",
    "apply_safe_mode_to_entry",
    "create_logs_router",
    "create_rotating_file_handler",
    "extract_tag",
    "get_ring_buffer_handler",
    "redact_message_for_safe_mode",
    "scrub_secrets",
    "setup_server_logging",
]
