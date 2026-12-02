"""Unit tests for Stage S1 anti-thumbnail and front cover validation gate."""
from io import BytesIO

from PIL import Image, ImageDraw
import pytest

from src.server.music_sources.cover_guard import (
    CoverRejectedError,
    is_blocked_thumbnail_url,
    validate_cover_bytes,
    validate_cover_url,
)


def _encode(img: Image.Image, fmt: str = "JPEG") -> bytes:
    buf = BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def test_blocks_youtube_video_thumbnail_hosts():
    assert is_blocked_thumbnail_url("https://i.ytimg.com/vi/abc12345678/hqdefault.jpg")
    assert is_blocked_thumbnail_url("https://img.youtube.com/vi/abc12345678/maxresdefault.jpg")
    assert is_blocked_thumbnail_url("https://i9.ytimg.com/vi/abc12345678/sddefault.jpg")
    assert not is_blocked_thumbnail_url("https://coverartarchive.org/release/abc/front-1200")


def test_validate_cover_url_blocks_ssrf_http_and_thumbnails():
    assert validate_cover_url("https://coverartarchive.org/release/123/front-1200")

    for bad_url in (
        "http://coverartarchive.org/release/123/front-1200",
        "https://127.0.0.1/cover.jpg",
        "https://localhost/cover.jpg",
        "https://192.168.1.10/cover.jpg",
        "https://user:pass@coverartarchive.org/release/123/front-1200",
        "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        "https://untrusted-example.com/cover.jpg",
    ):
        with pytest.raises(CoverRejectedError):
            validate_cover_url(bad_url)


def test_accepts_valid_square_cover_600x600():
    img = Image.new("RGB", (600, 600), (180, 120, 60))
    draw = ImageDraw.Draw(img)
    draw.rectangle((100, 100, 500, 500), fill=(240, 210, 150))
    validated = validate_cover_bytes(_encode(img, "JPEG"))
    assert validated.width == 600
    assert validated.height == 600
    assert validated.mime_type == "image/jpeg"
    assert len(validated.sha256) == 64
    assert validated.approved_manual_crop is False


def test_rejects_16_9_and_4_3_video_aspect_ratios():
    img_16_9 = Image.new("RGB", (1280, 720), (120, 140, 160))
    with pytest.raises(CoverRejectedError) as exc_16_9:
        validate_cover_bytes(_encode(img_16_9))
    assert exc_16_9.value.reason == "aspect_ratio_invalid"

    img_4_3 = Image.new("RGB", (800, 600), (120, 140, 160))
    with pytest.raises(CoverRejectedError) as exc_4_3:
        validate_cover_bytes(_encode(img_4_3))
    assert exc_4_3.value.reason == "aspect_ratio_invalid"


def test_rejects_low_resolution_image():
    small = Image.new("RGB", (250, 250), (200, 100, 50))
    with pytest.raises(CoverRejectedError) as exc:
        validate_cover_bytes(_encode(small))
    assert exc.value.reason == "resolution_too_low"


def test_rejects_square_image_with_letterbox_bars():
    # 600x600 disguised 16:9 thumbnail: black bars top/bottom, bright center touching left/right
    img = Image.new("RGB", (600, 600), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 120, 600, 480), fill=(210, 180, 120))
    with pytest.raises(CoverRejectedError) as exc:
        validate_cover_bytes(_encode(img, "PNG"))
    assert exc.value.reason == "letterbox_detected"


def test_rejects_square_image_with_pillarbox_bars():
    img = Image.new("RGB", (600, 600), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle((120, 0, 480, 600), fill=(210, 180, 120))
    with pytest.raises(CoverRejectedError) as exc:
        validate_cover_bytes(_encode(img, "PNG"))
    assert exc.value.reason == "pillarbox_detected"


def test_accepts_legitimate_dark_or_black_album_cover_without_false_positive():
    # Legitimate dark album cover (e.g. black background on all 4 edges with central emblem)
    img = Image.new("RGB", (600, 600), (4, 4, 4))
    draw = ImageDraw.Draw(img)
    draw.ellipse((200, 200, 400, 400), fill=(220, 220, 220))
    validated = validate_cover_bytes(_encode(img, "PNG"))
    assert validated.width == 600
    assert validated.height == 600


def test_manual_crop_allows_rectangular_user_upload():
    rect = Image.new("RGB", (1000, 600), (90, 150, 200))
    validated = validate_cover_bytes(_encode(rect, "JPEG"), allow_manual_crop=True)
    assert validated.width == 600
    assert validated.height == 600
    assert validated.approved_manual_crop is True


def test_rejects_blocked_source_url_unless_manual_crop():
    img = Image.new("RGB", (600, 600), (150, 100, 80))
    raw = _encode(img)
    with pytest.raises(CoverRejectedError) as exc:
        validate_cover_bytes(raw, source_url="https://i.ytimg.com/vi/abc12345678/hqdefault.jpg")
    assert exc.value.reason == "video_thumbnail_host"

    validated = validate_cover_bytes(
        raw,
        source_url="https://i.ytimg.com/vi/abc12345678/hqdefault.jpg",
        allow_manual_crop=True,
    )
    assert validated.width == 600
