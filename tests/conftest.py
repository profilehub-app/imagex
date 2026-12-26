"""Global pytest fixtures for ImageX test suite."""
from __future__ import annotations

from pathlib import Path
import pytest


@pytest.fixture(autouse=True)
def _reset_youtube_guard_between_tests(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Prevent process-wide YouTube cooldown, soft breaker, pacing, or session state from leaking across tests."""
    from src.server.music_sources.ytdlp_guard import reset_youtube_guard_state
    from src.server.music_sources.youtube_session import reset_youtube_session_state_for_tests

    monkeypatch.setenv("IMAGEX_YTDLP_OFFLINE_PACE_S", "0")
    monkeypatch.setenv("IMAGEX_YTDLP_VARIANT_PACE_S", "0")
    session_tmp = tmp_path / "_yt_session_isolated"
    reset_youtube_guard_state()
    reset_youtube_session_state_for_tests(session_dir=session_tmp)
    yield
    reset_youtube_guard_state()
    reset_youtube_session_state_for_tests(session_dir=None)
