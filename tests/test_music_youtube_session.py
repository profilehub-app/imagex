"""Pytest suite for Etapa 3 (Trilha B) — Optional Local YouTube Session (T-B1 through T-B6)."""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from urllib.parse import urlunsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_router import create_music_router
from src.server.music_sources import youtube_session as ys


_LOOPBACK_BASE = urlunsplit(("http", "127.0.0.1", "", "", ""))
_EVIL_ORIGIN = urlunsplit(("https", "evil.example", "", "", ""))


def _sample_valid_cookies() -> list[dict]:
    return [
        {
            "domain": ".youtube.com",
            "path": "/",
            "secure": True,
            "expires": 1893456000,
            "name": "SAPISID",
            "value": "secret_sapisid_token_value",
        },
        {
            "domain": ".google.com",
            "path": "/",
            "secure": True,
            "expires": 1893456000,
            "name": "SID",
            "value": "secret_sid_token_value",
        },
        {
            "domain": ".evil-unrelated.example",
            "path": "/",
            "secure": True,
            "expires": 1893456000,
            "name": "TRACKER",
            "value": "must_be_filtered_out",
        },
    ]


def _make_app(tmp_path: Path, *, safe_mode: list[bool] | None = None, desktop_host: bool = True) -> FastAPI:
    flag = safe_mode if safe_mode is not None else [False]
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path / "music",
            None,
            lambda: flag[0],
            desktop_host=desktop_host,
        )
    )
    return app


def test_session_routes_schema_no_store_proxy_404_loopback_403_safemode_403_and_raw_cookies_400(tmp_path: Path):
    safe_flag = [False]
    ys.set_youtube_session_test_hooks(browser_discovery=lambda: (True, "msedge"))
    app = _make_app(tmp_path, safe_mode=safe_flag, desktop_host=True)
    client = TestClient(app, base_url=_LOOPBACK_BASE, client=("127.0.0.1", 51000))

    r = client.get("/api/music/youtube/session/status")
    assert r.status_code == 200
    assert r.headers.get("cache-control") == "no-store"
    body = r.json()
    expected_keys = {
        "state", "available", "enabled", "connected", "connecting", "can_connect",
        "is_loopback", "platform_scope", "safe_mode_blocked", "browser_available",
        "browser_mode", "session_epoch", "cookie_count", "connected_at",
        "stale_reason", "error_code", "js_runtime", "js_runtime_ok", "updated_at",
        "anonymous_default",
    }
    assert expected_keys.issubset(body.keys())
    assert body["state"] == "disconnected"
    assert body["anonymous_default"] is True

    for hdr in ("X-Forwarded-For", "CF-Connecting-IP", "X-Real-IP", "Forwarded"):
        r_proxy = client.get("/api/music/youtube/session/status", headers={hdr: "203.0.113.10"})
        assert r_proxy.status_code == 404
        assert r_proxy.headers.get("cache-control") == "no-store"

    r_host = client.get("/api/music/youtube/session/status", headers={"Host": "192.168.1.50:8000"})
    assert r_host.status_code == 403
    assert r_host.json()["detail"] == "desktop_host_required"

    r_origin = client.get("/api/music/youtube/session/status", headers={"Origin": _EVIL_ORIGIN})
    assert r_origin.status_code == 403
    assert r_origin.json()["detail"] == "desktop_host_required"

    r_csrf = client.get("/api/music/youtube/session/status", headers={"Sec-Fetch-Site": "cross-site"})
    assert r_csrf.status_code == 403
    assert r_csrf.json()["detail"] == "desktop_host_required"

    r_v6 = client.get("/api/music/youtube/session/status", headers={"Host": "[::1]:8000"})
    assert r_v6.status_code == 200

    r_raw = client.post("/api/music/youtube/session/connect", json={"cookies": "SAPISID=abc"})
    assert r_raw.status_code == 400
    assert r_raw.json()["detail"] == "raw_cookies_forbidden"

    safe_flag[0] = True
    r_sm = client.post("/api/music/youtube/session/connect")
    assert r_sm.status_code == 403
    assert r_sm.json()["detail"] == "safe_mode_blocked"
    assert client.get("/api/music/youtube/session/status").status_code == 200
    assert client.post("/api/music/youtube/session/cancel").status_code == 200
    assert client.post("/api/music/youtube/session/disconnect").status_code == 200


def test_connect_202_async_and_409_conflict_and_cancel(tmp_path: Path):
    async def _slow_login(**kwargs):
        cancel_ev: asyncio.Event = kwargs["cancel_event"]
        await asyncio.wait_for(cancel_ev.wait(), timeout=5.0)
        raise asyncio.CancelledError("connect_cancelled")

    ys.set_youtube_session_test_hooks(
        browser_discovery=lambda: (True, "chromium"),
        interactive_login=_slow_login,
    )
    app = _make_app(tmp_path)
    with TestClient(app, base_url=_LOOPBACK_BASE, client=("127.0.0.1", 51000)) as client:
        r1 = client.post("/api/music/youtube/session/connect")
        assert r1.status_code == 202
        assert r1.json()["state"] == "connecting"

        r2 = client.post("/api/music/youtube/session/connect")
        assert r2.status_code == 409
        assert r2.json()["detail"] == "connect_already_in_progress"

        r_cancel = client.post("/api/music/youtube/session/cancel")
        assert r_cancel.status_code == 200
        assert r_cancel.json()["connecting"] is False


def test_tb1_tb2_stale_session_after_two_distinct_videos_and_anon_fallback(tmp_path: Path):
    saved = ys.save_youtube_session_cookies(_sample_valid_cookies(), session_dir=tmp_path)
    epoch = saved["session_epoch"]
    assert epoch == 1

    assert ys.record_auth_session_failure("vidA0000001", "stream_age_restricted", epoch) is False
    assert ys.record_auth_session_failure("vidB0000002", "stream_private_or_members", epoch) is False

    assert ys.record_auth_session_failure("vidC0000003", "stream_bot_check", epoch) is False
    assert ys.record_auth_session_failure("vidC0000003", "stream_bot_check", epoch) is False
    snap_epoch, snap_path = ys.get_youtube_session_snapshot()
    assert snap_epoch == epoch and snap_path is not None

    assert ys.record_auth_session_failure("vidD0000004", "stream_bot_check", epoch) is True
    snap_epoch2, snap_path2 = ys.get_youtube_session_snapshot()
    assert snap_epoch2 == epoch + 1
    assert snap_path2 is None
    status = ys.get_youtube_session_status(is_loopback=True, desktop_host=True, safe_mode_blocked=False)
    assert status["state"] == "stale_session"
    assert status["stale_reason"] == "stream_bot_check"


def test_tb3_versioned_cookies_open_handle_and_restart_bootstrap(tmp_path: Path):
    """Rotating/disconnecting while an earlier epoch file is held open never raises WinError 32; bootstrap uses max(epoch)."""
    s1 = ys.save_youtube_session_cookies(_sample_valid_cookies(), session_dir=tmp_path)
    p1 = Path(s1["cookie_path"])
    assert p1.name == "youtube_cookies.1.txt"

    with p1.open("rb"):
        s2 = ys.save_youtube_session_cookies(_sample_valid_cookies(), session_dir=tmp_path)
        assert s2["session_epoch"] == 2
        assert Path(s2["cookie_path"]).name == "youtube_cookies.2.txt"

        ys.reset_youtube_session_state_for_tests(session_dir=tmp_path)
        boot_epoch = ys.bootstrap_youtube_session(tmp_path)
        assert boot_epoch == 2
        snap_ep, snap_path = ys.get_youtube_session_snapshot()
        assert snap_ep == 2
        assert snap_path and snap_path.endswith("youtube_cookies.2.txt")

        res = asyncio.run(ys.disconnect_youtube_session(session_dir=tmp_path))
        assert res["state"] == "disconnected"
        assert res["session_epoch"] == 3


def test_tb4_tb5_tb6_browser_unavailable_503_orphan_sweep_cookie_validation_and_log_redaction(tmp_path: Path):
    ys.set_youtube_session_test_hooks(browser_discovery=lambda: (False, None))
    app = _make_app(tmp_path)
    client = TestClient(app, base_url=_LOOPBACK_BASE, client=("127.0.0.1", 51000))
    r_unavail = client.post("/api/music/youtube/session/connect")
    assert r_unavail.status_code == 503
    assert r_unavail.json()["detail"] == "youtube_session_browser_unavailable"

    orphan = tmp_path / ".tmp_profile_orphan_123"
    orphan.mkdir()
    (orphan / "Lockfile").write_text("x", encoding="utf-8")
    removed = ys.sweep_orphan_temp_profiles(tmp_path)
    assert removed == 1
    assert not orphan.exists()

    encoded, count = ys.format_and_validate_netscape_cookies(_sample_valid_cookies())
    assert count == 2
    assert b"evil-unrelated.example" not in encoded

    with pytest.raises(ValueError, match="invalid_cookie_characters"):
        ys.format_and_validate_netscape_cookies([
            {"domain": ".youtube.com", "name": "SAPISID", "value": "bad\nvalue", "path": "/", "secure": True}
        ])

    with pytest.raises(ValueError, match="cookie_file_too_large"):
        ys.format_and_validate_netscape_cookies([
            {"domain": ".youtube.com", "name": "SAPISID", "value": "x" * (600 * 1024), "path": "/", "secure": True}
        ])

    flt = ys.YouTubeSecretRedactingFilter()
    rec = logging.LogRecord(
        name="src.server.music_sources.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Header SAPISID=abc123SECRET; SID=xyz987SECRET; Cookie=foo_bar",
        args=(),
        exc_info=None,
    )
    assert flt.filter(rec) is True
    assert "abc123SECRET" not in rec.msg
    assert "xyz987SECRET" not in rec.msg
    assert "[REDACTED]" in rec.msg
