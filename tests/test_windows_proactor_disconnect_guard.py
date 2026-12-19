"""Anti-regression tests for the Windows ProactorEventLoop HTTP 206 disconnect guard."""

from __future__ import annotations

import asyncio
import sys
import types
import unittest
from unittest.mock import MagicMock, patch


class _FakeProactorTransport:
    def __init__(self, exc_to_raise: BaseException | None = None):
        self._sock = MagicMock()
        self._exc_to_raise = exc_to_raise
        self.called = False

    def _call_connection_lost(self, exc):
        self.called = True
        if self._exc_to_raise is not None:
            raise self._exc_to_raise
        return "ok"


class _FakeLoop:
    def __init__(self):
        self._handler = None
        self.default_calls: list[dict] = []

    def get_exception_handler(self):
        return self._handler

    def set_exception_handler(self, handler):
        self._handler = handler

    def default_exception_handler(self, context):
        self.default_calls.append(context)


def _load_guard_function():
    from src.server.server import _install_windows_proactor_disconnect_guard
    return _install_windows_proactor_disconnect_guard


class TestWindowsProactorDisconnectGuard(unittest.TestCase):
    def _install_with_fake_proactor(self, loop: _FakeLoop):
        guard = _load_guard_function()
        fake_mod = types.ModuleType("asyncio.proactor_events")
        fake_mod._ProactorBasePipeTransport = _FakeProactorTransport
        with patch.object(sys, "platform", "win32"), patch.dict(
            sys.modules, {"asyncio.proactor_events": fake_mod}
        ), patch.object(asyncio, "proactor_events", fake_mod, create=True):
            guard(loop)
            # Calling a second time must remain idempotent (no double-wrapping)
            wrapped_once = _FakeProactorTransport._call_connection_lost
            guard(loop)
            self.assertIs(_FakeProactorTransport._call_connection_lost, wrapped_once)

    def tearDown(self):
        # Reset class attribute mutations between tests
        if hasattr(_FakeProactorTransport, "_imagex_win10054_patched"):
            delattr(_FakeProactorTransport, "_imagex_win10054_patched")

    def test_silences_winerror_10054_and_closes_socket_cleanly(self):
        loop = _FakeLoop()
        err = ConnectionResetError(10054, "Connection reset by peer")
        err.winerror = 10054

        # Fresh class copy per test so patching is isolated
        class _Transport(_FakeProactorTransport):
            pass

        guard = _load_guard_function()
        fake_mod = types.ModuleType("asyncio.proactor_events")
        fake_mod._ProactorBasePipeTransport = _Transport
        with patch.object(sys, "platform", "win32"), patch.dict(
            sys.modules, {"asyncio.proactor_events": fake_mod}
        ), patch.object(asyncio, "proactor_events", fake_mod, create=True):
            guard(loop)

        t = _Transport(exc_to_raise=err)
        sock = t._sock
        result = t._call_connection_lost(None)
        self.assertIsNone(result)
        self.assertTrue(t.called)
        sock.close.assert_called_once()
        self.assertIsNone(t._sock)

    def test_reraises_non_disconnect_runtime_errors(self):
        loop = _FakeLoop()

        class _Transport(_FakeProactorTransport):
            pass

        guard = _load_guard_function()
        fake_mod = types.ModuleType("asyncio.proactor_events")
        fake_mod._ProactorBasePipeTransport = _Transport
        with patch.object(sys, "platform", "win32"), patch.dict(
            sys.modules, {"asyncio.proactor_events": fake_mod}
        ), patch.object(asyncio, "proactor_events", fake_mod, create=True):
            guard(loop)

        t = _Transport(exc_to_raise=RuntimeError("unexpected real bug"))
        with self.assertRaises(RuntimeError):
            t._call_connection_lost(None)

    def test_loop_exception_handler_filters_only_proactor_disconnects(self):
        loop = _FakeLoop()
        forwarded: list[dict] = []
        loop.set_exception_handler(lambda _lp, ctx: forwarded.append(ctx))

        class _Transport(_FakeProactorTransport):
            pass

        guard = _load_guard_function()
        fake_mod = types.ModuleType("asyncio.proactor_events")
        fake_mod._ProactorBasePipeTransport = _Transport
        with patch.object(sys, "platform", "win32"), patch.dict(
            sys.modules, {"asyncio.proactor_events": fake_mod}
        ), patch.object(asyncio, "proactor_events", fake_mod, create=True):
            guard(loop)

        handler = loop.get_exception_handler()
        self.assertIsNotNone(handler)

        # Benign Proactor disconnect must be silenced
        benign = ConnectionResetError(10054, "reset")
        benign.winerror = 10054
        handler(
            loop,
            {
                "exception": benign,
                "message": "Exception in callback _ProactorBasePipeTransport._call_connection_lost()",
            },
        )
        self.assertEqual(len(forwarded), 0)

        # Unrelated real error must be forwarded
        real_err = ValueError("real failure")
        handler(loop, {"exception": real_err, "message": "Unhandled task error"})
        self.assertEqual(len(forwarded), 1)
        self.assertIs(forwarded[0]["exception"], real_err)

    def test_idempotent_installation(self):
        loop = _FakeLoop()

        class _Transport(_FakeProactorTransport):
            pass

        guard = _load_guard_function()
        fake_mod = types.ModuleType("asyncio.proactor_events")
        fake_mod._ProactorBasePipeTransport = _Transport
        with patch.object(sys, "platform", "win32"), patch.dict(
            sys.modules, {"asyncio.proactor_events": fake_mod}
        ), patch.object(asyncio, "proactor_events", fake_mod, create=True):
            guard(loop)
            first_ref = _Transport._call_connection_lost
            guard(loop)
            self.assertIs(_Transport._call_connection_lost, first_ref)


if __name__ == "__main__":
    unittest.main()
