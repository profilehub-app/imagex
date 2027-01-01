"""Background poller & emitters for Music Hub N1/v2 notifications (Phase 8 / F4 / N1).

Contract (Plano 2 §8 N1 + Notification Engine v2):
- Opt-in only (`musicPodcastsEnabled`, `musicReleasesEnabled`, `musicImportsEnabled`)
- Opens `catalogue.sqlite3` (with fallback to `library.sqlite` for legacy unit tests)
- First poll establishes a silent baseline in `poller_state["musicWatchBaselines"]`
- Strict freshness gates:
  - Artist releases: within 14 days (when full date available) or recent year >= baseline
  - Podcast episodes: `published_at` not older than 7 days on new alerts
- Subsequent polls deduplicate and aggregate batches
- Honors temporary silence (`musicQuietUntil`) and suspends immediately under Safe Mode
- NEVER calls yt-dlp audio extraction (respects INV-003)
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import json
import logging
import os
from pathlib import Path
import sqlite3
import tempfile
from typing import Any, Callable
from urllib.parse import quote

from .music_catalog_engine import Ctx, MusicCatalogEngine, MusicCatalogRegistry, PageSpec
from .music_catalog_models import Album
from .music_library import MusicLibrary
from .music_sources.podcast_rss import PodcastRssCatalogProvider
from .music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider
from .notifications_service import NotificationsService

logger = logging.getLogger("imagex_music_notifications")

_RELEASE_FRESHNESS_DAYS = 14
_PODCAST_FRESHNESS_DAYS = 7
_MAX_SEEN_RELEASE_IDS = 200
_ARTIST_WATCHES_FILENAME = "music_artist_watches.json"


def _is_quiet_active(cfg: dict[str, Any], now: datetime) -> bool:
    raw = cfg.get("musicQuietUntil")
    if not isinstance(raw, str) or not raw.strip():
        return False
    cleaned = raw.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    try:
        until = datetime.fromisoformat(cleaned)
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        return until > now
    except ValueError:
        return False


def _resolve_music_db_path(db_dir: Path) -> Path | None:
    """Resolve the Music Hub SQLite path: `catalogue.sqlite3` first, legacy `library.sqlite` fallback."""
    catalogue = db_dir / "catalogue.sqlite3"
    if catalogue.exists():
        return catalogue
    legacy = db_dir / "library.sqlite"
    if legacy.exists():
        return legacy
    return None


def _parse_datetime_utc(raw: str | None) -> datetime | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    # ISO-8601 date-only (YYYY-MM-DD)
    if len(cleaned) == 10 and cleaned[4] == "-" and cleaned[7] == "-":
        try:
            dt = datetime.fromisoformat(cleaned)
            return dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return None
    # ISO-8601 datetime
    iso_candidate = cleaned[:-1] + "+00:00" if cleaned.endswith("Z") else cleaned
    try:
        dt = datetime.fromisoformat(iso_candidate)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        pass
    # RFC-2822 (RSS pubDate)
    try:
        dt = parsedate_to_datetime(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _parse_artist_key(artist_key: str) -> tuple[str, str]:
    """Extract `(provider_id, provider_artist_id)` from keys like `youtube_music:UC...` or `artist:youtube_music:UC...`."""
    raw = (artist_key or "").strip()
    if raw.startswith("artist:"):
        raw = raw[len("artist:") :]
    if ":" in raw:
        prov, aid = raw.split(":", 1)
        prov = prov.strip()
        aid = aid.strip()
        if prov and aid:
            return prov, aid
    return "", ""


def load_explicit_artist_watches(music_data_dir: Path) -> dict[str, dict[str, Any]]:
    path = music_data_dir / _ARTIST_WATCHES_FILENAME
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return {str(k): dict(v) for k, v in raw.items() if isinstance(v, dict)}
    except Exception:
        pass
    return {}


def save_explicit_artist_watch(
    music_data_dir: Path,
    *,
    artist_key: str,
    name: str,
    provider_id: str | None,
    provider_artist_id: str | None,
    enabled: bool,
) -> dict[str, Any]:
    """Persist an explicit artist watch toggle atomically in `<music_data_dir>/music_artist_watches.json`."""
    music_data_dir.mkdir(parents=True, exist_ok=True)
    watches = load_explicit_artist_watches(music_data_dir)
    parsed_prov, parsed_aid = _parse_artist_key(artist_key)
    eff_prov = (provider_id or parsed_prov or "").strip() or None
    eff_aid = (provider_artist_id or parsed_aid or "").strip() or None
    if eff_aid and not eff_prov:
        eff_prov = "youtube_music"
    record = {
        "artistKey": artist_key.strip(),
        "name": (name or "").strip(),
        "providerId": eff_prov,
        "providerArtistId": eff_aid,
        "enabled": bool(enabled),
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    watches[record["artistKey"]] = record
    target = music_data_dir / _ARTIST_WATCHES_FILENAME
    fd, tmp_name = tempfile.mkstemp(prefix=".music_watch_", suffix=".tmp", dir=str(music_data_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(watches, handle, indent=2, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, target)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.remove(tmp_name)
            except OSError:
                pass
    return record


def _collect_watched_artists(
    db_path: Path | None,
    music_data_dir: Path,
    service: NotificationsService,
) -> list[dict[str, str]]:
    """Collect watched artists from `catalogue.sqlite3`, explicit watch file, and `service.store`."""
    by_provider_key: dict[tuple[str, str], dict[str, str]] = {}
    disabled_keys: set[str] = set()
    disabled_pairs: set[tuple[str, str]] = set()

    # 1. Explicit watch file (takes precedence for explicit enable/disable toggles)
    explicit = load_explicit_artist_watches(music_data_dir)
    for key, rec in explicit.items():
        prov = str(rec.get("providerId") or "").strip()
        aid = str(rec.get("providerArtistId") or "").strip()
        if not (prov and aid):
            p2, a2 = _parse_artist_key(key)
            prov = prov or p2
            aid = aid or a2
        if aid and not prov:
            prov = "youtube_music"
        if not rec.get("enabled", False):
            disabled_keys.add(key)
            if prov and aid:
                disabled_pairs.add((prov, aid))
            continue
        if prov and aid:
            by_provider_key[(prov, aid)] = {
                "artistKey": key,
                "name": str(rec.get("name") or "").strip(),
                "providerId": prov,
                "providerArtistId": aid,
            }

    # 2. Followed artists synced to SQLite (`library_sync_entities`)
    if db_path is not None and db_path.is_file():
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(str(db_path))
            conn.row_factory = sqlite3.Row
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='library_sync_entities'"
                ).fetchall()
            }
            if "library_sync_entities" in tables:
                rows = conn.execute(
                    """SELECT entity_id, payload_json
                       FROM library_sync_entities
                       WHERE entity_type = 'saved_artist' AND deleted = 0"""
                ).fetchall()
                for row in rows:
                    entity_id = str(row["entity_id"] or "").strip()
                    raw_payload = row["payload_json"]
                    if not raw_payload:
                        continue
                    try:
                        payload = json.loads(raw_payload)
                    except Exception:
                        continue
                    if not isinstance(payload, dict):
                        continue
                    is_enabled = bool(
                        payload.get("notify_releases") is True
                        or payload.get("notificationsEnabled") is True
                        or payload.get("notifications_enabled") is True
                    )
                    if not is_enabled:
                        continue
                    artist_key = str(payload.get("artist_key") or entity_id).strip()
                    if artist_key in disabled_keys:
                        continue
                    ref = payload.get("ref") if isinstance(payload.get("ref"), dict) else {}
                    prov = str(
                        payload.get("providerId")
                        or payload.get("provider_id")
                        or ref.get("provider")
                        or ""
                    ).strip()
                    aid = str(
                        payload.get("providerArtistId")
                        or payload.get("provider_artist_id")
                        or ref.get("id")
                        or ""
                    ).strip()
                    if not (prov and aid):
                        p2, a2 = _parse_artist_key(artist_key)
                        prov = prov or p2
                        aid = aid or a2
                    if aid and not prov:
                        prov = "youtube_music"
                    if not (prov and aid) or (prov, aid) in disabled_pairs:
                        continue
                    if (prov, aid) not in by_provider_key:
                        by_provider_key[(prov, aid)] = {
                            "artistKey": artist_key,
                            "name": str(payload.get("name") or "").strip(),
                            "providerId": prov,
                            "providerArtistId": aid,
                        }
        except Exception as exc:
            logger.debug("Failed reading saved_artist sync entities: %s", exc)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    # 3. Explicit watch records in `service.store` (Notification Engine v2 SQLite store, if present)
    store = getattr(service, "store", None)
    if store is not None and callable(getattr(store, "list_targets", None)):
        try:
            targets = store.list_targets(kind="music_artist") or []
            for target in targets:
                if not isinstance(target, dict):
                    continue
                tkey = str(target.get("target_key") or "").strip()
                url_or_id = str(target.get("url_or_id") or "").strip()
                prov = str(target.get("source") or "").strip()
                aid = ""
                if ":" in url_or_id:
                    p2, a2 = url_or_id.split(":", 1)
                    prov = prov or p2.strip()
                    aid = a2.strip()
                else:
                    aid = url_or_id
                if aid and not prov:
                    prov = "youtube_music"
                if not (prov and aid) or (prov, aid) in disabled_pairs:
                    continue
                if tkey in disabled_keys:
                    continue
                if (prov, aid) not in by_provider_key:
                    by_provider_key[(prov, aid)] = {
                        "artistKey": tkey or f"{prov}:{aid}",
                        "name": str(target.get("display_name") or "").strip(),
                        "providerId": prov,
                        "providerArtistId": aid,
                    }
        except Exception as exc:
            logger.debug("Failed reading music_artist targets from service.store: %s", exc)

    return list(by_provider_key.values())


def _parse_artist_baseline(raw: str | None) -> dict[str, Any] | None:
    if not raw or not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict) and isinstance(parsed.get("seen"), list):
            return {
                "seen": [str(x) for x in parsed["seen"] if str(x).strip()],
                "maxYear": int(parsed["maxYear"]) if isinstance(parsed.get("maxYear"), int) else None,
                "maxDate": str(parsed["maxDate"]) if isinstance(parsed.get("maxDate"), str) else None,
            }
    except Exception:
        pass
    return None


def _extract_release_date_and_year(release: Any) -> tuple[datetime | None, int | None]:
    raw_date = getattr(release, "release_date", None)
    if raw_date is None and isinstance(release, dict):
        raw_date = release.get("release_date")
    parsed_dt = _parse_datetime_utc(raw_date) if isinstance(raw_date, str) else None

    raw_year = getattr(release, "year", None)
    if raw_year is None:
        raw_year = getattr(release, "release_year", None)
    if raw_year is None and isinstance(release, dict):
        raw_year = release.get("year") if release.get("year") is not None else release.get("release_year")
    year_int: int | None = None
    if isinstance(raw_year, int) and 1900 <= raw_year <= 2100:
        year_int = raw_year
    elif isinstance(raw_year, str) and raw_year.strip().isdigit():
        y = int(raw_year.strip())
        if 1900 <= y <= 2100:
            year_int = y
    if year_int is None and parsed_dt is not None:
        year_int = parsed_dt.year
    return parsed_dt, year_int


def _is_release_fresh(
    release_dt: datetime | None,
    release_year: int | None,
    *,
    now: datetime,
    baseline_max_year: int | None,
    baseline_max_date: datetime | None,
) -> bool:
    """Strict freshness gate for newly discovered music releases.

    - If full release_date is available: must be within 14 days of `now` (and not older than baseline_max_date).
    - If only release year is available: must be recent (current year, or previous year during first 14 days of Jan)
      AND >= baseline_max_year (never alert a 2-year-old album!).
    - If neither date nor year is available: reject to prevent catalog backfill spam.
    """
    if release_dt is not None:
        if release_dt < now - timedelta(days=_RELEASE_FRESHNESS_DAYS):
            return False
        if baseline_max_date is not None and release_dt < baseline_max_date:
            return False
        return True

    if release_year is not None:
        min_recent_year = now.year - 1 if now.timetuple().tm_yday <= _RELEASE_FRESHNESS_DAYS else now.year
        if release_year < min_recent_year:
            return False
        if baseline_max_year is not None and release_year < baseline_max_year:
            return False
        return True

    return False


async def _fetch_artist_releases(
    engine: MusicCatalogEngine,
    provider_id: str,
    provider_artist_id: str,
    ctx: Ctx,
) -> tuple[str | None, list[Album]]:
    """Fetch an artist's albums & singles via MusicCatalogEngine (never yt-dlp)."""
    releases_by_id: dict[str, Album] = {}
    artist_name: str | None = None

    detail_res = await engine.artist(provider_id, ctx, provider_artist_id, PageSpec(limit=20))
    detail = detail_res.data if detail_res is not None else None
    if detail is not None:
        artist_model = getattr(detail, "artist", None)
        if artist_model is not None:
            raw_artist_name = getattr(artist_model, "title", None) or getattr(artist_model, "name", None)
            if raw_artist_name:
                artist_name = str(raw_artist_name)
        for item in getattr(getattr(detail, "albums", None), "items", None) or []:
            if isinstance(item, Album):
                releases_by_id[item.ref.id] = item
        for item in getattr(getattr(detail, "singles_eps", None), "items", None) or []:
            if isinstance(item, Album):
                releases_by_id[item.ref.id] = item

    # Fallback to artist_section if artist() returned no albums/singles
    if not releases_by_id:
        for section in ("albums", "singles"):
            try:
                sec_res = await engine.artist_section(
                    provider_id, ctx, provider_artist_id, section, PageSpec(limit=20)
                )
                for item in getattr(getattr(sec_res, "data", None), "items", None) or []:
                    if isinstance(item, Album):
                        releases_by_id[item.ref.id] = item
            except Exception:
                continue

    return artist_name, list(releases_by_id.values())


def _is_podcast_episode_fresh(ep: dict[str, Any], now: datetime) -> bool:
    """Freshness gate: reject podcast episodes whose `published_at` / `pubDate` is older than 7 days."""
    raw_pub = ep.get("published_at") or ep.get("pubDate") or ep.get("pub_date")
    pub_dt = _parse_datetime_utc(str(raw_pub)) if raw_pub else None
    if pub_dt is None:
        return True
    return pub_dt >= now - timedelta(days=_PODCAST_FRESHNESS_DAYS)


async def poll_music_watches(
    service: NotificationsService,
    *,
    music_data_dir: Path | None = None,
    podcast_provider: PodcastRssCatalogProvider | None = None,
    catalog_engine: MusicCatalogEngine | None = None,
    safe_mode_enabled: Callable[[], bool] | None = None,
    refresh_feeds: bool = False,
    now_override: datetime | None = None,
) -> int:
    """Poll indexed podcast feeds and watched artists for new items with silent first baseline."""
    is_locked = bool(safe_mode_enabled()) if safe_mode_enabled else service._is_music_safe_mode_locked()
    if is_locked:
        return 0

    cfg = service.get_config(safe_mode_enabled=False)
    now = now_override or datetime.now(timezone.utc)
    if _is_quiet_active(cfg, now):
        return 0
    if not cfg.get("musicPodcastsEnabled", False) and not cfg.get("musicReleasesEnabled", False):
        return 0

    db_dir = music_data_dir or (service.data_dir / "music")
    db_path = _resolve_music_db_path(db_dir)
    lib = MusicLibrary(db_path) if db_path is not None else None

    poller_state = service.get_poller_state()
    baselines: dict[str, str] = dict(poller_state.get("musicWatchBaselines") or {})
    baselines_dirty = False
    lang = str(cfg.get("language") or "pt-BR")
    is_pt = lang.lower().startswith("pt")
    notified = 0

    # ── 1. Podcast RSS Episode Watching ───────────────────────────────────────
    if cfg.get("musicPodcastsEnabled", False) and lib is not None:
        active_podcast_provider = podcast_provider
        if refresh_feeds and active_podcast_provider is None:
            active_podcast_provider = PodcastRssCatalogProvider(lambda: lib)

        feeds = lib.list_podcast_feeds()
        for feed in feeds:
            feed_id = str(feed["feed_id"])
            if refresh_feeds and active_podcast_provider is not None:
                try:
                    from .runtime_lanes import get_watch_pool
                    await asyncio.get_running_loop().run_in_executor(
                        get_watch_pool(),
                        active_podcast_provider.add_or_refresh_feed,
                        str(feed["feed_url"]),
                    )
                except Exception as exc:
                    logger.debug("Podcast feed refresh skipped for %s: %s", feed_id, exc)

            episodes = lib.list_podcast_episodes(feed_id, limit=20, offset=0)
            if not episodes:
                continue
            latest = episodes[0]
            latest_id = str(latest["episode_id"])
            bkey = f"podcast:{feed_id}"
            prev_id = baselines.get(bkey)

            # First poll establishes silent baseline (zero spam on initial enable)
            if not prev_id:
                baselines[bkey] = latest_id
                baselines_dirty = True
                continue

            if prev_id == latest_id:
                continue

            new_eps: list[dict[str, Any]] = []
            prev_found = False
            for ep in episodes:
                if str(ep["episode_id"]) == prev_id:
                    prev_found = True
                    break
                new_eps.append(ep)

            baselines[bkey] = latest_id
            baselines_dirty = True

            if not prev_found:
                # Avoid batch fail-open for undated episodes when prev_id fell out of the window:
                # only accept episodes carrying a verified recent publication date.
                fresh_eps = []
                for ep in new_eps:
                    raw_pub = ep.get("published_at") or ep.get("pubDate") or ep.get("pub_date")
                    pub_dt = _parse_datetime_utc(str(raw_pub)) if raw_pub else None
                    if pub_dt is not None and pub_dt >= now - timedelta(days=_PODCAST_FRESHNESS_DAYS):
                        fresh_eps.append(ep)
            else:
                fresh_eps = [ep for ep in new_eps if _is_podcast_episode_fresh(ep, now)]
            if not fresh_eps:
                continue

            count = len(fresh_eps)
            show_title = str(feed.get("title") or "Podcast")
            newest_fresh_id = str(fresh_eps[0]["episode_id"])
            if count == 1:
                ep_title = str(fresh_eps[0].get("title") or "")
                title = show_title
                message = f"Novo episódio: {ep_title}" if is_pt else f"New episode: {ep_title}"
                route = f"#/music-lab?screen=episode&p=podcast_rss&id={quote(newest_fresh_id, safe='')}"
            else:
                title = show_title
                message = (
                    f"{count} novos episódios disponíveis."
                    if is_pt
                    else f"{count} new episodes available."
                )
                route = f"#/music-lab?screen=podcast&p=podcast_rss&id={quote(feed_id, safe='')}"

            await service.publish_notification(
                {
                    "id": f"music:podcast:{feed_id}:{newest_fresh_id}",
                    "title": title,
                    "message": message,
                    "category": "music",
                    "type": "info",
                    "linkViewId": "music-lab",
                    "musicRoute": route,
                    "i18nKey": "music.notif.new_episodes" if count > 1 else "music.notif.new_episode",
                    "i18nParams": {
                        "show": show_title,
                        "count": count,
                        "episode": str(fresh_eps[0].get("title") or ""),
                    },
                    "isNsfw": False,
                }
            )
            notified += 1

    # ── 2. Followed Artist Release Watching ───────────────────────────────────
    if cfg.get("musicReleasesEnabled", False):
        watched_artists = _collect_watched_artists(db_path, db_dir, service)
        if watched_artists:
            engine = catalog_engine
            if engine is None:
                registry = MusicCatalogRegistry()
                lib_factory = (lambda: lib) if lib is not None else (lambda: MusicLibrary(db_dir / "catalogue.sqlite3"))
                registry.register(YoutubeMusicCatalogProvider(lib_factory))
                engine = MusicCatalogEngine(
                    registry,
                    safe_mode_check=safe_mode_enabled or service._is_music_safe_mode_locked,
                )

            locale = "pt-BR" if is_pt else "en-US"
            ctx = Ctx(locale=locale, market="BR" if is_pt else "US", scope="loopback:poller")

            for artist in watched_artists:
                provider_id = artist["providerId"]
                provider_artist_id = artist["providerArtistId"]
                bkey = f"artist:{provider_id}:{provider_artist_id}"
                try:
                    fetched_name, releases = await _fetch_artist_releases(
                        engine, provider_id, provider_artist_id, ctx
                    )
                except Exception as exc:
                    logger.debug(
                        "Artist release poll skipped for %s:%s: %s",
                        provider_id,
                        provider_artist_id,
                        exc,
                    )
                    continue

                if not releases:
                    continue

                artist_name = artist["name"] or fetched_name or artist["artistKey"]
                prev_baseline = _parse_artist_baseline(baselines.get(bkey))

                all_ids: list[str] = []
                max_year: int | None = prev_baseline["maxYear"] if prev_baseline else None
                max_date_dt: datetime | None = (
                    _parse_datetime_utc(prev_baseline["maxDate"])
                    if prev_baseline and prev_baseline.get("maxDate")
                    else None
                )
                release_meta: list[tuple[Album, datetime | None, int | None]] = []
                for rel in releases:
                    rid = str(rel.ref.id)
                    all_ids.append(rid)
                    rdt, ryear = _extract_release_date_and_year(rel)
                    release_meta.append((rel, rdt, ryear))

                # First poll establishes silent baseline (zero spam of old discography)
                if prev_baseline is None:
                    for _, rdt, ryear in release_meta:
                        if ryear is not None and (max_year is None or ryear > max_year):
                            max_year = ryear
                        if rdt is not None and (max_date_dt is None or rdt > max_date_dt):
                            max_date_dt = rdt
                    baselines[bkey] = json.dumps(
                        {
                            "seen": all_ids[:_MAX_SEEN_RELEASE_IDS],
                            "maxYear": max_year,
                            "maxDate": max_date_dt.isoformat() if max_date_dt else None,
                        },
                        separators=(",", ":"),
                    )
                    baselines_dirty = True
                    continue

                seen_set = set(prev_baseline["seen"])
                new_fresh: list[tuple[Album, datetime | None, int | None]] = []
                new_seen_ids: list[str] = []

                for rel, rdt, ryear in release_meta:
                    rid = str(rel.ref.id)
                    if rid in seen_set:
                        continue
                    new_seen_ids.append(rid)
                    if _is_release_fresh(
                        rdt,
                        ryear,
                        now=now,
                        baseline_max_year=prev_baseline["maxYear"],
                        baseline_max_date=_parse_datetime_utc(prev_baseline.get("maxDate")),
                    ):
                        new_fresh.append((rel, rdt, ryear))

                if new_seen_ids:
                    updated_seen = list(dict.fromkeys(new_seen_ids + prev_baseline["seen"]))[:_MAX_SEEN_RELEASE_IDS]
                    for _, rdt, ryear in release_meta:
                        if ryear is not None and (max_year is None or ryear > max_year):
                            max_year = ryear
                        if rdt is not None and (max_date_dt is None or rdt > max_date_dt):
                            max_date_dt = rdt
                    baselines[bkey] = json.dumps(
                        {
                            "seen": updated_seen,
                            "maxYear": max_year,
                            "maxDate": max_date_dt.isoformat() if max_date_dt else None,
                        },
                        separators=(",", ":"),
                    )
                    baselines_dirty = True

                for rel, rdt, _ in new_fresh:
                    rel_id = str(rel.ref.id)
                    rel_title = str(rel.title)
                    rel_type = str(getattr(rel, "release_type", "album") or "album")
                    if rel_type in ("single", "ep"):
                        msg = (
                            f"Novo single de {artist_name}: {rel_title}"
                            if is_pt
                            else f"New single by {artist_name}: {rel_title}"
                        )
                    else:
                        msg = (
                            f"Novo lançamento de {artist_name}: {rel_title}"
                            if is_pt
                            else f"New release by {artist_name}: {rel_title}"
                        )
                    route = (
                        f"#/music-lab?screen=release"
                        f"&p={quote(provider_id, safe='')}"
                        f"&id={quote(rel_id, safe='')}"
                    )
                    thumb = rel.art.path if getattr(rel, "art", None) and getattr(rel.art, "path", None) else None
                    notif_item: dict[str, Any] = {
                        "id": f"music:release:{provider_id}:{rel_id}",
                        "title": artist_name,
                        "message": msg,
                        "category": "music",
                        "type": "info",
                        "linkViewId": "music-lab",
                        "musicRoute": route,
                        "i18nKey": "music.notif.new_release",
                        "i18nParams": {
                            "artist": artist_name,
                            "title": rel_title,
                            "releaseType": rel_type,
                        },
                        "isNsfw": False,
                    }
                    if thumb:
                        notif_item["thumbnailUrl"] = thumb
                    if rdt is not None:
                        notif_item["publishedAt"] = rdt.isoformat()
                    await service.publish_notification(notif_item)
                    notified += 1

    if baselines_dirty:
        service.update_poller_state(musicWatchBaselines=baselines)

    return notified


async def emit_music_import_notification(
    service: NotificationsService,
    *,
    job_id: str,
    title: str,
    matched: int,
    review: int,
    owner_scope: str = "loopback:default",
    safe_mode_enabled: bool = False,
) -> dict[str, Any] | None:
    """Emit one aggregated notification when a background import finishes or needs review."""
    if safe_mode_enabled or service._is_music_safe_mode_locked():
        return None
    cfg = service.get_config(safe_mode_enabled=False)
    if not cfg.get("musicImportsEnabled", True):
        return None
    if _is_quiet_active(cfg, datetime.now(timezone.utc)):
        return None

    is_pt = str(cfg.get("language") or "pt-BR").lower().startswith("pt")
    if review > 0:
        msg = (
            f"{matched} faixas prontas · {review} aguardando revisão."
            if is_pt
            else f"{matched} tracks ready · {review} awaiting review."
        )
        ntype = "warning"
    else:
        msg = (
            f"Importação concluída ({matched} faixas)."
            if is_pt
            else f"Import complete ({matched} tracks)."
        )
        ntype = "success"

    stored, _ = await service.publish_notification(
        {
            "id": f"music:import:{job_id}",
            "title": title or ("Importação de Música" if is_pt else "Music Import"),
            "message": msg,
            "category": "music",
            "type": ntype,
            "linkViewId": "music-lab",
            "musicRoute": "#/music-lab?screen=imports",
            "ownerScope": owner_scope,
            "i18nKey": "music.notif.import_review" if review > 0 else "music.notif.import_done",
            "i18nParams": {"matched": matched, "review": review},
            "isNsfw": False,
        }
    )
    return stored


__all__ = [
    "emit_music_import_notification",
    "load_explicit_artist_watches",
    "poll_music_watches",
    "save_explicit_artist_watch",
]
