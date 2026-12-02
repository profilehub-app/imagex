"""Opt-in loopback music experiment. Never mounted by default."""
import os
from pathlib import Path
import re
from tempfile import SpooledTemporaryFile, TemporaryDirectory
from threading import BoundedSemaphore
from typing import Callable
from urllib.parse import unquote

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from .music_library import MusicLibrary
from .music_sources.local import AudioProbeUnavailable, InvalidAudio, LocalMusicImport
from .music_sources.offline import MP3Quality, export_mp3
from .music_sources.youtube import PlaylistLinkError, YouTubePreviewError, playlist_id_from_link, preview_playlist, video_id_from_link

_LOCAL = {"localhost", "127.0.0.1", "::1"}
_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


class YouTubePreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=2048)


class YouTubeOfflineInput(YouTubePreviewInput):
    quality: MP3Quality = "balanced"


class PlaylistEntryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    track_id: str = Field(pattern=r"^[a-f0-9]{32}$")


class PlaylistInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    name: str = Field(max_length=120)
    items: list[PlaylistEntryInput] = Field(max_length=500)


def create_music_router(
    data: Path, ffprobe: Path | None, safe_mode_enabled, *,
    ffmpeg_path: Callable[[], str | None] | None = None,
    downloaded_video: Callable[[str], tuple[Path, str] | None] | None = None,
    youtube_audio: Callable[..., tuple[Path, dict, str]] | None = None,
    youtube_preview_public: Callable[[str], dict] | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api/music", include_in_schema=False)

    export_slot = BoundedSemaphore(1)

    def guard(request: Request) -> None:
        if (not request.client or request.client.host not in _LOCAL
                or request.url.hostname not in _LOCAL
                or any(k in request.headers for k in ("cf-connecting-ip", "x-forwarded-for", "forwarded"))):
            raise HTTPException(404)
        origin = request.headers.get("origin")
        if (origin and origin != str(request.base_url).rstrip("/")) or (
            request.method == "POST" and not origin
        ):
            raise HTTPException(403, "local_origin_required")
        if safe_mode_enabled():
            raise HTTPException(403, "music_unclassified_in_safe_mode", headers=_HEADERS)

    def library() -> MusicLibrary:
        return MusicLibrary(data / "catalogue.sqlite3")

    def track_summary(track: dict) -> dict:
        return {**{key: value for key, value in track.items() if key != "lyrics"},
                "has_lyrics": bool(track["lyrics"])}

    @router.get("/catalog")
    def catalogue(request: Request):
        guard(request)
        catalogue = library().catalogue()
        catalogue["tracks"] = [track_summary(track) for track in catalogue["tracks"]]
        return JSONResponse(catalogue, headers=_HEADERS)

    @router.post("/youtube/preview")
    def youtube_preview(payload: YouTubePreviewInput, request: Request):
        guard(request)
        try:
            list_id = playlist_id_from_link(payload.url)
        except PlaylistLinkError:
            raise HTTPException(422, "invalid_youtube_playlist_link") from None
        key = os.getenv("IMAGEX_YOUTUBE_DATA_API_KEY", "").strip()
        if not key and not youtube_preview_public:
            raise HTTPException(503, "youtube_data_api_not_configured") from None
        try:
            if key:
                with httpx.Client(timeout=6, follow_redirects=False, trust_env=False) as client:
                    result = preview_playlist(client, key, list_id)
            else:
                result = youtube_preview_public(list_id)
        except YouTubePreviewError as exc:
            raise HTTPException(502, str(exc), headers=_HEADERS) from None
        guard(request)
        return JSONResponse(result, headers=_HEADERS)

    @router.post("/youtube/offline")
    def youtube_offline(payload: YouTubeOfflineInput, request: Request):
        guard(request)
        ffmpeg = ffmpeg_path() if ffmpeg_path else None
        if not ffmpeg or not ffprobe or not youtube_audio:
            raise HTTPException(503, "audio_tools_unavailable")
        try:
            video_id = video_id_from_link(payload.url)
        except PlaylistLinkError:
            raise HTTPException(422, "invalid_youtube_video_link") from None
        if not export_slot.acquire(blocking=False):
            raise HTTPException(429, "audio_export_busy")
        try:
            guard(request)
            data.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(prefix=".youtube-", dir=data) as temp:
                staging = Path(temp)
                try:
                    source, tags, title = youtube_audio(video_id, staging, cancelled=safe_mode_enabled)
                except Exception:
                    guard(request)
                    raise HTTPException(502, "youtube_audio_unavailable") from None
                guard(request)
                output = staging / "offline.mp3"
                export_mp3(source, output, ffmpeg=Path(ffmpeg), ffprobe=ffprobe, metadata=tags,
                           fallback_title="".join(c for c in title if c.isprintable())[:300] or video_id,
                           quality=payload.quality,
                           musicbrainz_user_agent=os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip())
                guard(request)
                with output.open("rb") as result:
                    track = LocalMusicImport(library(), data / "blobs", ffprobe=ffprobe).import_audio("offline.mp3", result)
            guard(request)
            return JSONResponse(track_summary(track), headers=_HEADERS)
        except InvalidAudio:
            raise HTTPException(422, "invalid_audio_for_export") from None
        except AudioProbeUnavailable:
            raise HTTPException(503, "audio_tools_unavailable") from None
        finally:
            export_slot.release()

    @router.post("/offline/videos/{video_id}")
    def offline_video(video_id: str, request: Request):
        guard(request)
        if not downloaded_video or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", video_id):
            raise HTTPException(404, "offline_video_not_found")
        saved = downloaded_video(video_id)
        if not saved:
            raise HTTPException(404, "offline_video_not_found")
        ffmpeg = ffmpeg_path() if ffmpeg_path else None
        if not ffmpeg or not ffprobe:
            raise HTTPException(503, "audio_tools_unavailable")
        if not export_slot.acquire(blocking=False):
            raise HTTPException(429, "audio_export_busy")
        staging = None
        keep_for_delivery = False
        try:
            guard(request)
            source, title = saved
            title = "".join(c for c in title if c.isprintable())[:160].strip() or "Audio"
            data.mkdir(parents=True, exist_ok=True)
            staging = TemporaryDirectory(prefix=".export-", dir=data)
            output = Path(staging.name) / "offline.mp3"
            export_mp3(source, output, ffmpeg=Path(ffmpeg), ffprobe=ffprobe,
                       metadata={}, fallback_title=title,
                       musicbrainz_user_agent=os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip())
            guard(request)
            safe_name = re.sub(r'[^\w .-]', "_", title).strip(". ") or "Audio"
            response = FileResponse(output, media_type="audio/mpeg", filename=safe_name + ".mp3",
                                    headers=_HEADERS, background=BackgroundTask(staging.cleanup))
            keep_for_delivery = True
            return response
        except InvalidAudio:
            raise HTTPException(422, "invalid_audio_for_export") from None
        except AudioProbeUnavailable:
            raise HTTPException(503, "audio_tools_unavailable") from None
        finally:
            export_slot.release()
            if staging and not keep_for_delivery:
                staging.cleanup()

    @router.post("/playlists")
    def save_playlist(payload: PlaylistInput, request: Request):
        guard(request)
        try:
            saved = library().save_local_playlist(payload.name, [item.model_dump() for item in payload.items], payload.id)
        except KeyError:
            raise HTTPException(404, "playlist_not_found") from None
        except ValueError:
            raise HTTPException(422, "invalid_playlist") from None
        guard(request)
        return JSONResponse(saved, headers=_HEADERS)

    @router.post("/tracks")
    async def import_track(request: Request):
        guard(request)
        if not ffprobe:
            raise HTTPException(503, "audio_probe_unavailable")
        name = unquote(request.headers.get("x-imagex-filename", ""))
        limit = 100 * 1024 * 1024
        with SpooledTemporaryFile(max_size=1024 * 1024) as body:
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(413, "audio_too_large")
                body.write(chunk)
            body.seek(0)
            guard(request)

            def save():
                guard(request)
                return LocalMusicImport(library(), data / "blobs", ffprobe=ffprobe).import_audio(name, body)

            try:
                track = await run_in_threadpool(save)
            except InvalidAudio:
                raise HTTPException(422, "invalid_audio") from None
            except AudioProbeUnavailable:
                raise HTTPException(503, "audio_probe_unavailable") from None
        guard(request)
        return JSONResponse(track_summary(track), headers=_HEADERS)

    @router.get("/tracks/{track_id}/lyrics")
    def lyrics(track_id: str, request: Request):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{32}", track_id):
            raise HTTPException(404)
        track = library().find_track(track_id)
        text = track["lyrics"] if track and track["source"] == "local" else ""
        if not text:
            raise HTTPException(404, "lyrics_not_available", headers=_HEADERS)
        guard(request)
        return JSONResponse({"text": text}, headers=_HEADERS)

    @router.api_route("/tracks/{track_id}/audio", methods=["GET", "HEAD"])
    def audio(track_id: str, request: Request, attachment: bool = False):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{32}", track_id):
            raise HTTPException(404)
        track = library().find_track(track_id)
        digest = track["source_id"] if track and track["source"] == "local" else ""
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise HTTPException(404)
        blob = data / "blobs" / digest
        if blob.is_symlink() or not blob.is_file():
            raise HTTPException(404)
        with blob.open("rb") as f:
            header = f.read(12)
        mime = "audio/flac" if header.startswith(b"fLaC") else (
            "audio/wav" if header[:4] in (b"RIFF", b"RF64", b"RIFX") and header[8:12] == b"WAVE" else "audio/mpeg"
        )
        guard(request)
        if attachment:
            title = re.sub(r'[^\w .-]', "_", track["title"][:140]).strip(". ") or "Audio"
            extension = {"audio/flac": ".flac", "audio/wav": ".wav", "audio/mpeg": ".mp3"}[mime]
            return FileResponse(blob, media_type=mime, filename=title + extension, headers=_HEADERS)
        return FileResponse(blob, media_type=mime, headers=_HEADERS)

    return router
