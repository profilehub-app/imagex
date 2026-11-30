from pathlib import Path
import pytest

from src.server.desktop_background_service import DesktopBackgroundService


def test_defaults_and_corrupt_config_recovery(tmp_path: Path):
    (tmp_path / "desktop_background_config.json").write_text("{corrupt", encoding="utf-8")
    svc = DesktopBackgroundService(data_dir=tmp_path)
    cfg = svc.get_config()
    assert cfg["closeBehavior"] == "ask"
    assert cfg["startWithWindows"] is False
    assert cfg["desktopOsNotificationsEnabled"] is True


def test_update_config_validates_close_behavior_and_syncs_startup(tmp_path: Path):
    startup_calls: list[bool] = []
    svc = DesktopBackgroundService(
        data_dir=tmp_path,
        startup_sync_fn=lambda enabled: (startup_calls.append(enabled), True)[1],
    )
    updated = svc.update_config({"closeBehavior": "minimize_to_tray", "startWithWindows": True})
    assert updated["closeBehavior"] == "minimize_to_tray"
    assert updated["startWithWindows"] is True
    assert startup_calls == [True]

    updated2 = svc.update_config({"startWithWindows": False})
    assert updated2["startWithWindows"] is False
    assert startup_calls == [True, False]

    with pytest.raises(ValueError):
        svc.update_config({"closeBehavior": "invalid_mode"})


def test_window_controller_actions_and_desktop_notification_hook(tmp_path: Path):
    svc = DesktopBackgroundService(data_dir=tmp_path)
    events: list[tuple] = []
    svc.register_controller(
        show_window=lambda: events.append(("show",)),
        hide_to_tray=lambda: events.append(("hide",)),
        quit_app=lambda: events.append(("quit",)),
        send_notification=lambda title, body: events.append(("notify", title, body)),
    )

    assert svc.perform_action("hide_to_tray") is True
    assert svc.perform_action("show_window") is True
    assert svc.send_desktop_notification("Hello", "World") is True
    assert svc.perform_action("quit") is True
    assert events == [
        ("hide",),
        ("show",),
        ("notify", "Hello", "World"),
        ("quit",),
    ]

    svc.update_config({"desktopOsNotificationsEnabled": False})
    assert svc.send_desktop_notification("Muted", "Should not send") is False


def test_desktop_background_router_endpoints(tmp_path: Path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.desktop_background_router import create_desktop_background_router

    startup_calls: list[bool] = []
    actions: list[str] = []
    svc = DesktopBackgroundService(
        data_dir=tmp_path,
        startup_sync_fn=lambda enabled: (startup_calls.append(enabled), True)[1],
    )
    svc.register_controller(
        show_window=lambda: actions.append("show_window"),
        hide_to_tray=lambda: actions.append("hide_to_tray"),
        quit_app=lambda: actions.append("quit"),
    )

    app = FastAPI()
    app.include_router(create_desktop_background_router(svc))
    client = TestClient(app)

    r_get = client.get("/api/desktop/background/config")
    assert r_get.status_code == 200
    assert r_get.json()["closeBehavior"] == "ask"
    assert r_get.json()["desktopHostActive"] is True

    r_put = client.put(
        "/api/desktop/background/config",
        json={"closeBehavior": "minimize_to_tray", "startWithWindows": True},
    )
    assert r_put.status_code == 200
    assert r_put.json()["closeBehavior"] == "minimize_to_tray"
    assert r_put.json()["startWithWindows"] is True
    assert startup_calls == [True]

    r_act = client.post("/api/desktop/background/action", json={"action": "hide_to_tray"})
    assert r_act.status_code == 200
    assert r_act.json() == {"ok": True, "action": "hide_to_tray"}

    r_show = client.post("/api/desktop/show-window")
    assert r_show.status_code == 200
    assert r_show.json() == {"ok": True}
    assert actions == ["hide_to_tray", "show_window"]


async def test_notifications_dispatch_sends_desktop_os_notification(tmp_path: Path, monkeypatch):
    from src.server import notifications_service as notif_mod
    from src.server.notifications_service import NotificationsService

    sent: list[tuple[str, str]] = []
    bg_svc = DesktopBackgroundService(data_dir=tmp_path)
    bg_svc.register_controller(
        show_window=lambda: None,
        hide_to_tray=lambda: None,
        quit_app=lambda: None,
        send_notification=lambda title, body: sent.append((title, body)),
    )
    monkeypatch.setattr(notif_mod, "get_desktop_background_service", lambda: bg_svc)

    notif_svc = NotificationsService(data_dir=tmp_path)
    summary = await notif_svc.dispatch_to_channels(
        {
            "id": "evt_desktop_1",
            "type": "announcement",
            "title": "New Update",
            "message": "Version 2.0 is ready.",
            "target": {"kind": "home"},
            "sensitive": False,
        },
        channel="desktop_os",
    )
    assert summary["desktopOsSent"] is True
    assert sent == [("New Update", "Version 2.0 is ready.")]
