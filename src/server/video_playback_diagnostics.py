"""Safe diagnostics for stream resolution; never return exception text or URLs."""

import asyncio
import socket
import httpcore
import httpx


_RATE_LIMIT_MARKERS = ("http error 429", "too many requests", "rate limit", "rate-limit")
_UNAVAILABLE_MARKERS = (
    "http error 404",
    "http error 410",
    "video has been deleted",
    "has been removed",
    "no longer available",
    "unable to extract hash",
    "video is unavailable",
    "private video",
)


def resolution_failure(exc: BaseException) -> dict:
    """Classify only evidence available from the exception chain."""
    seen = set()
    pending = [exc]
    classified_code = None
    while pending:
        current = pending.pop()
        if not isinstance(current, BaseException) or id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, (TimeoutError, asyncio.TimeoutError, socket.timeout,
                                httpx.TimeoutException, httpcore.TimeoutException)):
            return {"stage": "resolution", "code": "resolution_timeout"}
        msg_low = str(current).lower()
        if classified_code is None:
            if any(marker in msg_low for marker in _RATE_LIMIT_MARKERS):
                classified_code = "rate_limited"
            elif any(marker in msg_low for marker in _UNAVAILABLE_MARKERS):
                classified_code = "source_unavailable"
        for name in ("__cause__", "__context__", "cause", "reason"):
            child = getattr(current, name, None)
            if isinstance(child, BaseException):
                pending.append(child)
        exc_info = getattr(current, 'exc_info', None)
        if isinstance(exc_info, tuple) and len(exc_info) > 1 and isinstance(exc_info[1], BaseException):
            pending.append(exc_info[1])
    return {"stage": "resolution", "code": classified_code or "extraction_failed"}
