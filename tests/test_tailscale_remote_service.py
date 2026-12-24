from __future__ import annotations

import json
import subprocess
import threading
import time
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server import tailscale_remote_service as ts_mod
from src.server.tailscale_remote_service import (
    TailscaleRemoteService,
    create_tailscale_remote_router,
)


def _proc(returncode: int = 0, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(args=["tailscale"], returncode=returncode, stdout=stdout, stderr=stderr)


def _status_json(backend_state: str = "Running", dns: str = "test-host.local.") -> str:
    return json.dumps({
        "BackendState": backend_state,
        "Self": {"DNSName": dns, "HostName": "test-host"},
    })


def _serve_json(port: int | None) -> str:
    if port is None:
        return json.dumps({})
    return json.dumps({
        "Web": {
            "test-host.local:443": {
                "Handlers": {"/": {"Proxy": f"localhost:{port}"}}
            }
        }
    })


def test_default_config_path_uses_real_runtime_paths_not_cwd(tmp_path, monkeypatch):
    app_base = tmp_path / "installed_app_data"
    wrong_cwd = tmp_path / "windows_system32"
    wrong_cwd.mkdir()
    monkeypatch.chdir(wrong_cwd)
    monkeypatch.setenv("IMAGEX_DATA_DIR", str(app_base))

    svc = TailscaleRemoteService(default_port=8100)
    assert svc.config_path == app_base.resolve() / "data" / "tailscale_remote.json"

    svc.save_config(enabled=True, port=8100)
    assert svc.config_path.is_file()
    assert not (wrong_cwd / "data" / "tailscale_remote.json").exists()
    assert svc.load_config() == {"enabled": True, "port": 8100}


def test_reconcile_on_startup_retries_in_background_until_tailscale_connects(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01, 0.01, 0.01))
    svc.save_config(enabled=True, port=8100)

    state = {"status_calls": 0, "serve_enabled": False}
    done = threading.Event()

    def fake_run_cli(_cli, args, timeout=5.0):
        if args[:2] == ["status", "--json"]:
            state["status_calls"] += 1
            if state["status_calls"] <= 2:
                return _proc(0, _status_json("Starting"))
            return _proc(0, _status_json("Running"))
        if args[:2] == ["serve", "status"]:
            return _proc(0, _serve_json(8100 if state["serve_enabled"] else None))
        if args[:2] == ["serve", "--bg"]:
            state["serve_enabled"] = True
            done.set()
            return _proc(0, "")
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        initial = svc.reconcile_on_startup(port=8100, blocking=True)
        assert initial["connected"] is False
        assert initial["serve_active"] is False

        assert done.wait(timeout=2.0), "Background reconcile thread did not activate Tailscale Serve"
        svc.stop_reconcile(timeout=1.0)
        assert state["serve_enabled"] is True


def test_reconcile_non_blocking_desktop_mode_restores_serve(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01, 0.01))
    svc.save_config(enabled=True, port=8100)

    state = {"attempts": 0, "serve_enabled": False}
    done = threading.Event()

    def fake_run_cli(_cli, args, timeout=5.0):
        if args[:2] == ["status", "--json"]:
            state["attempts"] += 1
            if state["attempts"] == 1:
                return _proc(1, "", "tailscaled not ready yet")
            return _proc(0, _status_json("Running"))
        if args[:2] == ["serve", "status"]:
            return _proc(0, _serve_json(8100 if state["serve_enabled"] else None))
        if args[:2] == ["serve", "--bg"]:
            state["serve_enabled"] = True
            done.set()
            return _proc(0, "")
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        res = svc.reconcile_on_startup(port=8100, blocking=False)
        assert res["reconciling"] is True
        assert done.wait(timeout=2.0), "Non-blocking reconcile did not restore Serve"
        svc.stop_reconcile(timeout=1.0)
        assert state["serve_enabled"] is True


def test_reconcile_stops_immediately_when_action_url_required(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01, 0.01, 0.01))
    svc.save_config(enabled=True, port=8100)

    serve_calls = 0

    def fake_run_cli(_cli, args, timeout=5.0):
        nonlocal serve_calls
        if args[:2] == ["status", "--json"]:
            return _proc(0, _status_json("Running"))
        if args[:2] == ["serve", "status"]:
            return _proc(0, _serve_json(None))
        if args[:2] == ["serve", "--bg"]:
            serve_calls += 1
            return _proc(1, "", "Serve authorization required")
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(ts_mod, "_serve_setup_url", return_value="needs-one-time-auth"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        res = svc.reconcile_on_startup(port=8100, blocking=True)
        assert res["action_url"] == "needs-one-time-auth"
        time.sleep(0.05)
        assert serve_calls == 1
        assert svc._reconcile_thread is None


def test_disable_serve_cancels_active_background_reconcile(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(5.0, 5.0))
    svc.save_config(enabled=True, port=8100)

    def fake_run_cli(_cli, args, timeout=5.0):
        if args[:2] == ["status", "--json"]:
            return _proc(0, _status_json("Stopped"))
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        svc.reconcile_on_startup(port=8100, blocking=True)
        thread = svc._reconcile_thread
        assert thread is not None and thread.is_alive()

        svc.disable_serve(port=8100)
        thread.join(timeout=1.0)
        assert not thread.is_alive()
        assert svc.load_config()["enabled"] is False


def test_reconcile_disabled_non_blocking_skips_cli(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01,))

    with patch.object(ts_mod, "find_tailscale_cli") as mock_cli:
        res = svc.reconcile_on_startup(port=8100, blocking=False)
        assert res["enabled_preference"] is False
        assert svc._reconcile_thread is None
        mock_cli.assert_not_called()


def test_deterministic_race_disable_serve_vs_reconcile_in_flight(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01,))
    svc.save_config(enabled=True, port=8100)

    in_status_probe = threading.Event()
    release_probe = threading.Event()
    serve_bg_calls = 0

    def fake_run_cli(_cli, args, timeout=5.0):
        nonlocal serve_bg_calls
        if args[:2] == ["status", "--json"]:
            if not in_status_probe.is_set():
                in_status_probe.set()
                release_probe.wait(timeout=2.0)
            return _proc(0, _status_json("Running"))
        if args[:2] == ["serve", "status"]:
            return _proc(0, _serve_json(None))
        if args[:2] == ["serve", "--bg"]:
            serve_bg_calls += 1
            return _proc(0, "")
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        svc.reconcile_on_startup(port=8100, blocking=False, schedule_retry=False)
        assert in_status_probe.wait(timeout=2.0)

        svc.disable_serve(port=8100)
        release_probe.set()
        svc.stop_reconcile(timeout=2.0)

        assert serve_bg_calls == 0
        assert svc.load_config()["enabled"] is False


def test_serve_json_targets_port_avoids_substring_false_positive():
    data = json.loads(_serve_json(8100))
    assert ts_mod._serve_json_targets_port(data, 8100) is True
    assert ts_mod._serve_json_targets_port(data, 810) is False
    assert ts_mod._serve_json_targets_port(data, 81) is False


def test_reconcile_already_active_skips_enable_and_thread(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01,))
    svc.save_config(enabled=True, port=8100)

    serve_bg_calls = 0

    def fake_run_cli(_cli, args, timeout=5.0):
        nonlocal serve_bg_calls
        if args[:2] == ["status", "--json"]:
            return _proc(0, _status_json("Running"))
        if args[:2] == ["serve", "status"]:
            return _proc(0, _serve_json(8100))
        if args[:2] == ["serve", "--bg"]:
            serve_bg_calls += 1
            return _proc(0, "")
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        res = svc.reconcile_on_startup(port=8100, blocking=True)
        assert res["serve_active"] is True
        assert serve_bg_calls == 0
        assert svc._reconcile_thread is None


def test_duplicate_non_blocking_reconcile_does_not_spawn_second_thread(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(5.0,))
    svc.save_config(enabled=True, port=8100)

    def fake_run_cli(_cli, args, timeout=5.0):
        if args[:2] == ["status", "--json"]:
            return _proc(0, _status_json("Stopped"))
        return _proc(0, "")

    with patch.object(ts_mod, "find_tailscale_cli", return_value="tailscale"), \
         patch.object(svc, "_run_cli", side_effect=fake_run_cli):
        svc.reconcile_on_startup(port=8100, blocking=False)
        first_thread = svc._reconcile_thread
        assert first_thread is not None
        svc.reconcile_on_startup(port=8100, blocking=False)
        assert svc._reconcile_thread is first_thread
        svc.stop_reconcile(timeout=1.0)


def test_reconcile_recovers_after_transient_exception_and_exhausts_cleanly(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100, retry_delays=(0.01, 0.01))
    svc.save_config(enabled=True, port=8100)

    calls = {"n": 0}

    def fake_reconcile_once(port):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("transient boom")
        return {"installed": True, "connected": False, "serve_active": False, "backend_state": "Stopped"}

    with patch.object(svc, "_reconcile_once", side_effect=fake_reconcile_once):
        svc.reconcile_on_startup(port=8100, blocking=False)
        thread = svc._reconcile_thread
        assert thread is not None
        thread.join(timeout=2.0)
        assert not thread.is_alive()
        assert calls["n"] == 3


def test_corrupted_config_falls_back_and_custom_port_and_save_error_handled(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    cfg_path.write_text("{corrupted-json", encoding="utf-8")

    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100)
    assert svc.load_config() == {"enabled": False, "port": 8100}

    svc.save_config(enabled=True, port=9200)
    with patch.object(ts_mod, "find_tailscale_cli", return_value=None):
        svc.disable_serve(port=None)
    assert svc.load_config() == {"enabled": False, "port": 9200}

    with patch.object(ts_mod, "find_tailscale_cli", return_value=None), \
         patch.object(ts_mod.os, "replace", side_effect=PermissionError("disk locked")):
        res = svc.disable_serve(port=None)
        assert res["error"] and "Falha ao salvar preferencia" in res["error"]


def test_router_status_toggle_loopback_remote_and_port_validation(tmp_path):
    cfg_path = tmp_path / "data" / "tailscale_remote.json"
    svc = TailscaleRemoteService(config_path=cfg_path, default_port=8100)
    app = FastAPI()
    app.include_router(create_tailscale_remote_router(service=svc))

    with patch.object(ts_mod, "find_tailscale_cli", return_value=None):
        local_client = TestClient(app, client=("127.0.0.1", 50000))
        r_status = local_client.get("/api/remote-access/tailscale/status")
        assert r_status.status_code == 200
        assert r_status.json()["port"] == 8100

        r_bad_port = local_client.post("/api/remote-access/tailscale/toggle", json={"enabled": True, "port": 70000})
        assert r_bad_port.status_code == 422

        r_ok = local_client.post("/api/remote-access/tailscale/toggle", json={"enabled": False, "port": 8100})
        assert r_ok.status_code == 200

        remote_client = TestClient(app, client=("100.64.0.5", 50000))
        r_forbidden = remote_client.post("/api/remote-access/tailscale/toggle", json={"enabled": True})
        assert r_forbidden.status_code == 403
