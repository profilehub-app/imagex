"""Tests for Windows Desktop Global Overlay Hotkey, Mouse Keybind, and Conflict Detection."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.desktop_overlay_router import create_desktop_overlay_router
from src.server.desktop_overlay_service import (
    DEFAULT_OVERLAY_BINDING,
    DesktopOverlayService,
    parse_overlay_binding,
)


def test_parse_keyboard_and_mouse_bindings():
    assert parse_overlay_binding("alt+n")["canonical"] == "Alt+N"
    assert parse_overlay_binding("shift + ctrl + n")["canonical"] == "Ctrl+Shift+N"
    assert parse_overlay_binding("f9")["canonical"] == "F9"
    assert parse_overlay_binding("mouse4") == {
        "canonical": "Mouse4",
        "bindingType": "mouse",
        "modifiers": [],
        "modMask": 0,
        "key": "Mouse4",
        "vk": None,
    }
    assert parse_overlay_binding("Alt + XButton2")["canonical"] == "Alt+Mouse5"
    assert parse_overlay_binding("middle")["canonical"] == "Mouse3"


def test_parse_rejects_unsafe_or_unmodified_keys():
    with pytest.raises(ValueError, match="modifier_required_for_key"):
        parse_overlay_binding("N")
    with pytest.raises(ValueError, match="forbidden_primary_mouse_button"):
        parse_overlay_binding("Mouse1")
    with pytest.raises(ValueError, match="forbidden_primary_mouse_button"):
        parse_overlay_binding("RightClick")


def test_conflict_detection_internal_and_win32_os(tmp_path: Path):
    busy_vks = {ord("N")}

    def fake_probe(mod_mask: int, vk: int) -> tuple[bool, int]:
        if vk in busy_vks:
            return False, 1409
        return True, 0

    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=fake_probe,
    )
    assert svc.get_config()["binding"] == DEFAULT_OVERLAY_BINDING

    res_ctrl_k = svc.test_binding("Ctrl+K")
    assert res_ctrl_k["conflict"] is True
    assert res_ctrl_k["conflictSource"] == "imagex_internal"

    res_alt_n = svc.test_binding("Alt+N")
    assert res_alt_n["conflict"] is True
    assert res_alt_n["conflictSource"] == "os_or_other_app"
    assert res_alt_n["win32Error"] == 1409

    res_alt_m = svc.test_binding("Alt+M")
    assert res_alt_m["conflict"] is False
    assert res_alt_m["available"] is True

    updated = svc.update_config({"binding": "Mouse4"})
    assert updated["binding"] == "Mouse4"
    assert updated["bindingType"] == "mouse"


def test_overlay_router_endpoints(tmp_path: Path):
    toggled = {"count": 0}
    hide_calls: list[bool] = []

    def fake_probe(_mod_mask: int, vk: int) -> tuple[bool, int]:
        return (False, 1409) if vk == ord("Z") else (True, 0)

    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=fake_probe,
    )
    svc.register_controller(
        toggle_overlay=lambda: (toggled.__setitem__("count", toggled["count"] + 1) or True),
        hide_overlay=lambda restore_focus: (hide_calls.append(restore_focus) or True),
    )

    app = FastAPI()
    app.include_router(create_desktop_overlay_router(svc))
    client = TestClient(app)

    cfg = client.get("/api/desktop/overlay/config").json()
    assert cfg["binding"] == "Alt+N"
    assert cfg["supported"] is True

    conflict_resp = client.put("/api/desktop/overlay/config", json={"binding": "Alt+Z"})
    assert conflict_resp.status_code == 409
    assert conflict_resp.json()["detail"]["code"] == "HOTKEY_CONFLICT"

    ok_resp = client.put("/api/desktop/overlay/config", json={"binding": "Ctrl+Shift+M", "enabled": True})
    assert ok_resp.status_code == 200
    assert ok_resp.json()["binding"] == "Ctrl+Shift+M"

    assert client.post("/api/desktop/overlay/capture", json={"active": True}).json()["active"] is True
    assert svc.is_capture_mode_active() is True
    assert client.post("/api/desktop/overlay/capture", json={"active": False}).json()["active"] is False
    assert svc.is_capture_mode_active() is False

    assert client.post("/api/desktop/overlay/toggle").json()["ok"] is True
    assert client.post("/api/desktop/overlay/hide", json={"reason": "blur"}).json()["ok"] is True
    assert client.post("/api/desktop/overlay/hide", json={"reason": "esc"}).json()["ok"] is True
    assert toggled["count"] == 1
    assert hide_calls == [False, True]
