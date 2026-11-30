"""FastAPI routes for Windows desktop background tray settings and window actions."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .desktop_background_service import DesktopBackgroundService, get_desktop_background_service


class DesktopBackgroundConfigUpdate(BaseModel):
    closeBehavior: Literal["ask", "minimize_to_tray", "quit"] | None = None
    startWithWindows: bool | None = None
    desktopOsNotificationsEnabled: bool | None = None


class DesktopBackgroundActionRequest(BaseModel):
    action: Literal["show_window", "hide_to_tray", "quit"]


def create_desktop_background_router(service: DesktopBackgroundService | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/desktop", tags=["desktop-background"])

    def _svc() -> DesktopBackgroundService:
        return service if service is not None else get_desktop_background_service()

    @router.get("/background/config")
    async def get_background_config():
        return _svc().get_config()

    @router.put("/background/config")
    async def update_background_config(req: DesktopBackgroundConfigUpdate):
        updates = req.model_dump(exclude_unset=True)
        try:
            return _svc().update_config(updates)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @router.post("/background/action")
    async def trigger_background_action(req: DesktopBackgroundActionRequest):
        ok = _svc().perform_action(req.action)
        return {"ok": ok, "action": req.action}

    @router.post("/show-window")
    async def show_desktop_window():
        ok = _svc().perform_action("show_window")
        return {"ok": ok}

    return router
