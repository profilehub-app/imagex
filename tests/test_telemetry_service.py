"""Isolated tests for privacy-first anonymous install/update/usage telemetry."""
from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from src.core.telemetry_service import TelemetryService


class _OkResponse:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def test_unconfigured_telemetry_never_sends(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("IMAGEX_POSTHOG_API_KEY", raising=False)
    service = TelemetryService(data_dir=tmp_path, api_key="", allow_source_mode=True)
    assert service.is_configured() is False
    assert service.get_config()["configured"] is False

    with patch("src.core.telemetry_service.urllib.request.urlopen") as mock_open:
        sent = service.ping_on_startup("6.0.0", today_utc="2026-12-06")

    assert sent == []
    mock_open.assert_not_called()


def test_source_mode_blocks_all_telemetry_by_default(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("IMAGEX_TELEMETRY_ALLOW_SOURCE", raising=False)
    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key")
    assert service.is_configured() is False
    cfg = service.get_config()
    assert cfg["configured"] is False
    assert cfg["installMode"] == "source"

    with patch("src.core.telemetry_service.urllib.request.urlopen") as mock_open:
        assert service.ping_on_startup("6.6.1", today_utc="2026-12-27") == []
        assert (
            service.ping_client_activity(
                client_id="anon-dev-browser-001",
                client_platform="web_desktop",
                current_version="6.6.1",
                today_utc="2026-12-27",
            )
            == []
        )
        async_res = service.ping_client_activity_async(
            client_id="anon-dev-browser-001",
            client_platform="web_desktop",
            current_version="6.6.1",
        )
        assert async_res["accepted"] is False
        assert async_res["configured"] is False
        off_cfg = service.set_enabled(False, current_version="6.6.1", async_emit=False)
        assert off_cfg["enabled"] is False
        assert off_cfg["configured"] is False

    mock_open.assert_not_called()


def test_source_mode_env_opt_in_and_installed_or_portable_modes_send(tmp_path: Path, monkeypatch):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    # Explicit env override enables sending in source mode
    monkeypatch.setenv("IMAGEX_TELEMETRY_ALLOW_SOURCE", "1")
    src_service = TelemetryService(data_dir=tmp_path / "src", api_key="phc_test_key")
    assert src_service.is_configured() is True

    # Without env override, installed and portable builds still send normally
    monkeypatch.delenv("IMAGEX_TELEMETRY_ALLOW_SOURCE", raising=False)
    for mode in ("installed", "portable"):
        with (
            patch("src.core.telemetry_service._detect_install_mode", return_value=mode),
            patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen),
        ):
            svc = TelemetryService(data_dir=tmp_path / mode, api_key="phc_test_key")
            assert svc.is_configured() is True
            sent = svc.ping_on_startup("6.6.1", today_utc="2026-12-27")
            assert sent == ["app_installed", "app_active"]

    assert len(captured) == 4
    assert {item["properties"]["install_mode"] for item in captured} == {"installed", "portable"}


def test_first_launch_throttle_next_day_and_upgrade_events(tmp_path: Path):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(
        data_dir=tmp_path,
        api_key="phc_test_key",
        host="https://us.i.posthog.com",
        allow_source_mode=True,
    )
    assert service.is_configured() is True

    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen):
        # 1) First launch: app_installed + app_active
        sent_first = service.ping_on_startup("6.0.0", today_utc="2026-12-06")
        assert sent_first == ["app_installed", "app_active"]

        # 2) Same day relaunch: throttled
        sent_same_day = service.ping_on_startup("6.0.0", today_utc="2026-12-06")
        assert sent_same_day == []

        # 3) Next day launch: app_active only
        sent_next_day = service.ping_on_startup("6.0.0", today_utc="2026-12-07")
        assert sent_next_day == ["app_active"]

        # 4) Version upgrade next day: app_updated + app_active
        sent_upgrade = service.ping_on_startup("6.1.0", today_utc="2026-12-08")
        assert sent_upgrade == ["app_updated", "app_active"]

    assert [item["event"] for item in captured] == [
        "app_installed",
        "app_active",
        "app_active",
        "app_updated",
        "app_active",
    ]
    distinct_ids = {item["distinct_id"] for item in captured}
    assert len(distinct_ids) == 1
    for item in captured:
        assert item["api_key"] == "phc_test_key"
        assert item["properties"]["$ip"] is None
        assert item["properties"]["$process_person_profile"] is False
    assert captured[3]["properties"]["previous_version"] == "6.0.0"
    assert captured[3]["properties"]["version"] == "6.1.0"


def test_opt_out_emits_single_disabled_event_and_stops_all_pings(tmp_path: Path):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)

    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen):
        # Transition True -> False sends ONE final anonymous telemetry_disabled signal
        cfg = service.set_enabled(
            False,
            current_version="6.5.0",
            client_platform="android_apk",
            async_emit=False,
        )
        assert cfg["enabled"] is False
        assert [item["event"] for item in captured] == ["telemetry_disabled"]
        assert captured[0]["properties"]["$ip"] is None
        assert captured[0]["properties"]["$process_person_profile"] is False
        assert captured[0]["properties"]["client_platform"] == "android_apk"
        assert captured[0]["properties"]["version"] == "6.5.0"

        # Repeated disable is idempotent (no duplicate telemetry_disabled)
        service.set_enabled(False, current_version="6.5.0", client_platform="android_apk", async_emit=False)
        assert len(captured) == 1

        # All subsequent startup and client pings are completely blocked
        sent_startup = service.ping_on_startup("6.5.0", today_utc="2026-12-21")
        sent_client = service.ping_client_activity(
            client_id="client-android-1234",
            client_platform="android_apk",
            current_version="6.5.0",
            is_standalone=True,
            used_offline=True,
            today_utc="2026-12-21",
        )
        assert sent_startup == []
        assert sent_client == []
        assert len(captured) == 1

        # Re-enabling emits one telemetry_enabled signal
        cfg_on = service.set_enabled(
            True,
            current_version="6.5.0",
            client_platform="ios_pwa",
            async_emit=False,
        )
        assert cfg_on["enabled"] is True
        assert [item["event"] for item in captured] == ["telemetry_disabled", "telemetry_enabled"]
        assert captured[1]["properties"]["client_platform"] == "ios_pwa"


def test_client_platform_daily_dedup_sanitization_and_privacy(tmp_path: Path):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)

    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen):
        assert service.ping_client_activity(
            client_id="anon-ios-device-001",
            client_platform="ios_pwa",
            current_version="6.5.0",
            is_standalone=True,
            used_offline=True,
            today_utc="2026-12-21",
        ) == ["client_active"]

        # Same device + same platform + same UTC day -> throttled
        assert service.ping_client_activity(
            client_id="anon-ios-device-001",
            client_platform="ios_pwa",
            current_version="6.5.0",
            is_standalone=True,
            used_offline=True,
            today_utc="2026-12-21",
        ) == []

        # Different device (Android APK) on same day -> allowed
        assert service.ping_client_activity(
            client_id="anon-android-device-002",
            client_platform="android_apk",
            current_version="6.5.0",
            is_standalone=True,
            used_offline=False,
            today_utc="2026-12-21",
        ) == ["client_active"]

        # Unknown/injected platform string is normalized to "unknown"
        assert service.ping_client_activity(
            client_id="anon-weird-device-003",
            client_platform="evil_platform_injection",
            current_version="6.5.0",
            today_utc="2026-12-21",
        ) == ["client_active"]

        # Next day for iOS device -> allowed again
        assert service.ping_client_activity(
            client_id="anon-ios-device-001",
            client_platform="ios_pwa",
            current_version="6.5.0",
            is_standalone=True,
            used_offline=False,
            today_utc="2026-12-22",
        ) == ["client_active"]

    assert len(captured) == 4
    assert [item["properties"]["client_platform"] for item in captured] == [
        "ios_pwa",
        "android_apk",
        "unknown",
        "ios_pwa",
    ]
    assert captured[0]["distinct_id"] == "anon-ios-device-001"
    assert captured[0]["properties"]["used_offline"] is True
    assert captured[0]["properties"]["is_standalone"] is True
    for item in captured:
        assert item["event"] == "client_active"
        assert item["properties"]["$ip"] is None
        assert item["properties"]["$process_person_profile"] is False


def test_concurrent_client_pings_deduplicated_to_single_event(tmp_path: Path):
    import threading, time

    captured: list[dict] = []
    lock = threading.Lock()

    def _slow_urlopen(req, timeout=4, context=None):
        time.sleep(0.05)
        with lock:
            captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)
    results: list[list[str]] = []
    barrier = threading.Barrier(2)

    def _worker():
        barrier.wait()
        res = service.ping_client_activity(
            client_id="anon-race-device-001",
            client_platform="android_apk",
            current_version="6.5.0",
            today_utc="2026-12-21",
        )
        results.append(res)

    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_slow_urlopen):
        t1 = threading.Thread(target=_worker)
        t2 = threading.Thread(target=_worker)
        t1.start()
        t2.start()
        t1.join()
        t2.join()

    assert len(captured) == 1
    assert sorted(len(r) for r in results) == [0, 1]


def test_offline_opt_out_retries_disabled_signal_once_and_stays_silent(tmp_path: Path):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)
    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=OSError("offline")):
        cfg = service.set_enabled(False, current_version="6.5.0", client_platform="ios_pwa", async_emit=False)
    assert cfg["enabled"] is False
    assert captured == []

    # Next startup when online flushes ONLY the single pending telemetry_disabled signal
    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen):
        flushed = service.ping_on_startup("6.5.0", today_utc="2026-12-21")
        again = service.ping_on_startup("6.5.0", today_utc="2026-12-22")

    assert flushed == ["telemetry_disabled"]
    assert again == []
    assert [c["event"] for c in captured] == ["telemetry_disabled"]
    assert captured[0]["properties"]["$ip"] is None
    assert captured[0]["properties"]["$process_person_profile"] is False


def test_network_failure_is_silent_and_retries_next_launch(tmp_path: Path):
    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)
    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=OSError("offline")):
        sent = service.ping_on_startup("6.0.0", today_utc="2026-12-06")
    assert sent == []

    # Because delivery failed, app_installed should still be pending on next launch
    events = service.determine_events("6.0.0", today_utc="2026-12-06")
    assert [name for name, _ in events] == ["app_installed", "app_active"]


def test_legacy_v640_state_schema_loads_and_preserves_opt_out(tmp_path: Path):
    state_file = tmp_path / "telemetry.json"
    state_file.write_text(
        json.dumps(
            {
                "install_id": "26299910-3b45-434a-84d9-be459e4a26a9",
                "enabled": False,
                "first_seen_at": "2026-12-06T06:17:03+00:00",
                "last_reported_version": "6.4.0",
                "last_active_date": "2026-12-20",
            }
        ),
        encoding="utf-8",
    )
    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)
    with patch("src.core.telemetry_service.urllib.request.urlopen") as mock_open:
        assert service.ping_on_startup("6.5.0", today_utc="2026-12-21") == []
        assert (
            service.ping_client_activity(
                client_id="anon-legacy-device-1",
                client_platform="windows_desktop",
                current_version="6.5.0",
                today_utc="2026-12-21",
            )
            == []
        )
    mock_open.assert_not_called()
    assert service.get_config()["enabled"] is False


def test_telemetry_api_routes_and_android_pna_preflight(tmp_path: Path, monkeypatch):
    from fastapi.testclient import TestClient
    import src.core.telemetry_service as telemetry_mod
    import src.server.server as server_mod

    isolated = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", allow_source_mode=True)
    monkeypatch.setattr(telemetry_mod, "_TELEMETRY_SERVICE", isolated)
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4, context=None):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    # Run daemon threads synchronously for deterministic route assertions
    class _SyncThread:
        def __init__(self, target, args=(), kwargs=None, **_opts):
            self._target = target
            self._args = args
            self._kwargs = kwargs or {}

        def start(self):
            self._target(*self._args, **self._kwargs)

    with (
        patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=_fake_urlopen),
        patch("src.core.telemetry_service.threading.Thread", _SyncThread),
    ):
        client = TestClient(server_mod.app)

        # Android APK Private Network Access OPTIONS preflight
        preflight = client.options(
            "/api/telemetry/client-ping",
            headers={
                "Origin": "https://appassets.androidplatform.net",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type",
                "Access-Control-Request-Private-Network": "true",
            },
        )
        assert preflight.status_code == 200
        assert preflight.headers.get("access-control-allow-private-network") == "true"

        cfg = client.get("/api/telemetry/config")
        assert cfg.status_code == 200
        assert cfg.json()["enabled"] is True
        assert cfg.json()["configured"] is True

        ping = client.post(
            "/api/telemetry/client-ping",
            json={
                "client_id": "anon-route-android-01",
                "client_platform": "android_apk",
                "is_standalone": True,
                "used_offline": True,
            },
        )
        assert ping.status_code == 200
        assert ping.json() == {
            "accepted": True,
            "enabled": True,
            "configured": True,
            "client_platform": "android_apk",
        }

        off = client.post(
            "/api/telemetry/config",
            json={"enabled": False, "client_platform": "android_apk"},
        )
        assert off.status_code == 200
        assert off.json()["enabled"] is False

        blocked = client.post(
            "/api/telemetry/client-ping",
            json={
                "client_id": "anon-route-ios-02",
                "client_platform": "ios_pwa",
                "is_standalone": True,
                "used_offline": False,
            },
        )
        assert blocked.status_code == 200
        assert blocked.json()["accepted"] is False
        assert blocked.json()["enabled"] is False

    assert [item["event"] for item in captured] == ["client_active", "telemetry_disabled"]
    assert captured[0]["properties"]["client_platform"] == "android_apk"
    assert captured[0]["properties"]["used_offline"] is True
    assert captured[1]["properties"]["client_platform"] == "android_apk"
    for item in captured:
        assert item["properties"]["$ip"] is None
        assert item["properties"]["$process_person_profile"] is False
