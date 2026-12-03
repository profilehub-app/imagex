"""Native metadata & front-cover embedding and in-place re-tagging via Mutagen (Stage S2).

Supports MP3 (ID3 v2.3 + APIC), M4A (MP4 atoms + covr + ISRC), Ogg Opus / Vorbis
(Vorbis Comments + METADATA_BLOCK_PICTURE), and FLAC without re-encoding audio streams.
"""
from __future__ import annotations

import base64
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, ID3NoHeaderError, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TSRC, TYER, USLT
from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis

from ..music_metadata_models import normalize_isrc


def detect_audio_format(audio_path: Path, format_hint: str | None = None) -> str:
    """Identify audio container by hint, suffix, or file header magic bytes."""
    if format_hint:
        hint = format_hint.lower().lstrip(".")
        if hint == "m4b":
            return "m4a"
        if hint in {"mp3", "m4a", "opus", "ogg", "flac"}:
            return hint
    ext = audio_path.suffix.lower().lstrip(".")
    if ext == "m4b":
        return "m4a"
    if ext in {"mp3", "m4a", "opus", "ogg", "flac"}:
        return ext
    with audio_path.open("rb") as f:
        header = f.read(64)
    if header.startswith(b"fLaC"):
        return "flac"
    if header.startswith(b"OggS"):
        return "opus" if b"OpusHead" in header else "ogg"
    if len(header) >= 12 and header[4:8] == b"ftyp":
        return "m4a"
    if header.startswith(b"ID3") or (len(header) >= 2 and header[0] == 0xFF and (header[1] & 0xE0) == 0xE0):
        return "mp3"
    raise ValueError("Unsupported audio container for tagging")


def _extract_year(tags: dict[str, Any]) -> str | None:
    if tags.get("year"):
        return str(tags["year"]).strip()[:4]
    if tags.get("release_year"):
        return str(tags["release_year"]).strip()[:4]
    date_val = str(tags.get("release_date") or "").strip()
    if len(date_val) >= 4 and date_val[:4].isdigit():
        return date_val[:4]
    return None


def _validated_isrc(tags: dict[str, Any]) -> str | None:
    raw = tags.get("isrc")
    if not raw:
        return None
    try:
        return normalize_isrc(str(raw))
    except ValueError:
        return None


def _build_flac_picture(cover_bytes: bytes, cover_mime: str) -> Picture:
    pic = Picture()
    pic.type = 3  # Front Cover
    pic.mime = cover_mime
    pic.desc = "Front Cover"
    with Image.open(BytesIO(cover_bytes)) as img:
        pic.width, pic.height = img.size
    pic.depth = 24
    pic.data = cover_bytes
    return pic


def _tag_mp3(audio_path: Path, tags: dict[str, Any], cover_bytes: bytes | None, cover_mime: str | None) -> None:
    try:
        id3 = ID3(str(audio_path))
    except ID3NoHeaderError:
        id3 = ID3()

    def _set_text(frame_id: str, frame_cls, value: str | None) -> None:
        if value:
            id3.delall(frame_id)
            id3.add(frame_cls(encoding=3, text=[value]))

    _set_text("TIT2", TIT2, str(tags["title"]).strip() if tags.get("title") else None)
    _set_text("TPE1", TPE1, str(tags["artist"]).strip() if tags.get("artist") else None)
    _set_text("TPE2", TPE2, str(tags["album_artist"]).strip() if tags.get("album_artist") else None)
    _set_text("TALB", TALB, str(tags["album"]).strip() if tags.get("album") else None)
    _set_text("TCON", TCON, str(tags["genre"]).strip() if tags.get("genre") else None)

    if tags.get("track_number"):
        trck = f"{int(tags['track_number'])}/{int(tags['total_tracks'])}" if tags.get("total_tracks") else str(int(tags["track_number"]))
        _set_text("TRCK", TRCK, trck)
    if tags.get("disc_number"):
        tpos = f"{int(tags['disc_number'])}/{int(tags['total_discs'])}" if tags.get("total_discs") else str(int(tags["disc_number"]))
        _set_text("TPOS", TPOS, tpos)

    year = _extract_year(tags)
    if year:
        _set_text("TYER", TYER, year)
        _set_text("TDRC", TDRC, str(tags.get("release_date") or year).strip())

    isrc = _validated_isrc(tags)
    if isrc:
        _set_text("TSRC", TSRC, isrc)

    if tags.get("lyrics"):
        id3.delall("USLT")
        id3.add(USLT(encoding=3, lang="eng", desc="", text=str(tags["lyrics"])))

    if cover_bytes and cover_mime:
        id3.delall("APIC")
        id3.add(APIC(encoding=3, mime=cover_mime, type=3, desc="Front Cover", data=cover_bytes))

    id3.save(str(audio_path), v2_version=3)


def _tag_m4a(audio_path: Path, tags: dict[str, Any], cover_bytes: bytes | None, cover_mime: str | None) -> None:
    mp4 = MP4(str(audio_path))
    if mp4.tags is None:
        mp4.add_tags()

    if tags.get("title"):
        mp4.tags["\xa9nam"] = [str(tags["title"]).strip()]
    if tags.get("artist"):
        mp4.tags["\xa9ART"] = [str(tags["artist"]).strip()]
    if tags.get("album_artist"):
        mp4.tags["aART"] = [str(tags["album_artist"]).strip()]
    if tags.get("album"):
        mp4.tags["\xa9alb"] = [str(tags["album"]).strip()]
    if tags.get("genre"):
        mp4.tags["\xa9gen"] = [str(tags["genre"]).strip()]
    if tags.get("lyrics"):
        mp4.tags["\xa9lyr"] = [str(tags["lyrics"])]

    if tags.get("track_number"):
        mp4.tags["trkn"] = [(int(tags["track_number"]), int(tags.get("total_tracks") or 0))]
    if tags.get("disc_number"):
        mp4.tags["disk"] = [(int(tags["disc_number"]), int(tags.get("total_discs") or 0))]

    date_val = str(tags.get("release_date") or _extract_year(tags) or "").strip()
    if date_val:
        mp4.tags["\xa9day"] = [date_val]

    isrc = _validated_isrc(tags)
    if isrc:
        mp4.tags["----:com.apple.iTunes:ISRC"] = [MP4FreeForm(isrc.encode("utf-8"))]

    if cover_bytes and cover_mime:
        img_fmt = MP4Cover.FORMAT_PNG if cover_mime == "image/png" else MP4Cover.FORMAT_JPEG
        mp4.tags["covr"] = [MP4Cover(cover_bytes, imageformat=img_fmt)]

    mp4.save()


def _tag_vorbis_comments(audio_obj: Any, tags: dict[str, Any], cover_bytes: bytes | None, cover_mime: str | None, *, is_flac: bool = False) -> None:
    mapping = {
        "TITLE": tags.get("title"),
        "ARTIST": tags.get("artist"),
        "ALBUMARTIST": tags.get("album_artist"),
        "ALBUM": tags.get("album"),
        "GENRE": tags.get("genre"),
        "LYRICS": tags.get("lyrics"),
    }
    for key, val in mapping.items():
        if val:
            audio_obj[key] = [str(val).strip()] if key != "LYRICS" else [str(val)]

    if tags.get("track_number"):
        audio_obj["TRACKNUMBER"] = [str(int(tags["track_number"]))]
    if tags.get("total_tracks"):
        audio_obj["TRACKTOTAL"] = [str(int(tags["total_tracks"]))]
    if tags.get("disc_number"):
        audio_obj["DISCNUMBER"] = [str(int(tags["disc_number"]))]
    if tags.get("total_discs"):
        audio_obj["DISCTOTAL"] = [str(int(tags["total_discs"]))]

    date_val = str(tags.get("release_date") or _extract_year(tags) or "").strip()
    if date_val:
        audio_obj["DATE"] = [date_val]

    isrc = _validated_isrc(tags)
    if isrc:
        audio_obj["ISRC"] = [isrc]

    if cover_bytes and cover_mime:
        pic = _build_flac_picture(cover_bytes, cover_mime)
        if is_flac:
            audio_obj.clear_pictures()
            audio_obj.add_picture(pic)
        else:
            audio_obj["METADATA_BLOCK_PICTURE"] = [base64.b64encode(pic.write()).decode("ascii")]

    audio_obj.save()


def embed_tags_and_cover(
    audio_path: Path,
    tags: dict[str, Any],
    *,
    cover_bytes: bytes | None = None,
    cover_mime: str | None = None,
    format_hint: str | None = None,
) -> str:
    """Embed metadata and front cover art in-place without re-encoding the audio stream."""
    fmt = detect_audio_format(audio_path, format_hint=format_hint)
    if fmt == "mp3":
        _tag_mp3(audio_path, tags, cover_bytes, cover_mime)
    elif fmt == "m4a":
        _tag_m4a(audio_path, tags, cover_bytes, cover_mime)
    elif fmt == "opus":
        _tag_vorbis_comments(OggOpus(str(audio_path)), tags, cover_bytes, cover_mime, is_flac=False)
    elif fmt == "ogg":
        _tag_vorbis_comments(OggVorbis(str(audio_path)), tags, cover_bytes, cover_mime, is_flac=False)
    elif fmt == "flac":
        _tag_vorbis_comments(FLAC(str(audio_path)), tags, cover_bytes, cover_mime, is_flac=True)
    else:
        raise ValueError(f"Unsupported format: {fmt}")
    return fmt


def read_embedded_tags(audio_path: Path, *, format_hint: str | None = None) -> dict[str, Any]:
    """Read back normalized embedded metadata and cover summary for verification."""
    fmt = detect_audio_format(audio_path, format_hint=format_hint)
    result: dict[str, Any] = {"format": fmt, "has_cover": False, "cover_mime": None, "cover_bytes": 0}

    if fmt == "mp3":
        id3 = ID3(str(audio_path))
        def _first(key: str) -> str | None:
            frame = id3.get(key)
            return str(frame.text[0]) if frame and getattr(frame, "text", None) else None
        result.update({
            "title": _first("TIT2"),
            "artist": _first("TPE1"),
            "album_artist": _first("TPE2"),
            "album": _first("TALB"),
            "track": _first("TRCK"),
            "disc": _first("TPOS"),
            "date": _first("TDRC") or _first("TYER"),
            "isrc": _first("TSRC"),
        })
        apics = id3.getall("APIC")
        if apics:
            result["has_cover"] = True
            result["cover_mime"] = apics[0].mime
            result["cover_bytes"] = len(apics[0].data)
        return result

    if fmt == "m4a":
        mp4 = MP4(str(audio_path))
        t = mp4.tags or {}
        trkn = t.get("trkn", [(None, None)])[0]
        disk = t.get("disk", [(None, None)])[0]
        isrc_raw = t.get("----:com.apple.iTunes:ISRC")
        result.update({
            "title": (t.get("\xa9nam") or [None])[0],
            "artist": (t.get("\xa9ART") or [None])[0],
            "album_artist": (t.get("aART") or [None])[0],
            "album": (t.get("\xa9alb") or [None])[0],
            "track": f"{trkn[0]}/{trkn[1]}" if trkn[0] and trkn[1] else (str(trkn[0]) if trkn[0] else None),
            "disc": f"{disk[0]}/{disk[1]}" if disk[0] and disk[1] else (str(disk[0]) if disk[0] else None),
            "date": (t.get("\xa9day") or [None])[0],
            "isrc": bytes(isrc_raw[0]).decode("utf-8", errors="ignore") if isrc_raw else None,
        })
        covr = t.get("covr")
        if covr:
            result["has_cover"] = True
            result["cover_mime"] = "image/png" if covr[0].imageformat == MP4Cover.FORMAT_PNG else "image/jpeg"
            result["cover_bytes"] = len(bytes(covr[0]))
        return result

    audio_obj = OggOpus(str(audio_path)) if fmt == "opus" else (
        FLAC(str(audio_path)) if fmt == "flac" else OggVorbis(str(audio_path))
    )
    def _v(key: str) -> str | None:
        vals = audio_obj.get(key)
        return str(vals[0]) if vals else None

    tr_n, tr_t = _v("TRACKNUMBER"), _v("TRACKTOTAL")
    ds_n, ds_t = _v("DISCNUMBER"), _v("DISCTOTAL")
    result.update({
        "title": _v("TITLE"),
        "artist": _v("ARTIST"),
        "album_artist": _v("ALBUMARTIST"),
        "album": _v("ALBUM"),
        "track": f"{tr_n}/{tr_t}" if tr_n and tr_t else tr_n,
        "disc": f"{ds_n}/{ds_t}" if ds_n and ds_t else ds_n,
        "date": _v("DATE"),
        "isrc": _v("ISRC"),
    })
    if fmt == "flac" and audio_obj.pictures:
        pic = audio_obj.pictures[0]
        result["has_cover"] = True
        result["cover_mime"] = pic.mime
        result["cover_bytes"] = len(pic.data)
    elif audio_obj.get("METADATA_BLOCK_PICTURE"):
        pic = Picture(base64.b64decode(audio_obj["METADATA_BLOCK_PICTURE"][0]))
        result["has_cover"] = True
        result["cover_mime"] = pic.mime
        result["cover_bytes"] = len(pic.data)
    return result
