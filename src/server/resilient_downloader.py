"""
Resilient Video Downloader for IMAGEX Server.
Features:
- Dual-Engine Strategy: Direct HTTP Range streaming with automatic fallback to yt-dlp.
- TLS/JA3 Browser Impersonation (Chrome) via curl-cffi to bypass HTTP 474 / Cloudflare / CDN protection.
- Native HLS (.m3u8) fragment reassembly and MP4 remuxing using bundled FFmpeg 7.1.
- Real-time progress callbacks for Task Audit (bytes, percent, speed in MB/s, ETA).
- Automatic URL reconstruction from expired CDN fragments back to canonical video pages.
"""

import os
import re
import sys
import time
import shutil
import asyncio
import logging
from typing import Optional, Callable, Dict, Any
from src.core.network_profiles import (
    extract_canonical_target_page,
    resolve_anti_hotlink_headers,
    load_cookie_string_into_cookiejar,
    normalize_ytdlp_video_info,
)
from .content_safety_service import SafeModeBlockedError, get_content_safety_service

logger = logging.getLogger("resilient_downloader")


def get_ffmpeg_path() -> Optional[str]:
    """Returns absolute path to FFmpeg binary, trying imageio_ffmpeg first, then PATH."""
    try:
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.exists(exe):
            return exe
    except Exception:
        pass
    exe = shutil.which("ffmpeg")
    return exe if exe and os.path.exists(exe) else None


def get_canonical_video_url(url: str, referer: Optional[str] = None) -> str:
    """
    Extracts the canonical video page URL from stream links, video IDs, or referers.
    """
    for t in (url or "", referer or ""):
        canon = extract_canonical_target_page(t)
        if canon:
            return canon
    return url


def estimate_format_size(fmt: Dict[str, Any], duration: Optional[float] = None) -> int:
    """Calculates or estimates file size in bytes using bitrate and duration if filesize is missing."""
    f_size = fmt.get("filesize") or fmt.get("filesize_approx")
    if f_size and int(f_size) > 0:
        return int(f_size)

    if duration and duration > 0:
        tbr = fmt.get("tbr")
        if not tbr:
            h = fmt.get("height") or 720
            tbr = 4000 if h >= 1080 else (2000 if h >= 720 else (1000 if h >= 480 else 500))
        # tbr is in kbps -> bytes = tbr * 1000 / 8 * duration
        return int(tbr * 1000 / 8 * duration)

    return 0


async def download_video_resilient(
    url: str,
    target_path: str,
    clean_title: str = "video",
    referer: Optional[str] = None,
    progress_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    target_height: Optional[int] = None,
    pause_check: Optional[Callable[[], bool]] = None,
    cookiefile: Optional[str] = None,
) -> bool:
    """
    Downloads a video using yt-dlp with Chrome TLS impersonation and FFmpeg remuxing.
    Handles HLS streams (.m3u8), direct CDN streams, and video landing pages.
    """
    import yt_dlp
    from yt_dlp.networking.impersonate import ImpersonateTarget

    canonical_url = get_canonical_video_url(url, referer)
    safety = get_content_safety_service()
    safety.assert_url_allowed(url, title=clean_title, allow_safe_asset_rescue=True)
    safety.assert_url_allowed(canonical_url, title=clean_title, allow_safe_asset_rescue=True)
    ffmpeg_path = get_ffmpeg_path()
    start_time = time.time()

    # Ensure parent directory exists
    os.makedirs(os.path.dirname(os.path.abspath(target_path)), exist_ok=True)

    # yt-dlp output template (without extension to avoid double .mp4.mp4)
    base_target = os.path.splitext(target_path)[0]
    outtmpl = f"{base_target}.%(ext)s"

    state = {
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "speed": 0.0,
        "percent": 0,
        "status": "Iniciando download resiliente...",
        "last_hook_call": start_time,
    }

    def ytdlp_hook(d):
        if cancel_check and cancel_check():
            raise Exception("Download cancelled by user.")

        if pause_check:
            while pause_check():
                if cancel_check and cancel_check():
                    raise Exception("Download cancelled by user.")
                time.sleep(0.5)

        status = d.get("status")
        now = time.time()
        elapsed = max(0.2, now - start_time)

        if status == "downloading":
            downloaded = d.get("downloaded_bytes") or 0
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            speed = d.get("speed") or (downloaded / elapsed if downloaded > 0 else 0)
            speed_mbps = (speed or 0) / (1024 * 1024)

            # Fragment-based estimation for HLS
            frag_idx = d.get("fragment_index")
            frag_cnt = d.get("fragment_count")
            if frag_idx is not None and frag_cnt and frag_cnt > 0:
                percent = min(99, int((frag_idx / frag_cnt) * 100))
            elif total > 0 and downloaded > 0:
                percent = min(99, int((downloaded / total) * 100))
            else:
                percent = min(95, int(elapsed * 2) % 95)

            if total > 0:
                status_msg = (
                    f"Baixando: {downloaded / (1024 * 1024):.1f} MB / "
                    f"{total / (1024 * 1024):.1f} MB ({percent}%) • {speed_mbps:.1f} MB/s"
                )
            elif frag_idx is not None and frag_cnt:
                status_msg = f"Baixando fragmento {frag_idx}/{frag_cnt} ({percent}%) • {speed_mbps:.1f} MB/s"
            else:
                status_msg = f"Baixando: {downloaded / (1024 * 1024):.1f} MB ({percent}%) • {speed_mbps:.1f} MB/s"

            state["downloaded_bytes"] = downloaded
            state["total_bytes"] = total
            state["speed"] = speed_mbps
            state["percent"] = percent
            state["status"] = status_msg

            if progress_callback and (now - state["last_hook_call"] >= 0.4 or percent >= 99):
                state["last_hook_call"] = now
                progress_callback({
                    "downloaded_bytes": downloaded,
                    "total_bytes": total,
                    "throughput_mbps": round(speed_mbps, 2),
                    "percent": percent,
                    "duration_seconds": round(elapsed, 1),
                    "status": status_msg
                })

        elif status == "finished":
            state["status"] = "Processando e finalizando arquivo MP4..."
            if progress_callback:
                progress_callback({
                    "downloaded_bytes": state["downloaded_bytes"],
                    "total_bytes": state["total_bytes"],
                    "throughput_mbps": state["speed"],
                    "percent": 99,
                    "duration_seconds": round(now - start_time, 1),
                    "status": "Processando e finalizando arquivo MP4..."
                })

    # Build format selector
    if target_height:
        fmt_selector = f"bestvideo[height<={target_height}]+bestaudio/best[height<={target_height}]/best"
    else:
        fmt_selector = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best"

    ydl_opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "outtmpl": outtmpl,
        "format": fmt_selector,
        "progress_hooks": [ytdlp_hook],
        "merge_output_format": "mp4",
        "retries": 5,
        "fragment_retries": 10,
        "skip_unavailable_fragments": False,
        "concurrent_fragment_downloads": 4,
    }

    if ffmpeg_path:
        ydl_opts["ffmpeg_location"] = ffmpeg_path

    # Try with Chrome TLS impersonation
    try:
        ydl_opts["impersonate"] = ImpersonateTarget("chrome")
    except Exception as e:
        logger.warning(f"[ResilientDownloader] ImpersonateTarget not available: {e}")

    # Set referer/headers
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    }
    anti_hdrs = resolve_anti_hotlink_headers(canonical_url, referer=referer)
    headers.update(anti_hdrs)
    cookie_str = headers.pop("Cookie", None) or headers.pop("cookie", None)

    ydl_opts["http_headers"] = headers
    if cookiefile and os.path.exists(cookiefile):
        ydl_opts["cookiefile"] = cookiefile

    info_dict_holder: Dict[str, Any] = {}

    def _execute():
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            if cookie_str:
                load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, canonical_url)
            if safety.is_enabled():
                pre_info = ydl.extract_info(canonical_url, download=False)
                safety.assert_ytdlp_info_allowed(pre_info or {}, url=canonical_url)
            try:
                info = ydl.extract_info(canonical_url, download=True)
                info = normalize_ytdlp_video_info(info, canonical_url)
                if safety.is_enabled() and isinstance(info, dict):
                    safety.assert_ytdlp_info_allowed(info, url=canonical_url)
                if info and isinstance(info, dict):
                    info_dict_holder["heatmap"] = info.get("heatmap")
                    info_dict_holder["title"] = info.get("title")
                    info_dict_holder["duration"] = info.get("duration")
                    info_dict_holder["width"] = info.get("width")
                    info_dict_holder["height"] = info.get("height")
                    info_dict_holder["thumbnail"] = info.get("thumbnail")
            except SafeModeBlockedError:
                raise
            except Exception as e_extract:
                logger.debug(f"[ResilientDownloader] extract_info fallback to download: {e_extract}")
                if ydl.download([canonical_url]):
                    raise RuntimeError("The source did not provide a complete video download.") from e_extract

    try:
        logger.info(f"[ResilientDownloader] Starting download for: {canonical_url} -> {target_path}")
        await asyncio.to_thread(_execute)
    except Exception as exc:
        logger.error(f"[ResilientDownloader] yt-dlp download failed: {exc}")
        # Clean up any partial files
        for ext in (".mp4", ".part", ".ytdl", ".webm", ".mkv"):
            p = f"{base_target}{ext}"
            if os.path.exists(p):
                try:
                    os.remove(p)
                except Exception:
                    pass
        raise exc

    # yt-dlp might have written to .mp4 or .mkv
    expected_mp4 = f"{base_target}.mp4"
    if os.path.exists(expected_mp4):
        if expected_mp4 != target_path:
            shutil.move(expected_mp4, target_path)
    else:
        # Intermediate fragments and .part files are not completed media.
        alternatives = (f"{base_target}{extension}" for extension in (".webm", ".mkv", ".mov", ".m4v", ".ts", ".flv"))
        output = next((path for path in alternatives if os.path.isfile(path) and os.path.getsize(path) > 100_000), None)
        if output is None:
            raise RuntimeError("Final video file was not generated by yt-dlp.")
        shutil.move(output, target_path)

    # Validate non-empty file
    if os.path.exists(target_path) and os.path.getsize(target_path) > 100_000:
        return {
            "success": True,
            "heatmap": info_dict_holder.get("heatmap"),
            "info": info_dict_holder
        }
    else:
        if os.path.exists(target_path):
            try:
                os.remove(target_path)
            except Exception:
                pass
        raise RuntimeError("Downloaded video file is invalid or empty.")


def download_public_youtube_audio(video_id, staging, *, cancelled):
    """Use the existing media engine, in public audio-only mode, in private staging."""
    from pathlib import Path
    import yt_dlp
    from .music_sources.ytdlp_guard import (
        EARLY_EXIT_STREAM_ERRORS,
        YouTubeBotCheckError,
        acquire_soft_breaker_probe,
        build_youtube_client_variants,
        check_youtube_bot_cooldown,
        classify_ytdlp_youtube_error,
        get_cooldown_epoch,
        info_has_drm,
        pace_youtube_offline_download,
        pace_youtube_variant_retry,
        record_soft_breaker_result,
        record_youtube_bot_check,
        record_youtube_client_win,
        record_youtube_success,
        release_soft_breaker_half_open_probe,
        variant_client_name,
    )
    from .music_sources.youtube_session import (
        STALE_TRIGGER_ERROR_CODES,
        get_youtube_session_snapshot,
        record_auth_session_failure,
        record_auth_session_success,
    )

    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        raise ValueError("Invalid YouTube video ID")
    if cancelled():
        raise RuntimeError("Audio download cancelled")

    epoch = get_cooldown_epoch()
    remaining_cd, cd_code = check_youtube_bot_cooldown(video_id=video_id)
    if remaining_cd > 0:
        raise YouTubeBotCheckError(cd_code or "stream_bot_check", int(remaining_cd) + 1)

    pace_youtube_offline_download(cancelled=cancelled)

    started = time.monotonic()
    size_limit = 100 * 1024 * 1024
    staging_path = Path(staging)

    def progress(status):
        if (cancelled() or time.monotonic() - started > 120
                or (status.get("downloaded_bytes") or 0) > size_limit):
            raise RuntimeError("Audio download stopped")

    base_opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]",
        "outtmpl": str(staging_path / "source.%(ext)s"),
        "progress_hooks": [progress],
        "socket_timeout": 8,
        "retries": 0,
        "fragment_retries": 0,
        "extractor_retries": 0,
        "max_filesize": size_limit,
        "skip_unavailable_fragments": False,
    }

    safe_mode_blocked = False
    try:
        from .content_safety_service import get_content_safety_service
        safe_mode_blocked = bool(get_content_safety_service().is_music_hub_blocked())
    except Exception:
        safe_mode_blocked = False

    session_epoch, session_cookiefile = get_youtube_session_snapshot(safe_mode_blocked=safe_mode_blocked)
    auth_mode = bool(session_cookiefile and not safe_mode_blocked)
    fast_single_probe, is_half_open_probe = acquire_soft_breaker_probe(auth_mode=auth_mode)
    half_open_resolved = False

    def _run_variants(use_cookiefile: str | None, *, is_auth: bool, fast_probe: bool, half_open: bool):
        nonlocal half_open_resolved
        variants = build_youtube_client_variants(
            base_opts,
            anchor_dir=staging_path.parent,
            cookiefile_override=use_cookiefile,
            fast_single_probe=fast_probe,
            auth_only=is_auth,
        )
        last_exc: Exception | None = None
        last_code: str = "youtube_audio_unavailable"
        recorded_cd = False
        for idx, opts in enumerate(variants):
            if cancelled():
                raise RuntimeError("Audio download cancelled")
            if idx > 0:
                pace_youtube_variant_retry(
                    variant_index=idx,
                    fast_single_probe=fast_probe,
                    cancelled=cancelled,
                )
            for leftover in staging_path.glob("source.*"):
                try:
                    leftover.unlink()
                except OSError:
                    pass
            try:
                with yt_dlp.YoutubeDL(opts) as downloader:
                    info = downloader.extract_info("https://www.youtube.com/watch?v=" + video_id, download=True)
                    if cancelled() or not isinstance(info, dict) or info.get("id") != video_id:
                        raise RuntimeError("Audio download stopped or did not match")
                    if info_has_drm(info):
                        raise RuntimeError("This video is DRM protected")
                    path = Path(downloader.prepare_filename(info))
                    if (path.parent.resolve() != staging_path.resolve() or path.is_symlink() or not path.is_file()
                            or not 0 < path.stat().st_size <= size_limit):
                        raise RuntimeError("No complete local audio")
                client_name = variant_client_name(opts)
                record_youtube_client_win(client_name, auth_mode=is_auth)
                record_youtube_success(video_id=video_id, epoch=epoch)
                if is_auth:
                    record_auth_session_success(video_id, session_epoch)
                else:
                    record_soft_breaker_result(
                        video_id=video_id,
                        success=True,
                        auth_mode=False,
                        is_half_open_probe=half_open,
                    )
                    if half_open:
                        half_open_resolved = True
                return (path, _youtube_music_tags(info), str(info.get("title") or video_id)), None, "", False
            except Exception as exc:
                if cancelled():
                    raise RuntimeError("Audio download cancelled") from None
                last_exc = exc
                err_code = classify_ytdlp_youtube_error(exc, "youtube_audio_unavailable")
                last_code = err_code
                if err_code in EARLY_EXIT_STREAM_ERRORS:
                    if err_code == "stream_rate_limited":
                        retry_s = record_youtube_bot_check("stream_rate_limited", video_id=video_id)
                        recorded_cd = True
                        raise YouTubeBotCheckError("stream_rate_limited", retry_s, str(exc)) from None
                    raise
                continue
        return None, last_exc, last_code, recorded_cd

    try:
        result, last_exc, last_code, recorded_cd = _run_variants(
            session_cookiefile,
            is_auth=auth_mode,
            fast_probe=fast_single_probe,
            half_open=is_half_open_probe,
        )
        if result is not None:
            return result

        # If authenticated attempt hit a recoverable failure, fallback once to anon;
        # only track stale_session for auth/bot-check codes.
        if auth_mode and last_code not in EARLY_EXIT_STREAM_ERRORS:
            if last_code in STALE_TRIGGER_ERROR_CODES:
                record_auth_session_failure(video_id, last_code, session_epoch)
            auth_exc, auth_code = last_exc, last_code
            anon_fast, anon_half = acquire_soft_breaker_probe(auth_mode=False)
            is_half_open_probe = anon_half
            result, anon_exc, anon_code, recorded_cd = _run_variants(
                None,
                is_auth=False,
                fast_probe=anon_fast,
                half_open=anon_half,
            )
            if result is not None:
                return result
            if anon_code and anon_code != "youtube_audio_unavailable":
                last_exc, last_code = anon_exc, anon_code
            else:
                last_exc, last_code = (auth_exc or anon_exc), auth_code
            auth_mode = False

        if not auth_mode and last_code == "stream_bot_check":
            record_soft_breaker_result(
                video_id=video_id,
                success=False,
                error_code=last_code,
                auth_mode=False,
                is_half_open_probe=is_half_open_probe,
            )
            if is_half_open_probe:
                half_open_resolved = True

        if not recorded_cd and last_code in ("stream_bot_check", "stream_rate_limited"):
            retry_s = record_youtube_bot_check(last_code, video_id=video_id)
            raise YouTubeBotCheckError(last_code, retry_s, str(last_exc or last_code)) from None
        if last_exc is not None:
            raise last_exc
        raise RuntimeError("No complete local audio")
    finally:
        if is_half_open_probe and not half_open_resolved:
            release_soft_breaker_half_open_probe()


def _youtube_music_tags(info: dict) -> dict:
    """Only music-specific fields; upload dates and playlist positions are not tags."""
    from datetime import date
    tags = {}
    for key, source in (("title", "track"), ("artist", "artist"), ("album", "album"),
                        ("album_artist", "album_artist"), ("isrc", "isrc")):
        value = info.get(source)
        if isinstance(value, str) and value.strip():
            tags[key] = "".join(c for c in value if c.isprintable()).strip()[:300]
    raw_date = info.get("release_date")
    if isinstance(raw_date, str) and re.fullmatch(r"[0-9]{8}", raw_date):
        try:
            tags["release_date"] = date(
                int(raw_date[:4]), int(raw_date[4:6]), int(raw_date[6:])).isoformat()
        except ValueError:
            pass
    if "release_date" not in tags:
        year = info.get("release_year")
        if type(year) is int and 1000 <= year <= 9999:
            tags["release_date"] = str(year)
    for field in ("track_number", "disc_number"):
        number = info.get(field)
        if type(number) is int and 1 <= number <= 9999:
            tags[field] = number
    return tags
