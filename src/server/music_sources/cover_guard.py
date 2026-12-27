"""Front cover validation and anti-video-thumbnail gate using Pillow.

Rejects known video thumbnail hosts, non-square aspect ratios, low-resolution
images, and disguised letterboxed/pillarboxed video thumbnails without causing
false positives on legitimate dark/black album covers.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
import ipaddress
import re
from typing import Iterable
from urllib.parse import urlsplit

from PIL import Image, ImageOps, ImageStat, UnidentifiedImageError

MAX_INPUT_BYTES = 8 * 1024 * 1024
MAX_EMBEDDED_BYTES = int(1.5 * 1024 * 1024)
MIN_DIMENSION = 300
MAX_STORED_DIMENSION = 1200
MAX_ASPECT_DEVIATION = 0.08
BORDER_BAND_RATIO = 0.10
DARK_MEAN_THRESHOLD = 12.0
DARK_STD_THRESHOLD = 5.0
CENTER_CONTRAST_THRESHOLD = 25.0

BLOCKED_THUMBNAIL_HOSTS = frozenset({
    "i.ytimg.com",
    "img.youtube.com",
    "i9.ytimg.com",
})

TRUSTED_COVER_HOSTS = frozenset({
    "coverartarchive.org",
    "archive.org",
    "ia800100.us.archive.org",
    "is1-ssl.mzstatic.com",
    "is2-ssl.mzstatic.com",
    "is3-ssl.mzstatic.com",
    "is4-ssl.mzstatic.com",
    "is5-ssl.mzstatic.com",
    "lh3.googleusercontent.com",
    "yt3.ggpht.com",
    "yt3.googleusercontent.com",
    "i.scdn.co",
    "mosaic.scdn.co",
    "lineup-images.scdn.co",
    "seeded-session-images.scdn.co",
    "newjams-images.scdn.co",
    "t.scdn.co",
})

_ARCHIVE_SUBDOMAIN_RE = re.compile(r"^[a-z0-9-]+\.(?:us\.)?archive\.org$")
_MZSTATIC_SUBDOMAIN_RE = re.compile(r"^is\d-ssl\.mzstatic\.com$")
_SPOTIFYCDN_SUBDOMAIN_RE = re.compile(r"^[a-z0-9-]+\.spotifycdn\.com$")


class CoverRejectedError(ValueError):
    """Raised when an image fails the anti-thumbnail or quality gate."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class ValidatedCover:
    image_bytes: bytes
    mime_type: str
    width: int
    height: int
    sha256: str
    approved_manual_crop: bool = False


def is_blocked_thumbnail_url(url: str | None) -> bool:
    if not url:
        return False
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return True
    host = (parts.hostname or "").lower()
    if host in BLOCKED_THUMBNAIL_HOSTS:
        return True
    if host.endswith(".ytimg.com") and "/vi/" in parts.path:
        return True
    return False


def is_trusted_cover_host(host: str) -> bool:
    host = host.lower().strip(".")
    return (
        host in TRUSTED_COVER_HOSTS
        or bool(_ARCHIVE_SUBDOMAIN_RE.fullmatch(host))
        or bool(_MZSTATIC_SUBDOMAIN_RE.fullmatch(host))
        or bool(_SPOTIFYCDN_SUBDOMAIN_RE.fullmatch(host))
    )


def validate_cover_url(
    url: str,
    *,
    allow_hosts: Iterable[str] | None = None,
    require_trusted_host: bool = True,
    allow_manual_crop: bool = False,
) -> str:
    """Validate remote cover URL against SSRF, non-HTTPS, and blocked video thumbnail hosts."""
    cleaned = (url or "").strip()
    try:
        parts = urlsplit(cleaned)
    except ValueError:
        raise CoverRejectedError("unsafe_url", "Malformed cover URL") from None

    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise CoverRejectedError("unsafe_url", "Cover URL must be plain HTTPS without credentials")

    host = parts.hostname.lower()
    if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".local"):
        raise CoverRejectedError("unsafe_url", "Loopback or local cover URLs are forbidden")

    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise CoverRejectedError("unsafe_url", "Private or non-routable IP addresses are forbidden")
    except ValueError:
        pass

    if not allow_manual_crop and is_blocked_thumbnail_url(cleaned):
        raise CoverRejectedError("video_thumbnail_host", "Video thumbnail URLs cannot be used as album cover art")

    if allow_hosts is not None:
        allowed = {h.lower() for h in allow_hosts}
        if host not in allowed:
            raise CoverRejectedError("unsafe_url", f"Cover host '{host}' is not in the allowlist")
    elif require_trusted_host and not is_trusted_cover_host(host):
        raise CoverRejectedError("unsafe_url", f"Cover host '{host}' is not a trusted cover provider")

    return cleaned


def _band_is_uniform_black(gray_image: Image.Image, box: tuple[int, int, int, int]) -> bool:
    stat = ImageStat.Stat(gray_image.crop(box))
    return stat.mean[0] < DARK_MEAN_THRESHOLD and stat.stddev[0] < DARK_STD_THRESHOLD


def _detect_letterbox_or_pillarbox(image: Image.Image) -> str | None:
    """Detect disguised 16:9 letterbox/pillarbox bars without rejecting solid-dark covers.

    A legitimate dark cover (e.g. black background on all four edges) has low luminance
    on BOTH opposing pairs. A disguised video thumbnail has uniform black bars on ONE
    opposing pair (top+bottom OR left+right) while the center has real luminance and
    the perpendicular pair is NOT uniform black.
    """
    gray = image.convert("L")
    w, h = gray.size
    bw = max(1, int(round(w * BORDER_BAND_RATIO)))
    bh = max(1, int(round(h * BORDER_BAND_RATIO)))

    top_black = _band_is_uniform_black(gray, (0, 0, w, bh))
    bottom_black = _band_is_uniform_black(gray, (0, h - bh, w, h))
    left_black = _band_is_uniform_black(gray, (0, 0, bw, h))
    right_black = _band_is_uniform_black(gray, (w - bw, 0, w, h))

    center_box = (int(w * 0.2), int(h * 0.2), int(w * 0.8), int(h * 0.8))
    center_mean = ImageStat.Stat(gray.crop(center_box)).mean[0]
    if center_mean < CENTER_CONTRAST_THRESHOLD:
        return None

    if top_black and bottom_black and not (left_black and right_black):
        return "letterbox_detected"
    if left_black and right_black and not (top_black and bottom_black):
        return "pillarbox_detected"
    return None


def _encode_within_limit(image: Image.Image, prefer_png: bool) -> tuple[bytes, str]:
    if prefer_png:
        buf = BytesIO()
        image.save(buf, format="PNG", optimize=True)
        raw = buf.getvalue()
        if len(raw) <= MAX_EMBEDDED_BYTES:
            return raw, "image/png"

    rgb = image.convert("RGB")
    for quality in (90, 85, 78, 70):
        buf = BytesIO()
        rgb.save(buf, format="JPEG", quality=quality, optimize=True)
        raw = buf.getvalue()
        if len(raw) <= MAX_EMBEDDED_BYTES:
            return raw, "image/jpeg"

    raise CoverRejectedError("file_too_large", "Cover image exceeds the 1.5 MB embedded size limit")


def validate_cover_bytes(
    data: bytes,
    *,
    source_url: str | None = None,
    allow_manual_crop: bool = False,
) -> ValidatedCover:
    """Run the 4-stage anti-thumbnail gate and normalize valid front cover art."""
    if not data or len(data) > MAX_INPUT_BYTES:
        raise CoverRejectedError("file_too_large", "Cover payload is empty or exceeds size limit")

    if not allow_manual_crop and is_blocked_thumbnail_url(source_url):
        raise CoverRejectedError("video_thumbnail_host", "Video thumbnail URLs are rejected as album covers")

    try:
        with Image.open(BytesIO(data)) as opened:
            fmt = (opened.format or "").upper()
            if fmt not in {"JPEG", "PNG", "WEBP"}:
                raise CoverRejectedError("unsupported_format", f"Unsupported image format: {fmt or 'unknown'}")
            image = ImageOps.exif_transpose(opened)
            image.load()
    except CoverRejectedError:
        raise
    except (UnidentifiedImageError, OSError, ValueError):
        raise CoverRejectedError("invalid_image", "Image bytes could not be decoded") from None

    w, h = image.size
    if min(w, h) < MIN_DIMENSION:
        raise CoverRejectedError(
            "resolution_too_low",
            f"Cover resolution {w}x{h} is below minimum {MIN_DIMENSION}x{MIN_DIMENSION}",
        )

    aspect = w / h
    cropped = False
    if abs(aspect - 1.0) > MAX_ASPECT_DEVIATION:
        if not allow_manual_crop:
            raise CoverRejectedError(
                "aspect_ratio_invalid",
                f"Cover aspect ratio {aspect:.2f} is not square (expected 1:1 +/- {MAX_ASPECT_DEVIATION:.2f})",
            )
        side = min(w, h)
        left = (w - side) // 2
        top = (h - side) // 2
        image = image.crop((left, top, left + side, top + side))
        cropped = True

    if not allow_manual_crop:
        bar_issue = _detect_letterbox_or_pillarbox(image)
        if bar_issue is not None:
            raise CoverRejectedError(bar_issue, "Disguised letterboxed/pillarboxed video thumbnail detected")

    if max(image.size) > MAX_STORED_DIMENSION:
        image.thumbnail((MAX_STORED_DIMENSION, MAX_STORED_DIMENSION), Image.Resampling.LANCZOS)

    prefer_png = fmt == "PNG"
    encoded, mime_type = _encode_within_limit(image, prefer_png=prefer_png)
    final_w, final_h = image.size
    return ValidatedCover(
        image_bytes=encoded,
        mime_type=mime_type,
        width=final_w,
        height=final_h,
        sha256=sha256(encoded).hexdigest(),
        approved_manual_crop=cropped,
    )
