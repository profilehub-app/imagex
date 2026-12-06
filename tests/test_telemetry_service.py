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
    service = TelemetryService(data_dir=tmp_path, api_key="")
    assert service.is_configured() is False
    assert service.get_config()["configured"] is False

    with patch("src.core.telemetry_service.urllib.request.urlopen") as mock_open:
        sent = service.ping_on_startup("6.0.0", today_utc="2026-12-06")

    assert sent == []
    mock_open.assert_not_called()


def test_first_launch_throttle_next_day_and_upgrade_events(tmp_path: Path):
    captured: list[dict] = []

    def _fake_urlopen(req, timeout=4):
        captured.append(json.loads(req.data.decode("utf-8")))
        return _OkResponse()

    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key", host="https://us.i.posthog.com")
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


def test_opt_out_stops_all_pings(tmp_path: Path):
    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key")
    cfg = service.set_enabled(False)
    assert cfg["enabled"] is False

    with patch("src.core.telemetry_service.urllib.request.urlopen") as mock_open:
        sent = service.ping_on_startup("6.0.0", today_utc="2026-12-06")

    assert sent == []
    mock_open.assert_not_called()


def test_network_failure_is_silent_and_retries_next_launch(tmp_path: Path):
    service = TelemetryService(data_dir=tmp_path, api_key="phc_test_key")
    with patch("src.core.telemetry_service.urllib.request.urlopen", side_effect=OSError("offline")):
        sent = service.ping_on_startup("6.0.0", today_utc="2026-12-06")
    assert sent == []

    # Because delivery failed, app_installed should still be pending on next launch
    events = service.determine_events("6.0.0", today_utc="2026-12-06")
    assert [name for name, _ in events] == ["app_installed", "app_active"]
