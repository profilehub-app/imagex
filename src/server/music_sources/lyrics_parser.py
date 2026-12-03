"""Synchronized & plain lyrics parser (LRC + Mutagen ID3 SYLT/USLT/MP4/Vorbis) — Phase 11 / U7."""
from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from mutagen.flac import FLAC
from mutagen.id3 import ID3, ID3NoHeaderError
from mutagen.mp4 import MP4
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis

from .tagger import detect_audio_format

_TIMESTAMP_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_OFFSET_RE = re.compile(r"^\[offset:\s*([+-]?\d+)\s*\]$", re.IGNORECASE)
_META_TAG_RE = re.compile(r"^\[(ar|ti|al|by|re|ve|length):.*\]$", re.IGNORECASE)


def _to_ms(minutes: str, seconds: str, frac: str | None) -> int:
    m = int(minutes)
    s = int(seconds)
    if not frac:
        ms = 0
    elif len(frac) == 1:
        ms = int(frac) * 100
    elif len(frac) == 2:
        ms = int(frac) * 10
    else:
        ms = int(frac[:3])
    return (m * 60 + s) * 1000 + ms


def parse_lrc(raw_text: str) -> dict[str, Any]:
    """Parse LRC synchronized lyrics or fall back cleanly to plain lines."""
    normalized = (raw_text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return {"synced": False, "format": "none", "lines": [], "plain_text": ""}

    offset_ms = 0
    synced_lines: list[dict[str, Any]] = []
    plain_lines: list[str] = []

    for raw_line in normalized.split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        m_off = _OFFSET_RE.match(line)
        if m_off:
            try:
                offset_ms = int(m_off.group(1))
            except ValueError:
                offset_ms = 0
            continue
        if _META_TAG_RE.match(line):
            continue

        matches = list(_TIMESTAMP_RE.finditer(line))
        if matches:
            text_part = _TIMESTAMP_RE.sub("", line).strip()
            for match in matches:
                ts = max(0, _to_ms(match.group(1), match.group(2), match.group(3)) - offset_ms)
                synced_lines.append({"start_ms": ts, "text": text_part})
            if text_part:
                plain_lines.append(text_part)
        else:
            plain_lines.append(line)

    if synced_lines:
        synced_lines.sort(key=lambda item: item["start_ms"])
        plain_text = "\n".join(item["text"] for item in synced_lines if item["text"])
        return {
            "synced": True,
            "format": "lrc",
            "lines": synced_lines,
            "plain_text": plain_text,
        }

    plain_text = "\n".join(plain_lines)
    return {
        "synced": False,
        "format": "plain",
        "lines": [{"start_ms": None, "text": txt} for txt in plain_lines],
        "plain_text": plain_text,
    }


def _extract_id3_sylt(audio_path: Path) -> list[dict[str, Any]]:
    """Extract ID3v2 SYLT (synchronized lyric/text) frames when present."""
    try:
        id3 = ID3(str(audio_path))
    except (ID3NoHeaderError, OSError, Exception):
        return []
    sylts = id3.getall("SYLT")
    if not sylts:
        return []
    frame = sylts[0]
    # ID3 SYLT format==2 means timestamps are in milliseconds
    if getattr(frame, "format", 2) != 2:
        return []
    lines: list[dict[str, Any]] = []
    for entry in getattr(frame, "text", []) or []:
        if isinstance(entry, tuple) and len(entry) >= 2:
            txt = str(entry[0] or "").replace("\r\n", "\n").replace("\r", "\n").strip()
            try:
                ms = max(0, int(entry[1]))
            except (ValueError, TypeError):
                continue
            lines.append({"start_ms": ms, "text": txt})
    lines.sort(key=lambda item: item["start_ms"])
    return lines


def _extract_embedded_text(audio_path: Path) -> str:
    try:
        fmt = detect_audio_format(audio_path)
    except Exception:
        return ""
    try:
        if fmt == "mp3":
            id3 = ID3(str(audio_path))
            uslts = id3.getall("USLT")
            if uslts:
                return str(uslts[0].text or "")
        elif fmt == "m4a":
            mp4 = MP4(str(audio_path))
            vals = (mp4.tags or {}).get("\xa9lyr")
            if vals:
                return str(vals[0] or "")
        elif fmt == "flac":
            fl = FLAC(str(audio_path))
            for key in ("LYRICS", "UNSYNCEDLYRICS"):
                if fl.get(key):
                    return str(fl[key][0] or "")
        elif fmt == "opus":
            op = OggOpus(str(audio_path))
            for key in ("LYRICS", "UNSYNCEDLYRICS"):
                if op.get(key):
                    return str(op[key][0] or "")
        elif fmt == "ogg":
            og = OggVorbis(str(audio_path))
            for key in ("LYRICS", "UNSYNCEDLYRICS"):
                if og.get(key):
                    return str(og[key][0] or "")
    except Exception:
        return ""
    return ""


def extract_embedded_lyrics(audio_path: Path | None, fallback_text: str = "") -> dict[str, Any]:
    """Extract structured lyrics from an audio blob (SYLT > embedded LRC/USLT > DB fallback)."""
    if audio_path and audio_path.is_file() and not audio_path.is_symlink():
        sylt_lines = _extract_id3_sylt(audio_path)
        if sylt_lines:
            plain = "\n".join(line["text"] for line in sylt_lines if line["text"])
            return {
                "synced": True,
                "format": "sylt",
                "lines": sylt_lines,
                "plain_text": plain,
            }
        embedded = _extract_embedded_text(audio_path)
        if embedded.strip():
            return parse_lrc(embedded)

    return parse_lrc(fallback_text)
