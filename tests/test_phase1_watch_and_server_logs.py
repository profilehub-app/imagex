"""Unit tests for Phase 1: HostPriorityGate, progressive watch retry, and server_log_buffer."""

from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server import profile_directory_transport as pdt
from src.server import server_log_buffer as slb


def _u(host: str, path: str) -> str:
    return "https://" + host + path


# ── 1. HostPriorityGate & Progressive Watch Retry ──


@pytest.mark.asyncio
async def test_host_priority_gate_high_preempts_low_and_releases_on_error() -> None:
    gate = pdt.HostPriorityGate(cooldown_seconds=0.12)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def hold_high() -> None:
        async with gate.high("video-host.example"):
            entered.set()
            await release.wait()

    task = asyncio.create_task(hold_high())
    await entered.wait()

    async with gate.low("video-host.example", max_wait=0.05) as acq_blocked:
        assert acq_blocked is False

    release.set()
    await task

    t0 = time.monotonic()
    async with gate.low("video-host.example", max_wait=0.5) as acq_after:
        assert acq_after is True
    assert time.monotonic() - t0 >= 0.08


@pytest.mark.asyncio
async def test_fetch_high_retries_twice_and_low_never_retries_inline(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=pdt.logger.name)
    calls = {"n": 0}
    sleeps: list[float] = []

    async def fake_fetch(adapter, url, *, kind=None):
        calls["n"] += 1
        if calls["n"] < 3:
            raise pdt.DirectoryFetchError("directory_upstream_error", status=503)
        return url, "<html>ok</html>"

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    with (
        patch.object(pdt, "_fetch_public_httpx_listing", new=fake_fetch),
        patch.object(pdt.asyncio, "sleep", new=fake_sleep),
    ):
        res = await pdt._fetch_with_transient_retry(None, _u("video.example", "/w/1"), priority="high")

    assert res[1] == "<html>ok</html>"
    assert calls["n"] == 3
    assert len(sleeps) == 2
    assert 0.12 <= sleeps[0] <= 0.18
    assert 0.48 <= sleeps[1] <= 0.72
    assert any("[WATCH-FETCH]" in r.message and "action=ok" in r.message for r in caplog.records)

    low_mock = AsyncMock(side_effect=pdt.DirectoryFetchError("directory_upstream_error", status=503))
    with patch.object(pdt, "_fetch_public_httpx_listing", new=low_mock):
        with pytest.raises(pdt.DirectoryFetchError):
            await pdt._fetch_with_transient_retry(None, _u("video.example", "/feed"), priority="low")
    assert low_mock.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401, 403, 404, 410, 451])
async def test_fetch_high_never_retries_non_retryable_status(status: int) -> None:
    mock_fetch = AsyncMock(side_effect=pdt.DirectoryFetchError("directory_timeout", status=status))
    with patch.object(pdt, "_fetch_public_httpx_listing", new=mock_fetch):
        with pytest.raises(pdt.DirectoryFetchError) as exc_info:
            await pdt._fetch_with_transient_retry(None, _u("video.example", "/w/404"), priority="high")
    assert exc_info.value.status == status
    assert mock_fetch.await_count == 1


# ── 2. Server Log Buffer, Secret Redaction & Safe Mode Gating ──


def test_scrub_secrets_redacts_headers_cookies_and_query_params() -> None:
    raw = "Authorization: Bearer abc123xyz Cookie: sid=secret999 GET /x?token=myTok&sig=9988&ok=1"
    cleaned = slb.scrub_secrets(raw)
    assert "abc123xyz" not in cleaned
    assert "secret999" not in cleaned
    assert "myTok" not in cleaned
    assert "9988" not in cleaned
    assert "ok=1" in cleaned
    assert "[REDACTED]" in cleaned


def test_server_logs_api_filters_safe_mode_and_export(tmp_path: Path) -> None:
    class _FakeSafety:
        def __init__(self, enabled: bool) -> None:
            self._enabled = enabled

        def is_enabled(self) -> bool:
            return self._enabled

        def classify_url(self, url: str) -> dict[str, bool]:
            return {"is_nsfw": "adult-site.example" in url}

    ring = slb.RingBufferLogHandler(capacity=50)
    ring.setFormatter(logging.Formatter("%(message)s"))
    ring.addFilter(slb.RedactingLogFilter())

    test_logger = logging.getLogger("test.phase1.logs")
    test_logger.handlers = [ring]
    test_logger.propagate = False
    test_logger.setLevel(logging.INFO)

    test_logger.info("[NOTIF-WATCH] target=SpaceX status=200 fresh=1")
    test_logger.warning("[WATCH-FETCH] url=%s status=503", _u("adult-site.example", "/v/99?token=sec1"))

    app = FastAPI()
    app.include_router(slb.create_logs_router(ring_handler=ring, log_path=tmp_path / "missing.log"))
    client = TestClient(app)

    # Safe Mode locked -> adult URL redacted, secret always scrubbed
    with patch.object(slb, "_get_safety_service", return_value=_FakeSafety(True)):
        resp = client.get("/api/logs?limit=50")
        assert resp.status_code == 200
        assert resp.headers.get("cache-control") == "no-store"
        body = resp.json()
        assert body["safeModeLocked"] is True
        assert len(body["items"]) == 2
        assert "SpaceX" in body["items"][0]["message"]
        assert "adult-site.example" not in body["items"][1]["message"]
        assert "sec1" not in body["items"][1]["message"]
        assert "[REDACTED: safe_mode]" in body["items"][1]["message"]

        # Tag filter
        notif_resp = client.get("/api/logs?tag=NOTIF-WATCH")
        assert len(notif_resp.json()["items"]) == 1

        # Export also respects Safe Mode redaction
        exp = client.get("/api/logs/export")
        assert exp.status_code == 200
        assert "adult-site.example" not in exp.text
        assert "sec1" not in exp.text
        assert "[REDACTED: safe_mode]" in exp.text


# ── 3. Auditor Preventive Regression Tests (C1, C2, C3, M3) ──


def test_redacting_formatter_scrubs_exception_traceback_secrets(tmp_path: Path) -> None:
    log_file = tmp_path / "imagex_server.log"
    fh = slb.create_rotating_file_handler(log_file)
    assert fh is not None

    logger = logging.getLogger("test.phase1.exc_scrub")
    logger.handlers = [fh]
    logger.propagate = False
    logger.setLevel(logging.ERROR)

    try:
        raise RuntimeError(
            "Upstream failed: GET /x?id_token=superSecretJwt&x-amz-signature=awsSig99 "
            "Cookie: sid=cookieSecret77"
        )
    except RuntimeError:
        logger.exception("Unhandled fetch error")
    finally:
        fh.flush()
        fh.close()

    disk_text = log_file.read_text(encoding="utf-8")
    assert "superSecretJwt" not in disk_text
    assert "awsSig99" not in disk_text
    assert "cookieSecret77" not in disk_text
    assert "[REDACTED]" in disk_text


def test_safe_mode_redacts_bare_host_without_scheme() -> None:
    class _FakeSafety:
        def classify_url(self, url: str) -> dict[str, bool]:
            return {"is_nsfw": "adult-site.example" in url}

    msg = "[WATCH-FETCH] host=adult-site.example status=503 attempt=1"
    redacted = slb.redact_message_for_safe_mode(msg, _FakeSafety())
    assert "adult-site.example" not in redacted
    assert "[WATCH-FETCH] [REDACTED: safe_mode] (status=503)" == redacted


@pytest.mark.asyncio
async def test_host_priority_gate_releases_cleanly_on_cancellation() -> None:
    gate = pdt.HostPriorityGate(cooldown_seconds=0.05)
    entered = asyncio.Event()

    async def cancelled_high() -> None:
        async with gate.high("cancel-host.example"):
            entered.set()
            await asyncio.sleep(10)

    task = asyncio.create_task(cancelled_high())
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    # Must not deadlock: low lane acquires cleanly after cooldown
    async with gate.low("cancel-host.example", max_wait=0.5) as acquired:
        assert acquired is True
