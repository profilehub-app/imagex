"""Background poller & emitters for Music Hub N1 notifications (Phase 8 / F4 / N1).

Contract (Plano 2 §8 N1):
- Opt-in only (`musicPodcastsEnabled`, `musicReleasesEnabled`, `musicImportsEnabled`)
- First poll establishes a silent baseline in `poller_state["musicWatchBaselines"]`
- Subsequent polls deduplicate by `(subscription_key, editorial_id)` and aggregate batches
- Honors temporary silence (`musicQuietUntil`) and suspends immediately under Safe Mode
"""
from __future__ import annotations

from datetime import datetime, timezone
import logging
from pathlib import Path
from typing import Any, Callable

from .music_library import MusicLibrary
from .music_sources.podcast_rss import PodcastRssCatalogProvider
from .notifications_service import NotificationsService

logger = logging.getLogger("imagex_music_notifications")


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


async def poll_music_watches(
    service: NotificationsService,
    *,
    music_data_dir: Path | None = None,
    podcast_provider: PodcastRssCatalogProvider | None = None,
    safe_mode_enabled: Callable[[], bool] | None = None,
    refresh_feeds: bool = False,
) -> int:
    """Poll indexed podcast feeds (and release watches) for new items with silent first baseline."""
    is_locked = bool(safe_mode_enabled()) if safe_mode_enabled else service._is_music_safe_mode_locked()
    if is_locked:
        return 0

    cfg = service.get_config(safe_mode_enabled=False)
    now = datetime.now(timezone.utc)
    if _is_quiet_active(cfg, now):
        return 0
    if not cfg.get("musicPodcastsEnabled", False) and not cfg.get("musicReleasesEnabled", False):
        return 0

    db_dir = music_data_dir or (service.data_dir / "music")
    db_path = db_dir / "library.sqlite"
    if not db_path.exists():
        return 0

    lib = MusicLibrary(db_path)
    poller_state = service.get_poller_state()
    baselines: dict[str, str] = dict(poller_state.get("musicWatchBaselines") or {})
    baselines_dirty = False
    is_pt = str(cfg.get("language") or "pt-BR").lower().startswith("pt")
    notified = 0

    if cfg.get("musicPodcastsEnabled", False):
        feeds = lib.list_podcast_feeds()
        for feed in feeds:
            feed_id = str(feed["feed_id"])
            if refresh_feeds and podcast_provider is not None:
                try:
                    podcast_provider.add_or_refresh_feed(str(feed["feed_url"]))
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
            for ep in episodes:
                if str(ep["episode_id"]) == prev_id:
                    break
                new_eps.append(ep)

            baselines[bkey] = latest_id
            baselines_dirty = True
            if not new_eps:
                continue

            count = len(new_eps)
            show_title = str(feed.get("title") or "Podcast")
            if count == 1:
                ep_title = str(new_eps[0].get("title") or "")
                title = show_title
                message = (
                    f"Novo episódio: {ep_title}" if is_pt else f"New episode: {ep_title}"
                )
                route = f"#/music-lab?screen=episode&p=podcast_rss&id={latest_id}"
            else:
                title = show_title
                message = (
                    f"{count} novos episódios disponíveis."
                    if is_pt
                    else f"{count} new episodes available."
                )
                route = f"#/music-lab?screen=podcast&p=podcast_rss&id={feed_id}"

            await service.publish_notification(
                {
                    "id": f"music:podcast:{feed_id}:{latest_id}",
                    "title": title,
                    "message": message,
                    "category": "music",
                    "type": "info",
                    "linkViewId": "music-lab",
                    "musicRoute": route,
                    "i18nKey": "music.notif.new_episodes" if count > 1 else "music.notif.new_episode",
                    "i18nParams": {"show": show_title, "count": count, "episode": str(new_eps[0].get("title") or "")},
                    "isNsfw": False,
                }
            )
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


__all__ = ["emit_music_import_notification", "poll_music_watches"]
