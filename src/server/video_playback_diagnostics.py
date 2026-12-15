"""Safe diagnostics for stream resolution; never return exception text or URLs."""

import asyncio
import html as _html
import re
import socket
from typing import Any, Dict, Optional

import httpcore
import httpx


_RATE_LIMIT_MARKERS = ("http error 429", "too many requests", "rate limit", "rate-limit")
_UNAVAILABLE_MARKERS = (
    "http error 404",
    "http error 410",
    "404 not found",
    "video not found",
    "video has been deleted",
    "video has been removed",
    "this video is no longer available",
    "this video was deleted",
    "has been removed",
    "no longer available",
    "video is unavailable",
    "private video",
    "removed by the uploader",
    "removed due to",
    "file has been removed",
    "deletedfile",
    "hdpnotfound",
)

# High-specificity removed-video phrases safe to match in visible HTTP-200 HTML body text
# (after stripping <script>, <style>, <noscript>, <template>, <nav>, <footer> and HTML tags).
_HTML_HIGH_SPECIFICITY_UNAVAILABLE_MARKERS = (
    "this video has been deleted",
    "this video has been removed",
    "video has been deleted",
    "video has been removed",
    "this video is no longer available",
    "video is no longer available",
    "this video was deleted",
    "deletedfile",
    "hdpnotfound",
)

# Generic phrases that must ONLY match inside <title>, <h1>, or <h2> headings (never arbitrary
# body/nav/script text) on HTTP-200 HTML pages.
_HTML_HEADING_UNAVAILABLE_MARKERS = (
    "video not found",
    "404 not found",
    "this is a private video",
    "this video is private",
    "video is unavailable",
    "removed due to",
    "removed by the uploader",
    "file has been removed",
)

_STRIP_NON_CONTENT_RE = re.compile(
    r"<(script|style|noscript|template|nav|footer)\b[^>]*>.*?</\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
_HEADING_TITLE_RE = re.compile(
    r"<(title|h1|h2)\b[^>]*>(.*?)</\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")


def _extract_visible_html_texts(html_text: str) -> tuple[str, str]:
    """Return (heading_text_low, visible_body_text_low) with non-content blocks and tags stripped."""
    cleaned = _STRIP_NON_CONTENT_RE.sub(" ", html_text)
    heading_parts = []
    for match in _HEADING_TITLE_RE.finditer(cleaned):
        raw_inner = _HTML_TAG_RE.sub(" ", match.group(2))
        norm_inner = _WHITESPACE_RE.sub(" ", _html.unescape(raw_inner)).strip().lower()
        if norm_inner:
            heading_parts.append(norm_inner)
    heading_text = " | ".join(heading_parts)
    visible_raw = _HTML_TAG_RE.sub(" ", cleaned)
    visible_text = _WHITESPACE_RE.sub(" ", _html.unescape(visible_raw)).strip().lower()
    return heading_text, visible_text


class SourceVideoUnavailableError(Exception):
    """Raised when a canonical source video is confirmed permanently deleted, removed, or unavailable."""

    def __init__(
        self,
        reason: str = "Source video is unavailable",
        *,
        status_code: Optional[int] = None,
        source_url: str = "",
    ) -> None:
        super().__init__(reason)
        self.status_code: Optional[int] = status_code
        self.reason: str = str(reason or "Source video is unavailable")
        self.source_url: str = str(source_url or "")


def classify_source_failure(
    exc: Optional[BaseException] = None,
    status_code: Optional[int] = None,
    html_text: Optional[str] = None,
    xhr_payload: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Classify a source video resolution failure into permanent vs transient diagnostics.

    Returns:
        {"stage": "resolution", "code": str, "permanent": bool, "http_status": Optional[int], "reason": str}

    Only verified permanent removal signals (canonical watch page HTTP 404/410,
    embed XHR ``available: false``, or canonical removed/deleted/private/unavailable
    signals in exception chains or sanitized watch-page HTML) return ``permanent=True`` with
    ``code="source_unavailable"``. Timeouts, connection errors, HTTP 429, and 5xx
    always return ``permanent=False``.
    """
    if isinstance(xhr_payload, dict) and xhr_payload.get("available") is False:
        return {
            "stage": "resolution",
            "code": "source_unavailable",
            "permanent": True,
            "http_status": status_code,
            "reason": "Source embed reported video unavailable",
        }

    if status_code in (404, 410):
        return {
            "stage": "resolution",
            "code": "source_unavailable",
            "permanent": True,
            "http_status": int(status_code),
            "reason": f"Canonical watch page returned HTTP {int(status_code)}",
        }
    if status_code == 429:
        return {
            "stage": "resolution",
            "code": "rate_limited",
            "permanent": False,
            "http_status": 429,
            "reason": "Rate limited (HTTP 429)",
        }
    if status_code is not None and status_code >= 500:
        return {
            "stage": "resolution",
            "code": "extraction_failed",
            "permanent": False,
            "http_status": int(status_code),
            "reason": f"Transient upstream error (HTTP {int(status_code)})",
        }

    if exc is not None:
        seen = set()
        pending = [exc]
        classified_code: Optional[str] = None
        classified_permanent = False
        classified_status: Optional[int] = status_code
        classified_reason = "Extraction failed"
        while pending:
            current = pending.pop()
            if not isinstance(current, BaseException) or id(current) in seen:
                continue
            seen.add(id(current))
            if isinstance(current, SourceVideoUnavailableError):
                return {
                    "stage": "resolution",
                    "code": "source_unavailable",
                    "permanent": True,
                    "http_status": current.status_code if current.status_code is not None else status_code,
                    "reason": current.reason or "Source video is unavailable",
                }
            if isinstance(
                current,
                (
                    TimeoutError,
                    asyncio.TimeoutError,
                    socket.timeout,
                    httpx.TimeoutException,
                    httpcore.TimeoutException,
                ),
            ):
                return {
                    "stage": "resolution",
                    "code": "resolution_timeout",
                    "permanent": False,
                    "http_status": status_code,
                    "reason": "Resolution timed out",
                }
            if isinstance(current, (httpx.ConnectError, httpx.NetworkError, httpcore.NetworkError, ConnectionError)):
                if classified_code is None:
                    classified_code = "extraction_failed"
                    classified_permanent = False
                    classified_reason = "Transient network error"
            msg_low = str(current).lower()
            if classified_code is None:
                if any(marker in msg_low for marker in _RATE_LIMIT_MARKERS):
                    classified_code = "rate_limited"
                    classified_permanent = False
                    classified_status = status_code or 429
                    classified_reason = "Rate limited by source"
                elif any(marker in msg_low for marker in _UNAVAILABLE_MARKERS):
                    classified_code = "source_unavailable"
                    classified_permanent = True
                    if "http error 404" in msg_low or "404 not found" in msg_low:
                        classified_status = status_code or 404
                    elif "http error 410" in msg_low:
                        classified_status = status_code or 410
                    classified_reason = "Video removed or unavailable on source"
            for name in ("__cause__", "__context__", "cause", "reason"):
                child = getattr(current, name, None)
                if isinstance(child, BaseException):
                    pending.append(child)
            exc_info = getattr(current, "exc_info", None)
            if isinstance(exc_info, tuple) and len(exc_info) > 1 and isinstance(exc_info[1], BaseException):
                pending.append(exc_info[1])
        if classified_code is not None:
            return {
                "stage": "resolution",
                "code": classified_code,
                "permanent": classified_permanent,
                "http_status": classified_status,
                "reason": classified_reason,
            }

    if isinstance(html_text, str) and html_text:
        heading_text, visible_text = _extract_visible_html_texts(html_text)
        if heading_text:
            for marker in (*_HTML_HIGH_SPECIFICITY_UNAVAILABLE_MARKERS, *_HTML_HEADING_UNAVAILABLE_MARKERS):
                if marker in heading_text:
                    inferred_status = status_code
                    if inferred_status is None and "404" in marker:
                        inferred_status = 404
                    return {
                        "stage": "resolution",
                        "code": "source_unavailable",
                        "permanent": True,
                        "http_status": inferred_status,
                        "reason": f"Watch page heading indicates removed/unavailable video ({marker})",
                    }
        if visible_text:
            for marker in _HTML_HIGH_SPECIFICITY_UNAVAILABLE_MARKERS:
                if marker in visible_text:
                    return {
                        "stage": "resolution",
                        "code": "source_unavailable",
                        "permanent": True,
                        "http_status": status_code,
                        "reason": f"Watch page indicates removed/unavailable video ({marker})",
                    }

    return {
        "stage": "resolution",
        "code": "extraction_failed",
        "permanent": False,
        "http_status": status_code,
        "reason": "Extraction failed",
    }


def resolution_failure(exc: BaseException) -> dict:
    """Classify only evidence available from the exception chain."""
    diag = classify_source_failure(exc=exc)
    return {"stage": diag["stage"], "code": diag["code"]}
