"""FastAPI routes for self-hosted notifications, synced feed, Web Push, and ntfy."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Literal

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .notifications_pollers import (
    is_http_watchable_creator,
    poll_announcements,
    poll_app_updates,
    poll_creator_watch,
)
from .notifications_service import NotificationsService, get_notifications_service

_SSE_HEARTBEAT_SECONDS = 20.0


class NotificationsConfigUpdateRequest(BaseModel):
    creatorWatchEnabled: bool | None = None
    announcementsEnabled: bool | None = None
    updateAlertsEnabled: bool | None = None
    creatorWatchIntervalMinutes: int | None = None
    watchCadenceSeconds: int | None = None
    discreetLockScreen: bool | None = None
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


class CreatorMuteRequest(BaseModel):
    creatorUrl: str = Field(..., min_length=4)
    muted: bool


class PushSubscriptionRequest(BaseModel):
    subscription: dict[str, Any]
    deviceLabel: str = ""


class PushSubscriptionDeleteRequest(BaseModel):
    endpoint: str = Field(..., min_length=8)


class TestNotificationRequest(BaseModel):
    channel: Literal["web_push", "ntfy", "all"] = "all"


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

    def _svc() -> NotificationsService:
        return service if service is not None else get_notifications_service()

    @router.get("/config")
    async def get_notifications_config():
        return _svc().get_config()

    @router.put("/config")
    async def update_notifications_config(req: NotificationsConfigUpdateRequest):
        updates = req.model_dump(exclude_unset=True)
        try:
            return _svc().update_config(updates)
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
        return {"watchable": is_http_watchable_creator({"url": url, "source": source})}

    @router.get("/feed")
    async def get_notifications_feed():
        return {"notifications": _svc().get_feed()}

    @router.get("/health")
    async def get_notifications_health():
        return _svc().get_health()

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

    @router.delete("/feed")
    async def clear_notifications_feed():
        removed = _svc().clear_feed()
        return {"ok": True, "removed": removed}

    @router.delete("/feed/{notification_id}")
    async def delete_notification(notification_id: str):
        removed = _svc().dismiss_notification(notification_id)
        return {"ok": True, "removed": removed}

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
        result = await svc.dispatch_to_channels(item, channel=req.channel)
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
