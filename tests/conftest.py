"""Global pytest fixtures for ImageX test suite."""
from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def _reset_youtube_guard_between_tests(monkeypatch: pytest.MonkeyPatch):
    """Prevent process-wide YouTube cooldown or pacing timers from leaking across tests."""
    from src.server.music_sources.ytdlp_guard import reset_youtube_guard_state

    monkeypatch.setenv("IMAGEX_YTDLP_OFFLINE_PACE_S", "0")
    reset_youtube_guard_state()
    yield
    reset_youtube_guard_state()
