"""Comprehensive pytest suite for Etapa 1 ytdlp_guard.py."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import threading
import time
import pytest


from src.server.music_sources import ytdlp_guard as guard


@pytest.fixture(autouse=True)
def _clean_guard_state(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("IMAGEX_YTDLP_DISABLE_COOLDOWN", raising=False)
    monkeypatch.delenv("IMAGEX_YTDLP_GUARD_ENABLED", raising=False)
    monkeypatch.delenv("IMAGEX_YTDLP_COOKIEFILE", raising=False)
    monkeypatch.delenv("IMAGEX_YTDLP_CACHEDIR", raising=False)
    monkeypatch.setenv("IMAGEX_YTDLP_OFFLINE_PACE_S", "0")
    monkeypatch.delenv("IMAGEX_YOUTUBE_SESSION_ENABLED", raising=False)
    guard.reset_youtube_guard_state()
    yield
    guard.reset_youtube_guard_state()


def test_per_video_bot_check_does_not_block_healthy_track():
    blocked_id = "57gDNNCgTKI"
    healthy_id = "dQw4w9WgXcQ"

    retry_s = guard.record_youtube_bot_check("stream_bot_check", video_id=blocked_id)
    assert retry_s == 45

    rem_a, code_a = guard.check_youtube_bot_cooldown(video_id=blocked_id)
    assert rem_a > 0
    assert code_a == "stream_bot_check"

    rem_b, code_b = guard.check_youtube_bot_cooldown(video_id=healthy_id)
    assert rem_b == 0.0
    assert code_b == ""

    # Global zero-arg check is also unaffected by a single video_id bot_check.
    rem_global, code_global = guard.check_youtube_bot_cooldown()
    assert rem_global == 0.0
    assert code_global == ""


def test_per_video_bot_check_bypassed_only_when_requested():
    vid = "57gDNNCgTKI"
    guard.record_youtube_bot_check("stream_bot_check", video_id=vid)

    rem_normal, code_normal = guard.check_youtube_bot_cooldown(video_id=vid)
    assert rem_normal > 0
    assert code_normal == "stream_bot_check"

    # Manual retry (refresh=1&manual=1 -> bypass_video_cooldown=True) bypasses per-video cooldown.
    rem_bypass, code_bypass = guard.check_youtube_bot_cooldown(
        video_id=vid,
        bypass_video_cooldown=True,
    )
    assert rem_bypass == 0.0
    assert code_bypass == ""


def test_per_video_bot_check_expires_after_45s(monkeypatch: pytest.MonkeyPatch):
    t = [1000.0]
    monkeypatch.setattr(guard.time, "monotonic", lambda: t[0])

    vid = "57gDNNCgTKI"
    guard.record_youtube_bot_check("stream_bot_check", video_id=vid)

    t[0] = 1044.5
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid)
    assert 0.4 <= rem <= 0.6
    assert code == "stream_bot_check"

    t[0] = 1045.1
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid)
    assert rem == 0.0
    assert code == ""


def test_http_429_trips_global_cooldown_escalates_and_cannot_be_bypassed():
    vid_a = "57gDNNCgTKI"
    vid_b = "dQw4w9WgXcQ"

    expected_steps = [30, 60, 120, 180, 180]
    for step in expected_steps:
        epoch_before = guard.get_cooldown_epoch()
        retry_s = guard.record_youtube_bot_check("stream_rate_limited", video_id=vid_a)
        assert retry_s == step
        assert guard.get_cooldown_epoch() == epoch_before + 1

        # Blocks BOTH video A and healthy video B.
        rem_a, code_a = guard.check_youtube_bot_cooldown(video_id=vid_a)
        rem_b, code_b = guard.check_youtube_bot_cooldown(video_id=vid_b)
        assert rem_a > 0 and code_a == "stream_rate_limited"
        assert rem_b > 0 and code_b == "stream_rate_limited"

        # bypass_video_cooldown=True MUST NOT bypass global 429 cooldown!
        rem_bypass, code_bypass = guard.check_youtube_bot_cooldown(
            video_id=vid_a,
            bypass_video_cooldown=True,
        )
        assert rem_bypass > 0
        assert code_bypass == "stream_rate_limited"


def test_monotonic_epoch_prevents_stale_success_clearing_newer_429():
    vid_a = "57gDNNCgTKI"
    vid_b = "dQw4w9WgXcQ"

    old_epoch = guard.get_cooldown_epoch()
    guard.record_youtube_bot_check("stream_rate_limited", video_id=vid_a)
    new_epoch = guard.get_cooldown_epoch()
    assert new_epoch == old_epoch + 1

    # Late success with stale epoch must NOT clear the active global 429 cooldown.
    guard.record_youtube_success(vid_b, epoch=old_epoch)
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid_b)
    assert rem > 0
    assert code == "stream_rate_limited"

    # Legacy success without epoch must NOT clear the active global 429 cooldown either.
    guard.record_youtube_success(vid_b)
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid_b)
    assert rem > 0
    assert code == "stream_rate_limited"

    # Success with the matching current epoch DOES clear the global 429 cooldown.
    guard.record_youtube_success(vid_b, epoch=new_epoch)
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid_b)
    assert rem == 0.0
    assert code == ""


def test_record_youtube_success_clears_per_video_cooldown_without_touching_global_429():
    vid_a = "57gDNNCgTKI"
    vid_b = "dQw4w9WgXcQ"

    guard.record_youtube_bot_check("stream_bot_check", video_id=vid_a)
    guard.record_youtube_bot_check("stream_rate_limited", video_id=vid_b)

    guard.record_youtube_success(vid_a, epoch=None)
    assert vid_a not in guard._VIDEO_BOT_COOLDOWNS
    rem, code = guard.check_youtube_bot_cooldown(video_id=vid_b)
    assert rem > 0
    assert code == "stream_rate_limited"


def test_lru_eviction_cap_256_entries():
    for i in range(300):
        guard.record_youtube_bot_check("stream_bot_check", video_id=f"vid_{i:04d}___")

    assert len(guard._VIDEO_BOT_COOLDOWNS) == 256
    # Oldest 44 entries (0..43) must have been evicted.
    rem_old, _ = guard.check_youtube_bot_cooldown(video_id="vid_0000___")
    assert rem_old == 0.0
    # Most recent entry must still be present.
    rem_new, code_new = guard.check_youtube_bot_cooldown(video_id="vid_0299___")
    assert rem_new > 0
    assert code_new == "stream_bot_check"


def test_legacy_no_video_id_bot_check_trips_global_cooldown():
    retry_s = guard.record_youtube_bot_check("stream_bot_check")
    assert retry_s == 30
    rem, code = guard.check_youtube_bot_cooldown()
    assert rem > 0
    assert code == "stream_bot_check"


def test_disable_cooldown_env_flag(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("IMAGEX_YTDLP_DISABLE_COOLDOWN", "1")
    retry_s = guard.record_youtube_bot_check("stream_rate_limited", video_id="57gDNNCgTKI")
    assert retry_s == 10
    rem, code = guard.check_youtube_bot_cooldown(video_id="57gDNNCgTKI")
    assert rem == 0.0
    assert code == ""


def test_build_youtube_client_variants_omits_cookiefile_on_cookieless_clients(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    cookies = tmp_path / "youtube_cookies.txt"
    cookies.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", str(cookies))

    variants = guard.build_youtube_client_variants(
        {"format": "bestaudio"},
        anchor_dir=tmp_path,
        js_runtimes={"deno": {}},
    )
    assert len(variants) == 5
    # Authenticated clients: ("web_music", "default") both include cookiefile.
    assert variants[0].get("extractor_args") == {"youtube": {"player_client": ["web_music"]}}
    assert variants[0].get("cookiefile") == str(cookies.resolve())
    assert variants[0].get("js_runtimes") == {"deno": {}}
    assert variants[1].get("cookiefile") == str(cookies.resolve())
    assert variants[1].get("js_runtimes") == {"deno": {}}

    # Cookieless clients: ("android_vr", "tv_simply", "ios") with cookiefile omitted.
    clients = [v["extractor_args"]["youtube"]["player_client"][0] for v in variants[2:]]
    assert clients == ["android_vr", "tv_simply", "ios"]
    for v in variants[2:]:
        assert "cookiefile" not in v


def test_build_youtube_client_variants_omits_cookies_when_safe_mode_blocked(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    cookies = tmp_path / "youtube_cookies.txt"
    cookies.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", str(cookies))

    variants = guard.build_youtube_client_variants(
        {"format": "bestaudio"},
        anchor_dir=tmp_path,
        safe_mode_blocked=True,
    )
    for v in variants:
        assert "cookiefile" not in v


def test_guard_enabled_zero_disables_client_rotation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("IMAGEX_YTDLP_GUARD_ENABLED", "0")
    variants = guard.build_youtube_client_variants({"format": "bestaudio"}, anchor_dir=tmp_path)
    assert len(variants) == 1


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("ERROR: HTTP Error 429: Too Many Requests", "stream_rate_limited"),
        ("ERROR: Sign in to confirm you're not a bot. Video unavailable.", "stream_bot_check"),
        ("ERROR: login_required", "stream_bot_check"),
        ("ERROR: Sign in to confirm your age", "stream_age_restricted"),
        ("ERROR: This video is not available in your country", "stream_geo_blocked"),
        ("ERROR: This video is DRM protected", "stream_premium_or_drm"),
        ("ERROR: Private video", "stream_private_or_members"),
        ("ERROR: Premieres in 2 hours", "stream_not_ready"),
        ("ERROR: Video unavailable", "stream_track_unavailable"),
        ("ERROR: [Errno 111] Connection refused", "stream_network_offline"),
        ("ERROR: Some unexpected weird failure", "custom_default"),
    ],
)
def test_classify_ytdlp_youtube_error_priority(message: str, expected: str):
    # Notably verifies bot-check takes precedence over "Video unavailable."!
    assert guard.classify_ytdlp_youtube_error(RuntimeError(message), "custom_default") == expected


def test_cookiefile_rejects_symlink_and_directory_and_no_silent_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    real_cookie = tmp_path / "youtube_cookies.txt"
    real_cookie.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    symlink_cookie = tmp_path / "link_cookies.txt"
    symlink_cookie.symlink_to(real_cookie)

    monkeypatch.setenv("IMAGEX_YOUTUBE_SESSION_ENABLED", "1")
    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", str(symlink_cookie))
    # Must return None and NOT silently fall back to anchor_dir/youtube_cookies.txt.
    assert guard.get_ytdlp_cookiefile(anchor_dir=tmp_path) is None

    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", str(tmp_path))
    assert guard.get_ytdlp_cookiefile(anchor_dir=tmp_path) is None

    # Auto-discovery works only when env var is unset and session flag is enabled.
    monkeypatch.delenv("IMAGEX_YTDLP_COOKIEFILE", raising=False)
    assert guard.get_ytdlp_cookiefile(anchor_dir=tmp_path) == str(real_cookie.resolve())


def test_pace_youtube_offline_download_restores_slot_on_cancel(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("IMAGEX_YTDLP_OFFLINE_PACE_S", "0.5")

    # First call claims slot immediately.
    guard.pace_youtube_offline_download(max_jitter_s=0.0)
    first_slot = guard._LAST_OFFLINE_EXTRACT_AT
    assert first_slot > 0

    # Second call cancels immediately; must restore _LAST_OFFLINE_EXTRACT_AT to first_slot.
    with pytest.raises(RuntimeError, match="Audio download cancelled"):
        guard.pace_youtube_offline_download(cancelled=lambda: True, max_jitter_s=0.0)

    assert guard._LAST_OFFLINE_EXTRACT_AT == first_slot


def test_get_ytdlp_cache_dir_tmp_guard_and_disable(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("IMAGEX_YTDLP_CACHEDIR", "false")
    assert guard.get_ytdlp_cache_dir(tmp_path) is False

    monkeypatch.setenv("IMAGEX_YTDLP_CACHEDIR", str(tmp_path / "custom-cache"))
    result = guard.get_ytdlp_cache_dir()
    assert isinstance(result, str)
    assert Path(result).is_dir()

    # Default path guard: if __file__ were under /tmp, default must return False (never write to /tmp).
    monkeypatch.delenv("IMAGEX_YTDLP_CACHEDIR", raising=False)
    monkeypatch.setattr(guard, "_default_data_music_dir", lambda: Path(tempfile.gettempdir()) / "imagex-should-not-use")
    assert guard.get_ytdlp_cache_dir() is False


def test_detect_ytdlp_js_runtimes_prefers_deno(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(guard.shutil, "which", lambda name: f"/usr/bin/{name}" if name in {"deno", "node"} else None)
    assert guard.detect_ytdlp_js_runtimes() == {"deno": {}}

    monkeypatch.setattr(guard.shutil, "which", lambda name: "/usr/bin/node" if name == "node" else None)
    assert guard.detect_ytdlp_js_runtimes() == {"node": {}}

    monkeypatch.setattr(guard.shutil, "which", lambda name: None)
    assert guard.detect_ytdlp_js_runtimes() is None


def test_youtube_bot_check_error_attributes():
    err = guard.YouTubeBotCheckError("stream_bot_check", retry_after_s=0)
    assert err.code == "stream_bot_check"
    assert err.retry_after_s == 1
    assert "stream_bot_check" in str(err)


def test_concurrent_cooldown_updates_thread_safe():
    errors: list[Exception] = []

    def worker(idx: int) -> None:
        try:
            vid = f"vid_{idx % 5}"
            guard.record_youtube_bot_check("stream_bot_check", video_id=vid)
            guard.check_youtube_bot_cooldown(video_id=vid)
            if idx % 3 == 0:
                ep = guard.get_cooldown_epoch()
                guard.record_youtube_success(vid, epoch=ep)
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(40)]
    for th in threads:
        th.start()
    for th in threads:
        th.join()

    assert errors == []


def test_build_youtube_client_variants_preserves_explicit_cachedir_false(tmp_path: Path):
    variants = guard.build_youtube_client_variants(
        {"format": "bestaudio", "cachedir": False},
        anchor_dir=tmp_path,
    )
    assert len(variants) == 4
    for v in variants:
        assert v["cachedir"] is False

    # None should be replaced with a computed cache dir.
    variants_none = guard.build_youtube_client_variants(
        {"format": "bestaudio", "cachedir": None},
        anchor_dir=tmp_path,
    )
    for v in variants_none:
        assert v["cachedir"] is not None
        assert v["cachedir"] != ""


def test_record_youtube_bot_check_scope_video_requires_video_id():
    with pytest.raises(ValueError, match="video_id is required when scope='video'"):
        guard.record_youtube_bot_check("stream_bot_check", video_id=None, scope="video")

    with pytest.raises(ValueError, match="video_id is required when scope='video'"):
        guard.record_youtube_bot_check("stream_bot_check", video_id="", scope="video")


def test_cookiefile_rejects_tilde_symlink(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    real_cookie = fake_home / "real_cookies.txt"
    real_cookie.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    link_cookie = fake_home / "symlink_cookies.txt"
    link_cookie.symlink_to(real_cookie)

    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("USERPROFILE", str(fake_home))
    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", "~/symlink_cookies.txt")
    assert guard.get_ytdlp_cookiefile() is None

    monkeypatch.setenv("IMAGEX_YTDLP_COOKIEFILE", "~/real_cookies.txt")
    assert guard.get_ytdlp_cookiefile() == str(real_cookie.resolve())
