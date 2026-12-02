"""Conservative, opt-in MusicBrainz recording & release-edition lookup + Cover Art Archive."""
from __future__ import annotations

from difflib import SequenceMatcher
from hashlib import sha256
import json
from pathlib import Path
import re
from threading import Lock
from time import monotonic, time
from typing import Any

import httpx

from ..music_metadata_models import (
    MusicRecording,
    MusicReleaseEdition,
    MusicReleaseTrack,
    ObservedTrackInput,
    VerificationStatus,
    normalize_isrc,
    parse_title_and_version,
    split_track_artists,
)
from .cover_guard import CoverRejectedError, ValidatedCover, validate_cover_bytes, validate_cover_url
from .local import _tag

_ISRC = re.compile(r"[A-Z]{2}[A-Z0-9]{3}[0-9]{7}")
_MBID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_RECORDING_SEARCH = "https://musicbrainz.org/ws/2/recording/"
_RELEASE_SEARCH = "https://musicbrainz.org/ws/2/release/"
_RELEASE_DETAIL = "https://musicbrainz.org/ws/2/release/{mbid}"
_CAA_BASE = "https://coverartarchive.org/release/{mbid}/{size}"
_ITUNES_SEARCH = "https://itunes.apple.com/search"

_LOCK = Lock()
_not_before = 0.0
_CACHE_TTL_SECONDS = 7 * 24 * 3600
_VERIFIED_THRESHOLD = 0.85
_VERIFIED_MARGIN = 0.10
_AMBIGUOUS_THRESHOLD = 0.60
_DURATION_TOLERANCE_MS = 3000


def _throttle_gate() -> bool:
    """Enforce MusicBrainz <= 1 req/s rate limit without blocking threads."""
    global _not_before
    with _LOCK:
        now = monotonic()
        if now < _not_before:
            return False
        _not_before = now + 1.05
        return True


def _normalize_text(value: str | None) -> str:
    if not value:
        return ""
    return re.sub(r"[^a-z0-9]+", " ", value.lower()).strip()


def _text_similarity(a: str | None, b: str | None) -> float:
    na, nb = _normalize_text(a), _normalize_text(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    return SequenceMatcher(None, na, nb).ratio()


def _extract_year(date_str: str | None) -> int | None:
    if not date_str:
        return None
    match = re.match(r"^(\d{4})", date_str.strip())
    return int(match.group(1)) if match else None


def _join_artist_credit(artist_credit: list[dict[str, Any]] | None) -> str:
    if not isinstance(artist_credit, list):
        return ""
    return "".join(
        (item.get("name") or item.get("artist", {}).get("name") or "") + (item.get("joinphrase") or "")
        for item in artist_credit
        if isinstance(item, dict)
    ).strip()


def _read_cache(cache_dir: Path | None, key: str) -> Any | None:
    if cache_dir is None:
        return None
    path = cache_dir / f"{sha256(key.encode('utf-8')).hexdigest()}.json"
    if not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if time() - float(payload.get("cached_at", 0)) > _CACHE_TTL_SECONDS:
            return None
        return payload.get("data")
    except (OSError, ValueError, TypeError):
        return None


def _write_cache(cache_dir: Path | None, key: str, data: Any) -> None:
    if cache_dir is None:
        return
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        path = cache_dir / f"{sha256(key.encode('utf-8')).hexdigest()}.json"
        path.write_text(json.dumps({"cached_at": time(), "data": data}), encoding="utf-8")
    except OSError:
        pass


def lookup_recording(isrc: str, user_agent: str) -> dict:
    """Return only recording facts, or empty if unavailable, ambiguous, or throttled."""
    isrc = isrc.strip().upper().replace("-", "")
    if not user_agent or not _ISRC.fullmatch(isrc):
        return {}
    if not _throttle_gate():
        return {}
    try:
        with httpx.Client(
            timeout=3,
            follow_redirects=False,
            trust_env=False,
            headers={"User-Agent": user_agent},
        ) as client:
            response = client.get(_RECORDING_SEARCH, params={"query": f"isrc:{isrc}", "fmt": "json", "limit": 2})
        response.raise_for_status()
        data = response.json()
        if data.get("count") != 1 or len(data["recordings"]) != 1:
            return {}
        recording = data["recordings"][0]
        if isrc not in recording.get("isrcs", []) or recording.get("video") is True:
            return {}
        artists = _join_artist_credit(recording.get("artist-credit"))
        return {
            key: value
            for key, value in {"title": _tag(recording["title"]), "artist": _tag(artists)}.items()
            if value
        }
    except (httpx.HTTPError, KeyError, IndexError, ValueError, TypeError, AttributeError):
        return {}


def parse_musicbrainz_release(payload: dict[str, Any]) -> MusicReleaseEdition:
    """Convert a MusicBrainz release JSON payload (with media/tracks) into a MusicReleaseEdition."""
    mbid = str(payload.get("id") or "").strip()
    release_id = f"mb-release:{mbid}" if mbid else "local-release:unknown"
    album_title = _tag(payload.get("title")) or "Untitled"
    edition_label = _tag(payload.get("disambiguation")) or None
    album_artist = _tag(_join_artist_credit(payload.get("artist-credit"))) or "Unknown Artist"
    raw_date = _tag(payload.get("date")) or None
    release_date = raw_date if raw_date and re.fullmatch(r"\d{4}(?:-\d{2}(?:-\d{2})?)?", raw_date) else None
    release_year = _extract_year(release_date)

    media = payload.get("media") if isinstance(payload.get("media"), list) else []
    total_discs = max(1, len(media))
    release_tracks: list[MusicReleaseTrack] = []

    for disc_idx, medium in enumerate(media, start=1):
        disc_num = int(medium.get("position") or disc_idx)
        tracks = medium.get("tracks") if isinstance(medium.get("tracks"), list) else []
        for track_idx, item in enumerate(tracks, start=1):
            rec_obj = item.get("recording") if isinstance(item.get("recording"), dict) else {}
            rec_mbid = str(rec_obj.get("id") or "").strip()
            recording_id = f"mbid:{rec_mbid}" if rec_mbid else f"{release_id}:d{disc_num}t{track_idx}"

            raw_title = _tag(item.get("title") or rec_obj.get("title")) or f"Track {track_idx}"
            clean_title, version_tag, rec_type = parse_title_and_version(raw_title)
            if not version_tag and rec_obj.get("disambiguation"):
                version_tag = _tag(rec_obj.get("disambiguation")) or None

            raw_credit = _join_artist_credit(item.get("artist-credit") or rec_obj.get("artist-credit"))
            track_artists, featuring_artists = split_track_artists(raw_credit or album_artist, title_hint=raw_title)
            if not track_artists:
                track_artists = [album_artist]

            length = item.get("length") or rec_obj.get("length")
            duration_ms = int(length) if isinstance(length, (int, float)) and length > 0 else None

            isrc = None
            isrcs = rec_obj.get("isrcs")
            if isinstance(isrcs, list) and isrcs:
                try:
                    isrc = normalize_isrc(str(isrcs[0]))
                except ValueError:
                    isrc = None

            recording = MusicRecording(
                recording_id=recording_id,
                title=clean_title,
                version_tag=version_tag,
                recording_type=rec_type,
                track_artists=track_artists,
                featuring_artists=featuring_artists,
                duration_ms=duration_ms,
                recording_year=_extract_year(rec_obj.get("first-release-date")),
                isrc=isrc,
            )
            pos_val = item.get("position")
            track_number = int(pos_val) if isinstance(pos_val, int) and pos_val >= 1 else track_idx
            release_tracks.append(
                MusicReleaseTrack(
                    release_id=release_id,
                    recording_id=recording_id,
                    disc_number=disc_num,
                    track_number=track_number,
                    recording=recording,
                )
            )

    total_tracks = len(release_tracks) or (
        int(payload["track-count"]) if isinstance(payload.get("track-count"), int) and payload["track-count"] > 0 else None
    )
    return MusicReleaseEdition(
        release_id=release_id,
        album_title=album_title,
        edition_label=edition_label,
        album_artist=album_artist,
        release_year=release_year,
        release_date=release_date,
        total_tracks=total_tracks,
        total_discs=total_discs,
        tracks=release_tracks,
    )


def score_release_candidate(
    candidate: MusicReleaseEdition,
    *,
    album_title: str,
    album_artist: str,
    track_count: int | None = None,
    observed_tracks: list[ObservedTrackInput] | None = None,
) -> float:
    """Compute multi-signal confidence score in [0.0, 1.0].

    Weights:
      - 0.30: album_artist + album_title match
      - 0.25: exact total_tracks match (distinguishes Deluxe 17 vs Standard 8)
      - 0.30: track title + version_tag coverage in order
      - 0.15: average duration proximity within +/- 3000 ms
    """
    title_sim = _text_similarity(candidate.album_title, album_title)
    artist_sim = _text_similarity(candidate.album_artist, album_artist)
    score = 0.30 * (0.5 * title_sim + 0.5 * artist_sim)

    expected_count = track_count or (len(observed_tracks) if observed_tracks else None)
    cand_count = candidate.total_tracks or len(candidate.tracks)
    if expected_count and cand_count:
        if expected_count == cand_count:
            score += 0.25
        elif abs(expected_count - cand_count) == 1:
            score += 0.10

    obs = observed_tracks or []
    if obs and candidate.tracks:
        matched_title_points = 0.0
        duration_diffs: list[int] = []
        ordered_cand = sorted(candidate.tracks, key=lambda t: (t.disc_number, t.track_number))

        for idx, ob in enumerate(obs):
            if idx >= len(ordered_cand):
                break
            rec = ordered_cand[idx].recording
            if rec is None:
                continue
            ob_clean, ob_ver, _ = parse_title_and_version(ob.title)
            effective_ob_ver = ob.version_tag or ob_ver
            t_sim = _text_similarity(ob_clean, rec.title)
            if effective_ob_ver or rec.version_tag:
                v_sim = 1.0 if _normalize_text(effective_ob_ver) == _normalize_text(rec.version_tag) else 0.0
                matched_title_points += 0.7 * t_sim + 0.3 * v_sim
            else:
                matched_title_points += t_sim

            if ob.duration_ms and rec.duration_ms:
                duration_diffs.append(abs(ob.duration_ms - rec.duration_ms))

        denom = max(len(obs), len(ordered_cand))
        score += 0.30 * (matched_title_points / denom)

        if duration_diffs:
            avg_diff = sum(duration_diffs) / len(duration_diffs)
            if avg_diff <= _DURATION_TOLERANCE_MS:
                score += 0.15
            elif avg_diff <= _DURATION_TOLERANCE_MS * 2:
                score += 0.075

    return round(min(1.0, max(0.0, score)), 4)


def classify_match(scored_candidates: list[MusicReleaseEdition]) -> tuple[VerificationStatus, list[MusicReleaseEdition]]:
    """Apply verification thresholds to ranked edition candidates."""
    ranked = sorted(scored_candidates, key=lambda c: c.match_confidence, reverse=True)
    if not ranked:
        return "unmatched", []

    top = ranked[0].match_confidence
    second = ranked[1].match_confidence if len(ranked) > 1 else 0.0

    if top >= _VERIFIED_THRESHOLD and (top - second) >= _VERIFIED_MARGIN:
        status: VerificationStatus = "verified"
    elif top >= _AMBIGUOUS_THRESHOLD:
        status = "ambiguous"
    else:
        status = "unmatched"

    updated = [
        cand.model_copy(update={"verification_status": status if idx == 0 else "ambiguous"})
        for idx, cand in enumerate(ranked)
    ]
    return status, updated


def search_release_editions(
    *,
    album_title: str,
    album_artist: str,
    user_agent: str,
    track_count: int | None = None,
    observed_tracks: list[ObservedTrackInput] | None = None,
    limit: int = 5,
    cache_dir: Path | None = None,
    client: httpx.Client | None = None,
) -> tuple[VerificationStatus, list[MusicReleaseEdition]]:
    """Query MusicBrainz releases, score candidates, and return ranked editions."""
    if not user_agent or not album_title.strip() or not album_artist.strip():
        return "unmatched", []

    query = f'release:"{album_title.strip()}" AND artist:"{album_artist.strip()}"'
    cache_key = f"mb_search:{query}:{limit}"
    cached = _read_cache(cache_dir, cache_key)

    releases_raw: list[dict[str, Any]]
    if isinstance(cached, list):
        releases_raw = cached
    else:
        if not _throttle_gate():
            return "unmatched", []
        try:
            own_client = client is None
            http = client or httpx.Client(
                timeout=6,
                follow_redirects=False,
                trust_env=False,
                headers={"User-Agent": user_agent},
            )
            try:
                resp = http.get(
                    _RELEASE_SEARCH,
                    params={"query": query, "fmt": "json", "limit": min(max(limit, 1), 5)},
                )
                resp.raise_for_status()
                releases_raw = resp.json().get("releases") or []
                _write_cache(cache_dir, cache_key, releases_raw)
            finally:
                if own_client:
                    http.close()
        except (httpx.HTTPError, ValueError, TypeError):
            return "unmatched", []

    scored: list[MusicReleaseEdition] = []
    for rel in releases_raw[:limit]:
        edition = parse_musicbrainz_release(rel)
        conf = score_release_candidate(
            edition,
            album_title=album_title,
            album_artist=album_artist,
            track_count=track_count,
            observed_tracks=observed_tracks,
        )
        scored.append(edition.model_copy(update={"match_confidence": conf}))

    return classify_match(scored)


def fetch_release_cover(
    release_mbid: str,
    *,
    user_agent: str,
    album_title: str = "",
    album_artist: str = "",
    track_count: int | None = None,
    allow_itunes_fallback: bool = False,
    client: httpx.Client | None = None,
) -> tuple[ValidatedCover, str, str] | None:
    """Fetch and validate front cover art from Cover Art Archive (with opt-in iTunes fallback).

    Returns (ValidatedCover, source_label, resolved_url) or None.
    """
    if not _MBID_RE.fullmatch(release_mbid.strip()):
        return None

    own_client = client is None
    http = client or httpx.Client(
        timeout=8,
        follow_redirects=True,
        trust_env=False,
        headers={"User-Agent": user_agent or "ImageX-MusicLab/1.0"},
    )
    try:
        caa_404 = False
        for size in ("front-1200", "front-500"):
            url = _CAA_BASE.format(mbid=release_mbid.strip(), size=size)
            validate_cover_url(url, require_trusted_host=True)
            try:
                res = http.get(url)
                if res.status_code == 404:
                    caa_404 = True
                    continue
                res.raise_for_status()
                final_url = str(res.url)
                validate_cover_url(final_url, require_trusted_host=True)
                validated = validate_cover_bytes(res.content, source_url=final_url)
                return validated, "cover_art_archive", final_url
            except (httpx.HTTPError, CoverRejectedError):
                continue

        if caa_404 and allow_itunes_fallback and album_title and album_artist:
            try:
                res = http.get(
                    _ITUNES_SEARCH,
                    params={"term": f"{album_artist} {album_title}", "entity": "album", "limit": 5},
                )
                res.raise_for_status()
                for item in res.json().get("results") or []:
                    col_name = str(item.get("collectionName") or "")
                    item_tracks = item.get("trackCount")
                    art_url = str(item.get("artworkUrl100") or "")
                    if _text_similarity(col_name, album_title) < 0.75:
                        continue
                    if track_count and item_tracks != track_count:
                        continue
                    hi_res = art_url.replace("100x100bb.jpg", "1000x1000bb.jpg")
                    validate_cover_url(hi_res, require_trusted_host=True)
                    img_res = http.get(hi_res)
                    img_res.raise_for_status()
                    validated = validate_cover_bytes(img_res.content, source_url=hi_res)
                    return validated, "itunes_fallback", hi_res
            except (httpx.HTTPError, ValueError, TypeError, CoverRejectedError):
                return None
        return None
    finally:
        if own_client:
            http.close()
