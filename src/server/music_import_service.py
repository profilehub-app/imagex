"""Full playlist/album import job service (Phase 6 / F2 / I1).

Implements:
- Temporary preview generation for public Spotify & YouTube Music links
- SQLite-backed idempotent import jobs (`import_jobs`, `import_entries`) isolated by `owner_scope`
- Full batch pagination (50 entries/batch, no 50/100 browse truncation)
- Prioritized deterministic recording matching (manual alias -> canonical ID -> ISRC -> title+version+artist+duration ±3s)
- Strict version differentiation ("Chicago" vs "Chicago (Original Version)")
- Optimistic revision concurrency (`expected_revision` -> 409) + idempotent resume/cancel
"""
from __future__ import annotations

from dataclasses import dataclass
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import time
from typing import Any, Callable
from uuid import uuid4

from .music_library import MusicLibrary
from .music_sources.spotify_import import (
    SpotifyFetchError,
    SpotifyLinkError,
    SpotifySourceNotPublicError,
    fetch_spotify_public_embed,
    is_spotify_short_link,
    parse_spotify_link,
)
from .music_sources.youtube import (
    PlaylistLinkError,
    YouTubePreviewError,
    playlist_id_from_link,
    public_playlist_page,
)

_PREVIEW_TTL_S = 900.0  # 15 minutes
_DURATION_TOLERANCE_MS = 3000
_YT_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_NORM_RE = re.compile(r"[^a-z0-9]+")


class ImportServiceError(Exception):
    status_code: int = 400
    detail: str = "import_error"

    def __init__(self, detail: str, *, status_code: int = 400, extra: dict[str, Any] | None = None) -> None:
        self.detail = detail
        self.status_code = status_code
        self.extra = extra or {}
        super().__init__(detail)


class ImportSourceNotPublicError(ImportServiceError):
    def __init__(self, detail: str = "source_not_public") -> None:
        super().__init__(detail, status_code=403)


class ImportRevisionConflictError(ImportServiceError):
    def __init__(self, current_revision: int) -> None:
        super().__init__(
            "revision_conflict",
            status_code=409,
            extra={"current_revision": current_revision},
        )


def _norm_text(raw: str | None) -> str:
    return _NORM_RE.sub(" ", (raw or "").strip().lower()).strip()


def _extract_version_from_title(raw_title: str, explicit_tag: str | None) -> tuple[str, str]:
    m = re.match(r"^(.*?)\s*\(([^()]{2,64})\)\s*$", (raw_title or "").strip())
    if m:
        tag = m.group(2).strip()
        if explicit_tag and _norm_text(tag) == _norm_text(explicit_tag):
            return _norm_text(m.group(1)), _norm_text(explicit_tag)
        if any(
            k in tag.lower()
            for k in ("original", "demo", "remix", "remaster", "live", "acoustic", "version", "edit", "mix")
        ):
            return _norm_text(m.group(1)), _norm_text(explicit_tag or tag)
    if explicit_tag:
        return _norm_text(raw_title), _norm_text(explicit_tag)
    return _norm_text(raw_title), ""


@dataclass
class _PreviewRecord:
    preview_id: str
    owner_scope: str
    provider: str
    source_url: str
    source_id: str
    title: str
    description: str
    cover_url: str | None
    total_hint: int | None
    items: list[dict[str, Any]]
    access: str
    has_more: bool
    next_offset: int | None
    expires_at: float


_VERSION_KEYWORDS = ("slowed", "sped", "remix", "live", "acoustic", "original", "instrumental", "demo", "remaster")


def _score_ytm_candidate(row: dict[str, Any], song: Any) -> float:
    """Rank a YouTube Music search result against a Spotify/M3U track row."""
    raw_title = str(row.get("raw_title") or row.get("title") or "")
    row_title_norm = _norm_text(raw_title)
    cand_title_norm = _norm_text(getattr(song, "title", "") or "")
    row_tokens = set(row_title_norm.split())
    cand_tokens = set(cand_title_norm.split())

    score = 0.0
    if row_title_norm and cand_title_norm:
        if row_title_norm == cand_title_norm:
            score += 0.55
        elif row_title_norm in cand_title_norm or cand_title_norm in row_title_norm:
            score += 0.42
        elif row_tokens and cand_tokens:
            overlap = len(row_tokens & cand_tokens) / max(1, len(row_tokens | cand_tokens))
            score += 0.38 * overlap

    row_artists = {_norm_text(a) for a in (row.get("artists") or []) if _norm_text(a)}
    cand_artists = {_norm_text(getattr(c, "name", "")) for c in (getattr(song, "artists", None) or []) if _norm_text(getattr(c, "name", ""))}
    if row_artists and cand_artists:
        if row_artists & cand_artists:
            score += 0.30
        else:
            row_a_toks = set(" ".join(row_artists).split())
            cand_a_toks = set(" ".join(cand_artists).split())
            if row_a_toks & cand_a_toks:
                score += 0.18
            elif any(a in cand_title_norm for a in row_artists):
                score += 0.15

    # Version keyword fidelity ("Slowed", "Remix", "Live", etc.)
    for kw in _VERSION_KEYWORDS:
        in_row = kw in row_title_norm
        in_cand = kw in cand_title_norm
        if in_row and in_cand:
            score += 0.12
        elif in_row != in_cand:
            score -= 0.06

    # Duration proximity
    row_dur = row.get("duration_ms")
    cand_dur = getattr(song, "duration_ms", None)
    if isinstance(row_dur, int) and isinstance(cand_dur, int) and row_dur > 0 and cand_dur > 0:
        diff_ms = abs(row_dur - cand_dur)
        if diff_ms <= 5000:
            score += 0.12
        elif diff_ms <= 15000:
            score += 0.05
        elif diff_ms > 60000:
            score -= 0.10

    return round(max(0.05, min(0.99, score)), 3)


async def _resolve_rows_via_ytmusic_async(rows: list[dict[str, Any]]) -> dict[int, tuple[list[dict[str, Any]], dict[str, Any] | None, str | None]]:
    """Resolve unmatched rows in bounded parallel against live YouTube Music InnerTube."""
    from .music_catalog_engine import Ctx
    from .music_catalog_models import Song
    from .music_sources.ytmusic_innertube import fetch_innertube_search

    ctx = Ctx(locale="pt-BR", market="BR")
    sem = asyncio.Semaphore(14)

    def _noop_artist(_aid: str, _name: str) -> None:
        return None

    async def resolve_one(idx: int, row: dict[str, Any]) -> tuple[int, list[dict[str, Any]], dict[str, Any] | None, str | None]:
        raw_title = str(row.get("raw_title") or row.get("title") or "").strip()
        artists = [str(a).strip() for a in (row.get("artists") or []) if str(a).strip()]
        primary_artist = artists[0] if artists else ""
        if not raw_title:
            return idx, [], None, None

        captured_thumbs: list[str] = []

        def _capture_art(url: str | None, _role: str, _w: int, _h: int) -> None:
            if url and str(url).startswith("https://"):
                captured_thumbs.append(str(url))
            return None

        query = f"{raw_title} {primary_artist}".strip()
        async with sem:
            songs: list[Song] = []
            try:
                items = await fetch_innertube_search(ctx, query, "songs", 6, _capture_art, _noop_artist)
                songs = [it for it in items if isinstance(it, Song) and _YT_VIDEO_ID_RE.fullmatch(it.ref.id)]
            except Exception:
                songs = []

            if not songs:
                try:
                    items = await fetch_innertube_search(ctx, query, "all", 6, _capture_art, _noop_artist)
                    songs = [it for it in items if isinstance(it, Song) and _YT_VIDEO_ID_RE.fullmatch(it.ref.id)]
                except Exception:
                    songs = []

            if not songs and primary_artist:
                try:
                    items = await fetch_innertube_search(ctx, raw_title, "all", 5, _capture_art, _noop_artist)
                    songs = [it for it in items if isinstance(it, Song) and _YT_VIDEO_ID_RE.fullmatch(it.ref.id)]
                except Exception:
                    songs = []

        if not songs:
            return idx, [], None, None

        scored = sorted(
            ((_score_ytm_candidate(row, s), s) for s in songs),
            key=lambda pair: pair[0],
            reverse=True,
        )
        fallback_art = captured_thumbs[0] if captured_thumbs else None
        cands: list[dict[str, Any]] = []
        for sc, s in scored[:4]:
            cands.append({
                "ref": {"provider": "youtube_music", "kind": "song", "id": s.ref.id},
                "title": s.title,
                "version_tag": s.version_tag,
                "artists": [c.name for c in s.artists],
                "duration_ms": s.duration_ms,
                "cover_url": row.get("cover_url") or fallback_art,
                "reason": "ytmusic_auto_match",
                "score": sc,
            })
        _best_sc, best_song = scored[0]
        best_ref = {"provider": "youtube_music", "kind": "song", "id": best_song.ref.id}
        return idx, cands, best_ref, fallback_art

    results = await asyncio.gather(*(resolve_one(i, r) for i, r in enumerate(rows)))
    return {idx: (cands, ref, art) for idx, cands, ref, art in results}


def _run_async_helper(coro: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def _load_ytm_match_cache(lib: MusicLibrary, origin_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Batch-load previously resolved external_id -> {video_id, cover_url} mappings from SQLite."""
    unique = [oid for oid in dict.fromkeys(origin_ids) if oid]
    if not unique:
        return {}
    out: dict[str, dict[str, Any]] = {}
    with lib._transaction(write=False) as db:
        # Chunk at 400 to stay well below SQLite's bind parameter limit
        for i in range(0, len(unique), 400):
            chunk = unique[i : i + 400]
            placeholders = ",".join("?" for _ in chunk)
            rows = db.execute(
                f"""SELECT external_id, local_id FROM catalog_aliases
                    WHERE provider = 'spotify_ytm_map' AND kind = 'song'
                      AND external_id IN ({placeholders})""",
                chunk,
            ).fetchall()
            for r in rows:
                try:
                    data = json.loads(r["local_id"]) if r["local_id"] else {}
                    vid = str(data.get("video_id") or "").strip()
                    if _YT_VIDEO_ID_RE.fullmatch(vid):
                        out[str(r["external_id"])] = {
                            "video_id": vid,
                            "cover_url": data.get("cover_url") or None,
                        }
                except Exception:
                    continue
    return out


def _save_ytm_match_cache(lib: MusicLibrary, entries: dict[str, dict[str, Any]], now: float) -> None:
    if not entries:
        return
    with lib._transaction() as db:
        for origin_id, payload in entries.items():
            if not origin_id or not payload.get("video_id"):
                continue
            db.execute(
                """INSERT INTO catalog_aliases (provider, kind, external_id, local_id, updated_at)
                   VALUES ('spotify_ytm_map', 'song', ?, ?, ?)
                   ON CONFLICT(provider, kind, external_id)
                   DO UPDATE SET local_id = excluded.local_id, updated_at = excluded.updated_at""",
                (origin_id, json.dumps(payload), now),
            )


def match_import_row(
    lib: MusicLibrary,
    row: dict[str, Any],
    *,
    provider: str,
    local_recordings: list[Any],
    local_tracks: list[dict[str, Any]],
) -> tuple[str, list[dict[str, Any]], dict[str, Any] | None]:
    """Match an imported row to a local recording or playable public YouTube ID.

    Priority (Plano 2 §8 I1.3):
    1. Previous manual alias for `(provider, 'song', origin_entry_id)`
    2. Exact canonical ID (recording.source_ref.external_id or playable 11-char YT video_id)
    3. ISRC + compatible artist & version_tag
    4. Normalized title + version_tag + artist overlap + duration within ±3,000 ms
       (divergent version_tag or tie -> `review` with ranked candidates)
    """
    kind = row.get("kind") or "song"
    if kind == "unavailable":
        return "unavailable", [], None
    if kind == "episode":
        return "unavailable", [], None

    origin_id = str(row.get("origin_entry_id") or "").strip()
    video_id = str(row.get("video_id") or "").strip()

    # 1. Previous manual choice in catalog_aliases
    if origin_id:
        aliased = lib.get_catalog_alias(provider, "song", origin_id)
        if aliased:
            return (
                "matched",
                [{"ref": {"provider": "device", "kind": "song", "id": aliased}, "reason": "manual_alias", "score": 1.0}],
                {"provider": "device", "kind": "song", "id": aliased},
            )

    # 2. Exact canonical ID match against local recordings or public YT video_id
    if video_id:
        for rec in local_recordings:
            if rec.source_ref and rec.source_ref.external_id == video_id:
                ref = {"provider": "device", "kind": "song", "id": rec.recording_id}
                return "matched", [{"ref": ref, "title": rec.title, "version_tag": rec.version_tag, "reason": "exact_id", "score": 1.0}], ref
        if _YT_VIDEO_ID_RE.fullmatch(video_id):
            ref = {"provider": "youtube_music", "kind": "song", "id": video_id}
            return "matched", [{"ref": ref, "title": row.get("title") or video_id, "version_tag": row.get("version_tag"), "reason": "youtube_canonical_id", "score": 0.98}], ref

    # 3 & 4. Match against local recordings + local tracks by ISRC / title + version + artist + duration
    row_isrc = _norm_text(row.get("isrc"))
    row_base_title, row_version = _extract_version_from_title(
        str(row.get("raw_title") or row.get("title") or ""),
        row.get("version_tag"),
    )
    row_artists = {_norm_text(a) for a in (row.get("artists") or []) if _norm_text(a)}
    row_dur = row.get("duration_ms")

    exact_candidates: list[dict[str, Any]] = []
    version_conflict_candidates: list[dict[str, Any]] = []

    pool: list[dict[str, Any]] = []
    for rec in local_recordings:
        pool.append({
            "local_id": rec.recording_id,
            "title": rec.title,
            "version_tag": rec.version_tag,
            "artists": list(rec.track_artists or []),
            "isrc": rec.isrc,
            "duration_ms": rec.duration_ms,
        })
    rec_track_ids = {rec.track_id for rec in local_recordings if rec.track_id}
    for tr in local_tracks:
        if tr["id"] in rec_track_ids:
            continue
        pool.append({
            "local_id": tr["id"],
            "title": tr["title"],
            "version_tag": None,
            "artists": [tr["artist"]] if tr.get("artist") else [],
            "isrc": None,
            "duration_ms": tr.get("duration_ms"),
        })

    for cand in pool:
        cand_base_title, cand_version = _extract_version_from_title(cand["title"], cand["version_tag"])
        cand_artists = {_norm_text(a) for a in cand["artists"] if _norm_text(a)}
        cand_isrc = _norm_text(cand.get("isrc"))
        artist_overlap = bool(row_artists and cand_artists and (row_artists & cand_artists))
        version_matches = row_version == cand_version

        dur_ok = True
        if isinstance(row_dur, int) and isinstance(cand.get("duration_ms"), int):
            dur_ok = abs(row_dur - int(cand["duration_ms"])) <= _DURATION_TOLERANCE_MS

        ref = {"provider": "device", "kind": "song", "id": cand["local_id"]}
        cand_dto = {
            "ref": ref,
            "title": cand["title"],
            "version_tag": cand["version_tag"] or (cand_version or None),
            "artists": cand["artists"],
            "duration_ms": cand.get("duration_ms"),
        }

        if row_isrc and cand_isrc and row_isrc == cand_isrc and version_matches:
            exact_candidates.append({**cand_dto, "reason": "isrc_exact", "score": 0.99})
            continue

        if row_base_title and cand_base_title == row_base_title:
            if version_matches and (artist_overlap or not row_artists) and dur_ok:
                exact_candidates.append({**cand_dto, "reason": "title_version_artist_duration", "score": 0.92})
            elif artist_overlap or not row_artists:
                # Same base title (e.g. "Chicago" vs "Chicago (Original Version)") -> require user review!
                version_conflict_candidates.append({**cand_dto, "reason": "version_mismatch_review", "score": 0.65})

    if len(exact_candidates) == 1:
        best = exact_candidates[0]
        return "matched", exact_candidates + version_conflict_candidates[:3], best["ref"]

    all_cands = exact_candidates + version_conflict_candidates
    if all_cands:
        return "review", all_cands[:6], None

    return "pending_match", [], None


class MusicImportService:
    """Manages link previews, SQLite import jobs, batch pagination, and entry resolution."""

    def __init__(
        self,
        library_factory: Callable[[], MusicLibrary],
        *,
        youtube_page_fn: Callable[..., dict[str, Any]] | None = None,
        spotify_fetch_fn: Callable[[str], dict[str, Any]] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._library_factory = library_factory
        self._youtube_page_fn = youtube_page_fn or public_playlist_page
        self._spotify_fetch_fn = spotify_fetch_fn or fetch_spotify_public_embed
        self._clock = clock
        self._previews: dict[str, _PreviewRecord] = {}

    def _prune_previews(self) -> None:
        now = self._clock()
        expired = [k for k, v in self._previews.items() if v.expires_at <= now]
        for k in expired:
            self._previews.pop(k, None)

    def detect_provider_and_preview(self, owner_scope: str, raw_url: str) -> dict[str, Any]:
        """Validate a public Spotify or YouTube Music URL and return an ordered temporary preview."""
        self._prune_previews()
        url = (raw_url or "").strip()
        if not url:
            raise ImportServiceError("invalid_import_url", status_code=422)

        provider: str
        source_id: str
        title: str
        description: str = ""
        cover_url: str | None = None
        total_hint: int | None
        items: list[dict[str, Any]]
        access: str
        has_more: bool
        next_offset: int | None

        # Detect Spotify vs YouTube
        is_spotify = is_spotify_short_link(url)
        if not is_spotify:
            try:
                parse_spotify_link(url)
                is_spotify = True
            except SpotifyLinkError:
                is_spotify = False

        if is_spotify:
            try:
                sp = self._spotify_fetch_fn(url)
            except SpotifySourceNotPublicError:
                raise ImportSourceNotPublicError("source_not_public") from None
            except SpotifyLinkError:
                raise ImportServiceError("invalid_spotify_link", status_code=422) from None
            except SpotifyFetchError as exc:
                raise ImportServiceError(str(exc), status_code=503) from None
            provider = "spotify"
            source_id = str(sp.get("entity_id") or "")
            title = str(sp.get("title") or source_id)
            description = str(sp.get("description") or "").strip()
            cover_url = str(sp.get("cover_url") or "").strip() or None
            total_hint = sp.get("total_hint")
            items = list(sp.get("items") or [])
            access = str(sp.get("access") or "public")
            has_more = not bool(sp.get("enumeration_complete", True))
            next_offset = None
        else:
            try:
                list_id = playlist_id_from_link(url)
            except PlaylistLinkError:
                raise ImportServiceError("invalid_import_url", status_code=422) from None
            yt: dict[str, Any] | None = None
            if (
                self._youtube_page_fn is public_playlist_page
                and (list_id.startswith("RDCLAK") or list_id.startswith("VL") or list_id.startswith("OLAK"))
            ):
                try:
                    import asyncio
                    from .music_catalog_engine import Ctx
                    from .music_sources.ytmusic_innertube import fetch_innertube_playlist

                    yt_thumbs: list[str] = []

                    def _capture_yt_art(u: str | None, _r: str, _w: int, _h: int) -> None:
                        if u and str(u).startswith("https://"):
                            yt_thumbs.append(str(u))
                        return None

                    inner = _run_async_helper(
                        fetch_innertube_playlist(
                            Ctx(locale="pt-BR", market="BR"),
                            list_id,
                            100,
                            _capture_yt_art,
                        )
                    )
                    if inner is not None:
                        pl_detail, _issues, _partial = inner
                        yt_items = []
                        for idx, ent in enumerate(pl_detail.entries.items, start=1):
                            s = ent.song
                            yt_items.append(
                                {
                                    "position": idx,
                                    "origin_entry_id": ent.entry_id,
                                    "video_id": s.ref.id,
                                    "title": s.title,
                                    "raw_title": s.title,
                                    "artists": [c.name for c in s.artists],
                                    "duration_ms": s.duration_ms,
                                    "cover_url": f"https://i.ytimg.com/vi/{s.ref.id}/hqdefault.jpg" if _YT_VIDEO_ID_RE.fullmatch(s.ref.id) else None,
                                    "kind": "song",
                                }
                            )
                        yt = {
                            "title": pl_detail.playlist.title,
                            "description": pl_detail.description or "",
                            "cover_url": yt_thumbs[0] if yt_thumbs else (yt_items[0]["cover_url"] if yt_items else None),
                            "total_hint": pl_detail.playlist.track_count or len(yt_items),
                            "items": yt_items,
                            "has_more": False,
                            "next_offset": None,
                        }
                except Exception:
                    yt = None
            if yt is None:
                try:
                    yt = self._youtube_page_fn(list_id, offset=0, batch_size=50)
                except YouTubePreviewError:
                    raise ImportServiceError("youtube_playlist_unavailable", status_code=503) from None
            provider = "youtube_music"
            source_id = list_id
            title = str(yt.get("title") or list_id)
            description = str(yt.get("description") or "").strip()
            cover_url = str(yt.get("cover_url") or "").strip() or None
            total_hint = yt.get("total_hint")
            items = list(yt.get("items") or [])
            has_more = bool(yt.get("has_more"))
            next_offset = yt.get("next_offset")
            access = "public" if items else "unavailable"

        preview_id = f"prv_{uuid4().hex[:20]}"
        expires_at = self._clock() + _PREVIEW_TTL_S
        rec = _PreviewRecord(
            preview_id=preview_id,
            owner_scope=owner_scope,
            provider=provider,
            source_url=url,
            source_id=source_id,
            title=title,
            description=description,
            cover_url=cover_url,
            total_hint=total_hint,
            items=items,
            access=access,
            has_more=has_more,
            next_offset=next_offset,
            expires_at=expires_at,
        )
        self._previews[preview_id] = rec
        return {
            "preview_id": preview_id,
            "provider": provider,
            "title": title,
            "description": description,
            "cover_url": cover_url,
            "total_hint": total_hint,
            "items": items,
            "access": access,
            "expires_at": int(expires_at),
        }

    def start_job(self, owner_scope: str, preview_id: str, request_id: str) -> dict[str, Any]:
        """Create an idempotent SQLite import job (reuses existing job on duplicate request_id)."""
        self._prune_previews()
        req_id = (request_id or "").strip()
        if not req_id or len(req_id) > 128:
            raise ImportServiceError("invalid_request_id", status_code=422)

        lib = self._library_factory()
        with lib._transaction() as db:
            existing = db.execute(
                "SELECT job_id, import_id, revision, state FROM import_jobs WHERE owner_scope = ? AND request_id = ?",
                (owner_scope, req_id),
            ).fetchone()
            if existing is not None:
                return dict(existing)

        preview = self._previews.get(preview_id)
        if preview is None or preview.owner_scope != owner_scope:
            raise ImportServiceError("import_preview_expired", status_code=410)

        job_id = f"job_{uuid4().hex[:20]}"
        import_id = f"imp_{uuid4().hex[:20]}"
        now = self._clock()

        # Enumerate all batches for YouTube (in chunks of 50) or persist Spotify rows
        all_rows: list[dict[str, Any]] = list(preview.items)
        enum_complete = not preview.has_more
        next_cursor = str(preview.next_offset) if preview.next_offset is not None else None
        state = "running"

        if preview.provider == "youtube_music" and preview.has_more and preview.next_offset is not None:
            offset = preview.next_offset
            # Paginate in batches of 50 until upstream ends (safety cap 2000 rows = 40 batches)
            for _ in range(40):
                try:
                    page = self._youtube_page_fn(preview.source_id, offset=offset, batch_size=50)
                except YouTubePreviewError:
                    state = "paused_error"
                    next_cursor = str(offset)
                    enum_complete = False
                    break
                batch = list(page.get("items") or [])
                all_rows.extend(batch)
                if not page.get("has_more") or page.get("next_offset") is None or not batch:
                    enum_complete = True
                    next_cursor = None
                    break
                offset = int(page["next_offset"])

        # Run prioritized matching against current local library
        cat = lib.catalogue()
        local_tracks = cat.get("tracks") or []
        local_recordings = []
        for rel in lib.list_release_editions():
            for rt in rel.tracks:
                if rt.recording is not None:
                    local_recordings.append(rt.recording)

        if state == "running":
            state = "completed" if enum_complete else "partial"

        # Pre-compute local matches + cached delta Spotify->YT Music matches first
        matched_rows: list[tuple[int, dict[str, Any], str, list[dict[str, Any]], dict[str, Any] | None]] = []
        unmatched_indices: list[int] = []
        origin_ids_all = [str(r.get("origin_entry_id") or "").strip() for r in all_rows]
        cached_ytm_map = _load_ytm_match_cache(lib, origin_ids_all) if preview.provider == "spotify" else {}

        for idx, row in enumerate(all_rows):
            row_copy = dict(row)
            status, candidates, selected_ref = match_import_row(
                lib,
                row_copy,
                provider=preview.provider,
                local_recordings=local_recordings,
                local_tracks=local_tracks,
            )
            if status == "pending_match" and str(row_copy.get("kind") or "song") == "song":
                oid = str(row_copy.get("origin_entry_id") or "").strip()
                cached = cached_ytm_map.get(oid)
                if cached and cached.get("video_id"):
                    vid = cached["video_id"]
                    if cached.get("cover_url") and not row_copy.get("cover_url"):
                        row_copy["cover_url"] = cached["cover_url"]
                    selected_ref = {"provider": "youtube_music", "kind": "song", "id": vid}
                    candidates = [{
                        "ref": selected_ref,
                        "title": row_copy.get("title") or vid,
                        "version_tag": row_copy.get("version_tag"),
                        "artists": row_copy.get("artists") or [],
                        "duration_ms": row_copy.get("duration_ms"),
                        "cover_url": row_copy.get("cover_url"),
                        "reason": "ytmusic_cached_alias",
                        "score": 0.96,
                    }]
                    status = "matched"
                else:
                    unmatched_indices.append(idx)
            matched_rows.append((idx, row_copy, status, candidates, selected_ref))

        # Live YouTube Music delta auto-resolution ONLY for newly unseen tracks
        newly_cached_map: dict[str, dict[str, Any]] = {}
        if (
            unmatched_indices
            and self._spotify_fetch_fn is fetch_spotify_public_embed
            and os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1"
        ):
            try:
                to_resolve = [matched_rows[i][1] for i in unmatched_indices]
                resolved_map = _run_async_helper(_resolve_rows_via_ytmusic_async(to_resolve))
                for local_pos, orig_idx in enumerate(unmatched_indices):
                    cands, best_ref, best_art = resolved_map.get(local_pos, ([], None, None))
                    if best_ref is not None:
                        idx_val, row_dict, _old_status, _old_cands, _old_ref = matched_rows[orig_idx]
                        if best_art and not row_dict.get("cover_url"):
                            row_dict["cover_url"] = best_art
                        matched_rows[orig_idx] = (idx_val, row_dict, "matched", cands, best_ref)
                        oid = str(row_dict.get("origin_entry_id") or "").strip()
                        if oid and best_ref.get("provider") == "youtube_music":
                            newly_cached_map[oid] = {
                                "video_id": best_ref["id"],
                                "cover_url": row_dict.get("cover_url") or best_art,
                            }
                    elif cands:
                        idx_val, row_dict, _old_status, _old_cands, _old_ref = matched_rows[orig_idx]
                        matched_rows[orig_idx] = (idx_val, row_dict, "review", cands, None)
            except Exception:
                pass
        if newly_cached_map:
            _save_ytm_match_cache(lib, newly_cached_map, now)

        with lib._transaction() as db:
            db.execute(
                """INSERT INTO import_jobs
                   (job_id, import_id, owner_scope, request_id, provider, source_url, title,
                    state, revision, total_hint, seen, enumeration_complete, next_source_cursor,
                    retry_after_ts, error_code, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, NULL, ?, ?)""",
                (
                    job_id,
                    import_id,
                    owner_scope,
                    req_id,
                    preview.provider,
                    preview.source_url,
                    preview.title,
                    state,
                    preview.total_hint if preview.total_hint is not None else len(all_rows),
                    len(all_rows),
                    1 if enum_complete else 0,
                    next_cursor,
                    now,
                    now,
                ),
            )
            # Persist playlist description & cover_url cleanly without changing SQLite schema v5
            if preview.description or preview.cover_url:
                db.execute(
                    """INSERT INTO catalog_aliases (provider, kind, external_id, local_id, updated_at)
                       VALUES ('import_job_meta', 'playlist', ?, ?, ?)
                       ON CONFLICT(provider, kind, external_id)
                       DO UPDATE SET local_id = excluded.local_id, updated_at = excluded.updated_at""",
                    (
                        job_id,
                        json.dumps({"description": preview.description, "cover_url": preview.cover_url}),
                        now,
                    ),
                )
            for idx, (_orig_i, row, status, candidates, selected_ref) in enumerate(matched_rows, start=1):
                pos = int(row.get("position") or idx)
                origin_eid = str(row.get("origin_entry_id") or f"{preview.provider}_{pos}")
                entry_id = f"ie_{pos}_{uuid4().hex[:10]}"
                db.execute(
                    """INSERT INTO import_entries
                       (job_id, entry_id, origin_entry_id, position, kind, metadata_json,
                        match_status, candidates_json, selected_ref_json, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        job_id,
                        entry_id,
                        origin_eid,
                        pos,
                        str(row.get("kind") or "song"),
                        json.dumps(row),
                        status,
                        json.dumps(candidates),
                        json.dumps(selected_ref) if selected_ref is not None else None,
                        now,
                    ),
                )

        return {
            "job_id": job_id,
            "import_id": import_id,
            "revision": 1,
            "state": state,
        }

    def get_job(
        self,
        owner_scope: str,
        job_id: str,
        *,
        cursor: str | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        offset = 0
        if cursor is not None:
            if not cursor.isdigit():
                raise ImportServiceError("invalid_cursor", status_code=422)
            offset = int(cursor)
        page_size = max(1, min(int(limit), 250))

        with lib._transaction(write=False) as db:
            job = db.execute(
                "SELECT * FROM import_jobs WHERE job_id = ? AND owner_scope = ?",
                (job_id, owner_scope),
            ).fetchone()
            if job is None:
                raise ImportServiceError("import_job_not_found", status_code=404)

            meta_row = db.execute(
                "SELECT local_id FROM catalog_aliases WHERE provider = 'import_job_meta' AND kind = 'playlist' AND external_id = ?",
                (job_id,),
            ).fetchone()
            job_meta = json.loads(meta_row["local_id"]) if meta_row and meta_row["local_id"] else {}

            counts = db.execute(
                """SELECT match_status, COUNT(*) AS cnt
                   FROM import_entries WHERE job_id = ? GROUP BY match_status""",
                (job_id,),
            ).fetchall()
            count_map = {r["match_status"]: int(r["cnt"]) for r in counts}

            rows = db.execute(
                """SELECT * FROM import_entries
                   WHERE job_id = ? ORDER BY position ASC LIMIT ? OFFSET ?""",
                (job_id, page_size + 1, offset),
            ).fetchall()

        has_more = len(rows) > page_size
        page_rows = rows[:page_size]
        items = []
        for r in page_rows:
            selected_ref = json.loads(r["selected_ref_json"]) if r["selected_ref_json"] else None
            actions = None
            if selected_ref and selected_ref.get("kind") == "song":
                if selected_ref.get("provider") == "youtube_music":
                    sid = selected_ref["id"]
                    actions = {"stream_path": f"/api/music/stream/{sid}"}
                elif selected_ref.get("provider") == "device":
                    actions = {"stream_path": f"/api/music/tracks/{selected_ref['id']}/audio"}
            items.append({
                "entry_id": r["entry_id"],
                "origin_entry_id": r["origin_entry_id"],
                "position": int(r["position"]),
                "kind": r["kind"],
                "metadata": json.loads(r["metadata_json"] or "{}"),
                "match_status": r["match_status"],
                "candidates": json.loads(r["candidates_json"] or "[]"),
                "selected_ref": selected_ref,
                "actions": actions,
            })

        return {
            "job_id": job["job_id"],
            "import_id": job["import_id"],
            "provider": job["provider"],
            "title": job["title"],
            "description": str(job_meta.get("description") or ""),
            "cover_url": job_meta.get("cover_url") or None,
            "state": job["state"],
            "revision": int(job["revision"]),
            "seen": int(job["seen"]),
            "total_hint": job["total_hint"],
            "enumeration_complete": bool(job["enumeration_complete"]),
            "matched": count_map.get("matched", 0),
            "review": count_map.get("review", 0) + count_map.get("pending_match", 0),
            "unavailable": count_map.get("unavailable", 0),
            "items": items,
            "next_cursor": str(offset + page_size) if has_more else None,
        }

    def patch_entry(
        self,
        owner_scope: str,
        job_id: str,
        entry_id: str,
        *,
        selected_ref: dict[str, Any] | None,
        expected_revision: int,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        now = self._clock()
        with lib._transaction() as db:
            job = db.execute(
                "SELECT * FROM import_jobs WHERE job_id = ? AND owner_scope = ?",
                (job_id, owner_scope),
            ).fetchone()
            if job is None:
                raise ImportServiceError("import_job_not_found", status_code=404)
            current_rev = int(job["revision"])
            if current_rev != expected_revision:
                raise ImportRevisionConflictError(current_rev)

            entry = db.execute(
                "SELECT * FROM import_entries WHERE job_id = ? AND entry_id = ?",
                (job_id, entry_id),
            ).fetchone()
            if entry is None:
                raise ImportServiceError("import_entry_not_found", status_code=404)

            if selected_ref is not None:
                # Validate selected_ref belongs to candidate list or existing device recording
                candidates = json.loads(entry["candidates_json"] or "[]")
                allowed_refs = {
                    (c["ref"]["provider"], c["ref"]["kind"], c["ref"]["id"])
                    for c in candidates
                    if isinstance(c, dict) and isinstance(c.get("ref"), dict)
                }
                req_tuple = (
                    selected_ref.get("provider"),
                    selected_ref.get("kind"),
                    selected_ref.get("id"),
                )
                is_local_rec = req_tuple[0] == "device" and bool(
                    db.execute("SELECT 1 FROM recordings WHERE recording_id = ?", (req_tuple[2],)).fetchone()
                    or db.execute("SELECT 1 FROM tracks WHERE id = ?", (req_tuple[2],)).fetchone()
                )
                if req_tuple not in allowed_refs and not is_local_rec:
                    raise ImportServiceError("unauthorized_candidate_ref", status_code=422)
                new_status = "matched"
            else:
                new_status = "unavailable"

            new_rev = current_rev + 1
            db.execute(
                """UPDATE import_entries
                   SET match_status = ?, selected_ref_json = ?, updated_at = ?
                   WHERE job_id = ? AND entry_id = ?""",
                (new_status, json.dumps(selected_ref) if selected_ref else None, now, job_id, entry_id),
            )
            db.execute(
                "UPDATE import_jobs SET revision = ?, updated_at = ? WHERE job_id = ?",
                (new_rev, now, job_id),
            )
            # Persist manual alias for future imports when resolved to a device entity
            if selected_ref and selected_ref.get("provider") == "device" and entry["origin_entry_id"]:
                db.execute(
                    """INSERT INTO catalog_aliases (provider, kind, external_id, local_id, updated_at)
                       VALUES (?, 'song', ?, ?, ?)
                       ON CONFLICT(provider, kind, external_id)
                       DO UPDATE SET local_id = excluded.local_id, updated_at = excluded.updated_at""",
                    (job["provider"], entry["origin_entry_id"], selected_ref["id"], now),
                )

        return {
            "job_id": job_id,
            "entry_id": entry_id,
            "revision": new_rev,
            "match_status": new_status,
            "selected_ref": selected_ref,
        }

    def resume_job(self, owner_scope: str, job_id: str) -> dict[str, Any]:
        lib = self._library_factory()
        with lib._transaction() as db:
            job = db.execute(
                "SELECT * FROM import_jobs WHERE job_id = ? AND owner_scope = ?",
                (job_id, owner_scope),
            ).fetchone()
            if job is None:
                raise ImportServiceError("import_job_not_found", status_code=404)
            if job["state"] in ("cancelled", "paused_error", "partial"):
                new_state = "completed" if job["enumeration_complete"] else "partial"
                db.execute(
                    "UPDATE import_jobs SET state = ?, updated_at = ? WHERE job_id = ?",
                    (new_state, self._clock(), job_id),
                )
        return self.get_job(owner_scope, job_id)

    def sync_public_source(self, owner_scope: str, raw_url: str) -> dict[str, Any]:
        """Delta-sync a linked public Spotify/YouTube Music playlist in one idempotent call.

        - Re-reads full metadata (title, description, cover_url) and exact sequential items (1..N).
        - Reuses persistent `spotify_ytm_map` aliases for already-known tracks (0 YT Music calls).
        - Resolves ONLY brand-new tracks against YouTube Music InnerTube in parallel.
        """
        preview_dict = self.detect_provider_and_preview(owner_scope, raw_url)
        preview = self._previews.pop(preview_dict["preview_id"], None)
        if preview is None:
            raise ImportServiceError("import_preview_expired", status_code=410)

        lib = self._library_factory()
        now = self._clock()
        all_rows: list[dict[str, Any]] = list(preview.items)
        enum_complete = not preview.has_more

        if preview.provider == "youtube_music" and preview.has_more and preview.next_offset is not None:
            offset = preview.next_offset
            for _ in range(40):
                try:
                    page = self._youtube_page_fn(preview.source_id, offset=offset, batch_size=50)
                except YouTubePreviewError:
                    enum_complete = False
                    break
                batch = list(page.get("items") or [])
                all_rows.extend(batch)
                if not page.get("has_more") or page.get("next_offset") is None or not batch:
                    enum_complete = True
                    break
                offset = int(page["next_offset"])

        cat = lib.catalogue()
        local_tracks = cat.get("tracks") or []
        local_recordings = []
        for rel in lib.list_release_editions():
            for rt in rel.tracks:
                if rt.recording is not None:
                    local_recordings.append(rt.recording)

        origin_ids_all = [str(r.get("origin_entry_id") or "").strip() for r in all_rows]
        cached_ytm_map = _load_ytm_match_cache(lib, origin_ids_all) if preview.provider == "spotify" else {}

        matched_rows: list[tuple[int, dict[str, Any], str, dict[str, Any] | None]] = []
        unmatched_indices: list[int] = []
        cached_hits = 0

        for idx, row in enumerate(all_rows):
            row_copy = dict(row)
            status, _cands, selected_ref = match_import_row(
                lib,
                row_copy,
                provider=preview.provider,
                local_recordings=local_recordings,
                local_tracks=local_tracks,
            )
            if status == "pending_match" and str(row_copy.get("kind") or "song") == "song":
                oid = str(row_copy.get("origin_entry_id") or "").strip()
                cached = cached_ytm_map.get(oid)
                if cached and cached.get("video_id"):
                    cached_hits += 1
                    if cached.get("cover_url") and not row_copy.get("cover_url"):
                        row_copy["cover_url"] = cached["cover_url"]
                    selected_ref = {"provider": "youtube_music", "kind": "song", "id": cached["video_id"]}
                    status = "matched"
                else:
                    unmatched_indices.append(idx)
            matched_rows.append((idx, row_copy, status, selected_ref))

        newly_resolved = 0
        newly_cached_map: dict[str, dict[str, Any]] = {}
        if (
            unmatched_indices
            and self._spotify_fetch_fn is fetch_spotify_public_embed
            and os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1"
        ):
            try:
                to_resolve = [matched_rows[i][1] for i in unmatched_indices]
                resolved_map = _run_async_helper(_resolve_rows_via_ytmusic_async(to_resolve))
                for local_pos, orig_idx in enumerate(unmatched_indices):
                    _cands, best_ref, best_art = resolved_map.get(local_pos, ([], None, None))
                    if best_ref is not None:
                        newly_resolved += 1
                        idx_val, row_dict, _old_st, _old_ref = matched_rows[orig_idx]
                        if best_art and not row_dict.get("cover_url"):
                            row_dict["cover_url"] = best_art
                        matched_rows[orig_idx] = (idx_val, row_dict, "matched", best_ref)
                        oid = str(row_dict.get("origin_entry_id") or "").strip()
                        if oid and best_ref.get("provider") == "youtube_music":
                            newly_cached_map[oid] = {
                                "video_id": best_ref["id"],
                                "cover_url": row_dict.get("cover_url") or best_art,
                            }
            except Exception:
                pass

        if newly_cached_map:
            _save_ytm_match_cache(lib, newly_cached_map, now)

        items_out: list[dict[str, Any]] = []
        matched_count = 0
        for pos_idx, (_orig_i, row_dict, status, selected_ref) in enumerate(matched_rows, start=1):
            if status == "matched" and selected_ref is not None:
                matched_count += 1
            items_out.append({
                "origin_entry_id": str(row_dict.get("origin_entry_id") or f"{preview.provider}_{pos_idx}"),
                "position": int(row_dict.get("position") or pos_idx),
                "kind": str(row_dict.get("kind") or "song"),
                "metadata": row_dict,
                "match_status": status,
                "selected_ref": selected_ref,
            })

        return {
            "provider": preview.provider,
            "source_url": preview.source_url,
            "title": preview.title,
            "description": preview.description,
            "cover_url": preview.cover_url,
            "total_hint": preview.total_hint if preview.total_hint is not None else len(items_out),
            "enumeration_complete": enum_complete,
            "matched": matched_count,
            "newly_resolved": newly_resolved,
            "cached_hits": cached_hits,
            "synced_at": int(now * 1000),
            "items": items_out,
        }

    def cancel_job(self, owner_scope: str, job_id: str) -> dict[str, Any]:
        lib = self._library_factory()
        with lib._transaction() as db:
            job = db.execute(
                "SELECT * FROM import_jobs WHERE job_id = ? AND owner_scope = ?",
                (job_id, owner_scope),
            ).fetchone()
            if job is None:
                raise ImportServiceError("import_job_not_found", status_code=404)
            if job["state"] != "completed":
                db.execute(
                    "UPDATE import_jobs SET state = 'cancelled', updated_at = ? WHERE job_id = ?",
                    (self._clock(), job_id),
                )
        return self.get_job(owner_scope, job_id)


__all__ = [
    "ImportRevisionConflictError",
    "ImportServiceError",
    "ImportSourceNotPublicError",
    "MusicImportService",
    "match_import_row",
]
