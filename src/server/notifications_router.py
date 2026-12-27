"""FastAPI routes for self-hosted notifications, synced feed, Web Push, and ntfy."""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .notifications_pollers import (
    ensure_watchable_connector_for_url,
    is_http_watchable_creator,
    poll_announcements,
    poll_app_updates,
    poll_creator_watch,
    sync_watch_targets_from_favorites,
)
from .notifications_service import NotificationsService, _normalize_url, get_notifications_service
from .x_watch_adapter import get_x_session_status

_SSE_HEARTBEAT_SECONDS = 20.0
_CHECK_ONE_COOLDOWN_SECONDS = 30.0


def _norm_target_url(url: str) -> str:
    return _normalize_url(url)


def _serialize_target(row: dict[str, Any], svc: NotificationsService) -> dict[str, Any]:
    tk = str(row.get("target_key") or "")
    seen_count = 0
    try:
        seen_count = int(svc.store.count_seen(tk) or 0)
    except Exception:
        seen_count = 0
    return {
        "targetKey": tk,
        "kind": str(row.get("kind") or "creator"),
        "url": str(row.get("url_or_id") or ""),
        "displayName": str(row.get("display_name") or ""),
        "source": str(row.get("source") or ""),
        "avatarUrl": str(row.get("avatar_url") or ""),
        "adapter": str(row.get("adapter") or ""),
        "tier": str(row.get("tier") or "tier_b"),
        "isNsfw": bool(row.get("is_nsfw", False)),
        "paused": bool(row.get("paused", False)),
        "watchedSections": list(row.get("watched_sections") or []),
        "resolvedFeedUrl": str(row.get("resolved_feed_url") or ""),
        "resolvedChannelId": str(row.get("resolved_channel_id") or ""),
        "lastKnownPage": int(row.get("last_known_page") or 1),
        "lastCheckedAt": row.get("last_checked_at"),
        "nextCheckAt": row.get("next_check_at"),
        "lastNewItemAt": row.get("last_new_item_at"),
        "lastStatus": str(row.get("last_status") or "pending"),
        "errorStreak": int(row.get("error_streak") or 0),
        "lastError": row.get("last_error") or "",
        "consecutive304": int(row.get("consecutive_304") or 0),
        "cadenceSeconds": int(row.get("cadence_seconds") or 1800),
        "seenCount": seen_count,
    }


def _is_target_blocked_in_safe_mode(row: dict[str, Any], svc: NotificationsService) -> bool:
    try:
        locked = bool(svc._is_safe_mode_locked())
    except Exception:
        locked = True
    if not locked:
        return False
    if bool(row.get("is_nsfw")):
        return True
    url = str(row.get("url_or_id") or "")
    try:
        return bool(svc._is_creator_url_nsfw(url))
    except Exception:
        return False


class NotificationsConfigUpdateRequest(BaseModel):
    creatorWatchEnabled: bool | None = None
    announcementsEnabled: bool | None = None
    updateAlertsEnabled: bool | None = None
    creatorWatchIntervalMinutes: int | None = None
    watchCadenceSeconds: int | None = None
    discreetLockScreen: bool | None = None
    quietHoursEnabled: bool | None = None
    quietHoursStart: str | None = None
    quietHoursEnd: str | None = None
    xAuthenticatedWatchEnabled: bool | None = None
    ntfyEnabled: bool | None = None
    ntfyServerUrl: str | None = None
    ntfyTopic: str | None = None
    ntfyToken: str | None = None
    language: str | None = None
    mutedCreators: list[str] | None = None
    musicReleasesEnabled: bool | None = None
    musicPodcastsEnabled: bool | None = None
    musicImportsEnabled: bool | None = None
    musicQuietUntil: str | None = None


class CheckOneTargetRequest(BaseModel):
    targetKey: str | None = None
    url: str | None = None


class UpdateTargetRequest(BaseModel):
    targetKey: str = Field(..., min_length=1)
    paused: bool | None = None
    watchedSections: list[str] | None = None
    resetBaseline: bool | None = None


class MarkReadRequest(BaseModel):
    isRead: bool = True


class CreatorMuteRequest(BaseModel):
    creatorUrl: str = Field(..., min_length=4)
    muted: bool


class PushSubscriptionRequest(BaseModel):
    subscription: dict[str, Any]
    deviceLabel: str = ""


class PushSubscriptionDeleteRequest(BaseModel):
    endpoint: str = Field(..., min_length=8)


class TestNotificationRequest(BaseModel):
    channel: Literal["web_push", "ntfy", "desktop_os", "all"] = "all"


class DispatchClientEventRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    message: str = Field(default="", max_length=1000)
    type: Literal["info", "success", "warning", "error"] = "info"
    category: Literal["local", "creator", "announcement", "update", "music"] = "local"
    tag: str | None = Field(default=None, max_length=120)
    linkViewId: str | None = Field(default=None, max_length=120)
    isNsfw: bool = False
    persistFeed: bool = False
    channel: Literal["web_push", "ntfy", "desktop_os", "all"] = "all"


def create_notifications_router(
    service: NotificationsService | None = None,
    current_version: str = "5.10.2",
) -> APIRouter:
    """Create the /api/notifications router bound to the provided or singleton service."""
    router = APIRouter(prefix="/api/notifications", tags=["notifications"])
    _check_one_last_run: dict[str, float] = {}

    def _svc() -> NotificationsService:
        return service if service is not None else get_notifications_service()

    @router.get("/config")
    async def get_notifications_config():
        return await asyncio.to_thread(_svc().get_config)

    @router.put("/config")
    async def update_notifications_config(req: NotificationsConfigUpdateRequest):
        updates = req.model_dump(exclude_unset=True)
        try:
            return await asyncio.to_thread(_svc().update_config, updates)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/creators/mute")
    async def set_creator_muted(req: CreatorMuteRequest):
        try:
            return _svc().toggle_creator_muted(req.creatorUrl, req.muted)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/creator-watchable")
    async def check_creator_watchable(url: str = Query(..., min_length=4), source: str = Query(default="")):
        watchable = is_http_watchable_creator({"url": url, "source": source})
        if not watchable:
            watchable = await ensure_watchable_connector_for_url(url, source)
        return {"watchable": watchable}

    @router.get("/feed")
    async def get_notifications_feed():
        return {"notifications": await asyncio.to_thread(_svc().get_feed)}

    @router.get("/health")
    async def get_notifications_health():
        return await asyncio.to_thread(_svc().get_health)

    @router.get("/stream")
    async def stream_notifications(request: Request):
        svc = _svc()

        def _is_blocked_in_safe_mode(notif: dict[str, Any]) -> bool:
            try:
                locked = bool(svc._is_safe_mode_locked())
            except Exception:
                locked = True
            try:
                music_locked = bool(svc._is_music_safe_mode_locked())
            except Exception:
                music_locked = True
            if locked and notif.get("isNsfw"):
                return True
            if music_locked and notif.get("category") == "music":
                return True
            return False

        async def _event_generator():
            queue = svc.subscribe_sse()
            try:
                yield 'event: ready\ndata: {"ok": true}\n\n'
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        msg = await asyncio.wait_for(queue.get(), timeout=_SSE_HEARTBEAT_SECONDS)
                    except asyncio.TimeoutError:
                        yield ": heartbeat\n\n"
                        continue

                    event_name = str(msg.get("event") or "message")
                    data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
                    if event_name == "notification":
                        notif = data.get("notification")
                        if not isinstance(notif, dict) or _is_blocked_in_safe_mode(notif):
                            continue

                    payload_json = json.dumps(data, ensure_ascii=False)
                    yield f"event: {event_name}\ndata: {payload_json}\n\n"
            finally:
                svc.unsubscribe_sse(queue)

        return StreamingResponse(
            _event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @router.post("/mark-read")
    async def mark_notifications_read():
        updated = _svc().mark_all_read()
        return {"ok": True, "updated": updated}

    @router.post("/feed/{notification_id}/read")
    async def mark_single_notification_read(
        notification_id: str,
        req: MarkReadRequest | None = Body(default=None),
    ):
        desired = req.isRead if req is not None else True
        updated = _svc().mark_read(notification_id, is_read=desired)
        return {"ok": True, "updated": updated}

    @router.delete("/feed")
    async def clear_notifications_feed(read_only: bool = Query(default=False)):
        svc = _svc()
        removed = svc.clear_read_only() if read_only else svc.clear_feed()
        return {"ok": True, "removed": removed}

    @router.delete("/feed/{notification_id}")
    async def delete_notification(notification_id: str):
        removed = _svc().dismiss_notification(notification_id)
        return {"ok": True, "removed": removed}

    @router.get("/x-session-status")
    async def x_session_status():
        try:
            return get_x_session_status()
        except Exception:
            return {"connected": False, "hasSavedProfile": False, "tier": "tier_c"}

    @router.get("/targets")
    async def list_notification_targets():
        svc = _svc()
        # Keep watch_targets synchronized from favorites even when creatorWatchEnabled=False
        try:
            sync_watch_targets_from_favorites(svc)
        except Exception:
            pass
        rows = svc.store.list_targets(kind="creator")
        visible = [_serialize_target(r, svc) for r in rows if not _is_target_blocked_in_safe_mode(r, svc)]
        try:
            locked = bool(svc._is_safe_mode_locked())
        except Exception:
            locked = True
        try:
            quotas = svc.store.list_host_quotas()
        except Exception:
            quotas = []
        if locked and quotas:
            visible_hosts = {
                (urlsplit(str(t.get("url") or "")).hostname or "").lower().removeprefix("www.")
                for t in visible
            }
            safe_common_hosts = {"youtube.com", "x.com", "pinterest.com", "api.imgur.com", "imgur.com"}
            filtered_quotas: list[dict[str, Any]] = []
            for q in quotas:
                qh = str(q.get("host") or "").strip().lower().removeprefix("www.")
                if not qh:
                    continue
                if qh in visible_hosts or qh in safe_common_hosts:
                    filtered_quotas.append(q)
                    continue
                try:
                    if not bool(svc._is_creator_url_nsfw(f"https://{qh}/")):
                        filtered_quotas.append(q)
                except Exception:
                    pass
            quotas = filtered_quotas
        try:
            x_sess = get_x_session_status()
        except Exception:
            x_sess = {"connected": False, "hasSavedProfile": False, "tier": "tier_c"}
        return {
            "targets": visible,
            "hostQuotas": quotas,
            "xSession": x_sess,
        }

    @router.post("/targets/check-one")
    async def check_single_target(req: CheckOneTargetRequest):
        svc = _svc()
        raw_tk = (req.targetKey or "").strip()
        raw_url = (req.url or "").strip()
        if not raw_tk and not raw_url:
            raise HTTPException(status_code=400, detail="targetKey or url is required")
        resolved_tk = raw_tk or f"creator:{_norm_target_url(raw_url)}"
        trow = svc.store.get_target(resolved_tk)
        if trow is None and raw_url:
            trow = svc.store.get_target(_norm_target_url(raw_url))
            if trow is not None:
                resolved_tk = str(trow["target_key"])
        if trow is not None and _is_target_blocked_in_safe_mode(trow, svc):
            raise HTTPException(status_code=403, detail="Target blocked in Safe Mode")
        if trow is None and raw_url:
            try:
                if bool(svc._is_safe_mode_locked()) and bool(svc._is_creator_url_nsfw(raw_url)):
                    raise HTTPException(status_code=403, detail="Target blocked in Safe Mode")
            except HTTPException:
                raise
            except Exception:
                pass

        now_mono = time.monotonic()
        prev_mono = _check_one_last_run.get(resolved_tk)
        if prev_mono is not None and (now_mono - prev_mono) < _CHECK_ONE_COOLDOWN_SECONDS:
            retry_after = int(_CHECK_ONE_COOLDOWN_SECONDS - (now_mono - prev_mono)) + 1
            raise HTTPException(
                status_code=429,
                detail=f"Please wait {retry_after}s before checking this target again",
                headers={"Retry-After": str(retry_after)},
            )
        _check_one_last_run[resolved_tk] = now_mono

        res = await poll_creator_watch(
            svc,
            target_key=resolved_tk,
            due_only=False,
            delay_seconds=0,
            return_details=True,
        )
        assert isinstance(res, dict)
        serialized_target = _serialize_target(res["target"], svc) if isinstance(res.get("target"), dict) else None
        return {
            "ok": bool(res.get("ok", True)),
            "target": serialized_target,
            "freshCount": int(res.get("freshCount", 0)),
            "status": str(res.get("status") or "ok"),
            "durationMs": int(res.get("durationMs", 0)),
        }

    @router.patch("/targets")
    async def update_notification_target(req: UpdateTargetRequest):
        svc = _svc()
        tk = req.targetKey.strip()
        existing = svc.store.get_target(tk)
        if existing is None:
            raise HTTPException(status_code=404, detail="Target not found")
        if _is_target_blocked_in_safe_mode(existing, svc):
            raise HTTPException(status_code=403, detail="Target blocked in Safe Mode")

        if req.resetBaseline:
            svc.store.reset_target_baseline(tk)
            # Clear legacy JSON baseline entry so it never resurrects on the next poll
            try:
                norm_u = _norm_target_url(str(existing.get("url_or_id") or tk.removeprefix("creator:")))
                pstate = svc.get_poller_state()
                c_bases = dict(pstate.get("creatorWatchBaselines") or {})
                changed = False
                for k_drop in (norm_u, f"{norm_u}#sort_latest_v2", tk, str(existing.get("url_or_id") or "")):
                    if k_drop and k_drop in c_bases:
                        c_bases.pop(k_drop, None)
                        changed = True
                if changed:
                    svc.update_poller_state(creatorWatchBaselines=c_bases)
            except Exception:
                pass

        upsert_kwargs: dict[str, Any] = {}
        if req.paused is not None:
            upsert_kwargs["paused"] = bool(req.paused)
        if req.watchedSections is not None:
            upsert_kwargs["watched_sections"] = [str(s).strip().lower() for s in req.watchedSections if str(s).strip()]

        if upsert_kwargs:
            updated = svc.store.upsert_target(tk, **upsert_kwargs)
        else:
            updated = svc.store.get_target(tk) or existing

        if req.paused is not None:
            # Keep mutedCreators synchronized with watch_targets.paused
            try:
                target_url = str(existing.get("url_or_id") or "")
                if target_url:
                    svc.toggle_creator_muted(target_url, bool(req.paused))
            except Exception:
                pass

        if req.paused is False or req.resetBaseline:
            svc.trigger_scheduler_wakeup("target_updated")
        return {"ok": True, "target": _serialize_target(updated, svc)}

    @router.get("/events")
    async def list_notification_events(
        targetKey: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=500),
    ):
        svc = _svc()
        events = svc.store.list_watch_events(target_key=targetKey, limit=limit)
        try:
            locked = bool(svc._is_safe_mode_locked())
        except Exception:
            locked = True
        if locked:
            target_cache: dict[str, bool] = {}
            filtered: list[dict[str, Any]] = []
            for ev in events:
                tk = str(ev.get("targetKey") or "")
                if tk not in target_cache:
                    trow = svc.store.get_target(tk)
                    if trow is not None:
                        target_cache[tk] = _is_target_blocked_in_safe_mode(trow, svc)
                    else:
                        raw_url = tk.removeprefix("creator:")
                        try:
                            target_cache[tk] = bool(svc._is_creator_url_nsfw(raw_url))
                        except Exception:
                            target_cache[tk] = True
                if not target_cache[tk]:
                    filtered.append(ev)
            events = filtered
        return {"events": events}

    @router.get("/vapid-public-key")
    async def get_vapid_public_key():
        pair = _svc().get_vapid_keys()
        return {"publicKey": pair.public_key_b64}

    @router.get("/subscriptions")
    async def list_push_subscriptions():
        return {"subscriptions": _svc().list_subscriptions()}

    @router.post("/subscriptions")
    async def register_push_subscription(req: PushSubscriptionRequest):
        try:
            saved = _svc().add_subscription(req.subscription, req.deviceLabel)
            return {"ok": True, "subscription": saved}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.delete("/subscriptions")
    async def unregister_push_subscription(req: PushSubscriptionDeleteRequest = Body(...)):
        removed = _svc().remove_subscription(req.endpoint)
        return {"ok": True, "removed": removed}

    @router.post("/test")
    async def send_test_notification(req: TestNotificationRequest):
        svc = _svc()
        cfg = svc.get_config(safe_mode_enabled=False)
        is_pt = str(cfg.get("language") or "en-US").lower().startswith("pt")
        item = {
            "id": "imagex-test-push",
            "title": "Teste do ImageX" if is_pt else "ImageX Test Alert",
            "message": (
                "Notificações funcionando diretamente do seu servidor local."
                if is_pt
                else "Notifications are working directly from your local server."
            ),
            "category": "local",
            "isNsfw": False,
        }
        result = await svc.dispatch_to_channels(item, channel=req.channel, ignore_quiet_hours=True)
        return {"ok": True, **result}

    @router.post("/dispatch-client-event")
    async def dispatch_client_event(req: DispatchClientEventRequest):
        title = req.title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="title must not be blank")
        return await _svc().dispatch_client_event(
            title=title,
            message=req.message,
            type=req.type,
            category=req.category,
            tag=req.tag,
            link_view_id=req.linkViewId,
            is_nsfw=req.isNsfw,
            persist_feed=req.persistFeed,
            channel=req.channel,
        )

    @router.post("/check-now")
    async def run_notification_checks_now():
        svc = _svc()
        announcements_added = await poll_announcements(svc, current_version)
        update_notified = await poll_app_updates(svc, current_version)
        creator_alerts = await poll_creator_watch(svc)
        music_alerts = 0
        try:
            from .music_notifications_poller import poll_music_watches

            music_alerts = int(await poll_music_watches(svc, refresh_feeds=True) or 0)
        except Exception:
            music_alerts = 0
        return {
            "ok": True,
            "announcementsAdded": announcements_added,
            "updateNotified": update_notified,
            "creatorAlerts": creator_alerts,
            "musicAlerts": music_alerts,
        }

    return router
