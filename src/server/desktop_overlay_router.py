"""FastAPI routes for Windows Desktop Global Overlay Hotkey & Mouse Keybind."""

from __future__ import annotations

import json
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .desktop_overlay_service import DesktopOverlayService, get_desktop_overlay_service


class DesktopOverlayConfigUpdate(BaseModel):
    enabled: bool | None = None
    binding: str | None = None


class DesktopOverlayTestRequest(BaseModel):
    binding: str


class DesktopOverlayHideRequest(BaseModel):
    reason: Literal["blur", "esc", "hotkey", "close"] = "close"


class DesktopOverlayCaptureRequest(BaseModel):
    active: bool


def create_desktop_overlay_router(service: DesktopOverlayService | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/desktop/overlay", tags=["desktop-overlay"])

    def _svc() -> DesktopOverlayService:
        return service if service is not None else get_desktop_overlay_service()

    @router.get("/config")
    async def get_overlay_config():
        return _svc().get_config()

    @router.put("/config")
    async def update_overlay_config(req: DesktopOverlayConfigUpdate):
        updates = req.model_dump(exclude_unset=True)
        try:
            return _svc().update_config(updates)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            detail: object = str(exc)
            try:
                detail = json.loads(str(exc))
            except Exception:
                pass
            raise HTTPException(status_code=409, detail=detail) from exc

    @router.post("/test")
    async def test_overlay_binding(req: DesktopOverlayTestRequest):
        return _svc().test_binding(req.binding)

    @router.post("/capture")
    async def set_overlay_capture_mode(req: DesktopOverlayCaptureRequest):
        _svc().set_capture_mode(req.active)
        return {"ok": True, "active": req.active}

    @router.post("/toggle")
    async def toggle_overlay():
        return _svc().toggle_overlay_with_status(require_game=True)

    @router.post("/preview")
    async def preview_overlay():
        return _svc().preview_overlay_with_status()

    @router.post("/hide")
    async def hide_overlay(req: DesktopOverlayHideRequest | None = None):
        reason = req.reason if req is not None else "close"
        # Never steal focus back to prev_hwnd when user clicked another window (blur)
        ok = _svc().hide_overlay(restore_focus=(reason != "blur"))
        return {"ok": ok, "reason": reason}

    return router
