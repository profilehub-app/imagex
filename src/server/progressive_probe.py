"""Bounded verification of ambiguous progressive media."""
from __future__ import annotations

import ipaddress
import os
from urllib.parse import urlsplit

import httpx

from .content_safety_service import SafeModeBlockedError, get_content_safety_service
from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport

_LIMIT = 256 * 1024


def _has_mp4_video(data: bytes) -> bool:
    if len(data) < 16 or data[4:8] != b"ftyp":
        return False
    # Walk actual container boxes; arbitrary bytes in media data are not evidence.
    def boxes(start: int, end: int, path: tuple[bytes, ...]) -> bool:
        while start + 8 <= end:
            size = int.from_bytes(data[start:start + 4], "big")
            kind = data[start + 4:start + 8]
            header = 8
            if size == 1:
                if start + 16 > end:
                    return False
                size = int.from_bytes(data[start + 8:start + 16], "big")
                header = 16
            elif size == 0:
                size = end - start
            if size < header or start + size > end:
                return False
            body = start + header
            if path == (b"moov", b"trak", b"mdia") and kind == b"hdlr":
                if body + 12 <= start + size and data[body + 8:body + 12] == b"vide":
                    return True
            expected = (b"moov", b"trak", b"mdia")
            if len(path) < len(expected) and kind == expected[len(path)]:
                if boxes(body, start + size, (*path, kind)):
                    return True
            start += size
        return False

    return boxes(0, len(data), ())


async def probe_progressive_mp4(url: str, referer: str) -> bool:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        return False
    allow_loopback = False
    if os.environ.get("IMAGEX_TEST_ALLOW_LOCALHOST") == "1":
        try:
            allow_loopback = ipaddress.ip_address(parts.hostname).is_loopback
        except ValueError:
            pass
    if not allow_loopback and (parts.scheme != "https" or parts.port not in (None, 443)):
        return False
    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    headers = {"Range": f"bytes=0-{_LIMIT - 1}", "Referer": referer, "Accept-Encoding": "identity"}
    try:
        transport = None if allow_loopback else PublicHTTPSHttpxTransport()
        async with httpx.AsyncClient(transport=transport, timeout=5, follow_redirects=not allow_loopback, trust_env=False) as client:
            async with client.stream("GET", url, headers=headers) as response:
                if response.status_code not in (200, 206):
                    return False
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    chunks.extend(chunk[:_LIMIT - len(chunks)])
                    if len(chunks) >= _LIMIT:
                        break
        safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
        return _has_mp4_video(bytes(chunks))
    except SafeModeBlockedError:
        raise
    except Exception:
        return False
