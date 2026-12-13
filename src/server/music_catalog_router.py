"""HTTP sub-router for /api/music/catalog/v1/* (Phase 2 / C3).

Composed inside create_music_router() so it inherits the exact same guard(request),
LAN HTTPS pairing, Origin enforcement, Safe Mode lock, and offline/export services.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response, StreamingResponse
import httpx
from pydantic import BaseModel, ConfigDict, Field
from urllib.parse import urljoin

from .music_catalog_engine import (
    CatalogError,
    CatalogInvalidArgumentError,
    Ctx,
    MusicCatalogEngine,
    PageSpec,
)
from .music_catalog_models import (
    ArtistSection,
    Filter,
    MediaAccess,
    PodcastDetail,
    Result,
    VerificationRequest,
    utc_rfc3339_now,
    validate_opaque_id,
    validate_provider_id,
)
from .music_library import MusicLibrary
from .music_sources.podcast_rss import (
    MAX_REDIRECT_HOPS,
    PodcastRssCatalogProvider,
    validate_public_https_url,
)
from .music_sources.telemetry import QualityProfile

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_VALID_ARTIST_SECTIONS = frozenset({"top_songs", "albums", "singles_eps", "related_artists"})
_VALID_FILTERS = frozenset({"all", "songs", "albums", "artists", "playlists", "podcasts", "episodes"})
_MAX_OFFLINE_EPISODE_BYTES = 250 * 1024 * 1024  # 250 MiB safety cap


class PodcastFeedAddInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    feed_url: str = Field(min_length=10, max_length=2048)


class CatalogFileActionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    binding_id: str | None = Field(default=None, min_length=1, max_length=128)
    quality: QualityProfile = "source_original"
    supported_audio_codecs: list[str] | None = Field(default=None, max_length=32)
    recording_id: str | None = Field(default=None, min_length=1, max_length=128)
    release_id: str | None = Field(default=None, min_length=1, max_length=128)


class CatalogOfflineInput(CatalogFileActionInput):
    device_only: bool = False


@dataclass
class MusicRouterDeps:
    data: Path
    ffprobe: Path | None
    safe_mode_enabled: Callable[[], bool]
    guard: Callable[[Request], None]
    is_loopback_request: Callable[[Request], bool]
    owner_scope_for_request: Callable[[Request], str]
    library: Callable[[], MusicLibrary]
    engine: MusicCatalogEngine
    save_youtube_offline_by_id: Callable[[str, QualityProfile, list[str] | None, Request], JSONResponse]
    export_local_track_by_id: Callable[[str, QualityProfile, list[str] | None, str | None, str | None, Request], Response]
    prepare_youtube_device_audio: Callable[[str, QualityProfile, list[str] | None, Request], Response] | None = None


def _raise_catalog_http(exc: CatalogError) -> None:
    headers = dict(_HEADERS)
    if exc.status_code == 429 and exc.retry_after is not None:
        headers["Retry-After"] = str(max(1, int(round(exc.retry_after))))
    raise HTTPException(status_code=exc.status_code, detail=exc.detail, headers=headers) from None


def _build_ctx(request: Request, deps: MusicRouterDeps, locale: str, market: str) -> Ctx:
    try:
        loc: Literal["pt-BR", "en-US"] = locale  # type: ignore[assignment]
        return Ctx(
            locale=loc,
            market=market,
            scope=deps.owner_scope_for_request(request),
            safety_generation=deps.engine.cache.safety_generation,
        )
    except CatalogError as exc:
        _raise_catalog_http(exc)
        raise  # pragma: no cover


def _build_page(limit: int, cursor: str | None) -> PageSpec:
    try:
        return PageSpec(limit=limit, cursor=cursor)
    except CatalogError as exc:
        _raise_catalog_http(exc)
        raise  # pragma: no cover


def _validate_ids(provider: str, entity_id: str | None = None) -> tuple[str, str]:
    try:
        pid = validate_provider_id(provider)
        eid = validate_opaque_id(entity_id) if entity_id is not None else ""
        return pid, eid
    except ValueError:
        raise HTTPException(422, "catalog_invalid_argument", headers=_HEADERS) from None


def create_music_catalog_router(deps: MusicRouterDeps) -> APIRouter:
    router = APIRouter(prefix="/catalog/v1", include_in_schema=False)

    @router.get("/providers")
    def get_providers(request: Request):
        deps.guard(request)
        try:
            res = deps.engine.providers()
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/search")
    async def search_aggregated(
        request: Request,
        q: str = Query(default=""),
        filter: str = Query(default="all"),
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        if filter not in _VALID_FILTERS:
            raise HTTPException(422, "catalog_invalid_argument", headers=_HEADERS)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            flt: Filter = filter  # type: ignore[assignment]
            res = await deps.engine.search_aggregated(ctx, q, flt, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.post("/podcasts/feeds")
    async def add_podcast_feed(payload: PodcastFeedAddInput, request: Request):
        deps.guard(request)
        try:
            prov = deps.engine.registry.get_podcast("podcast_rss")
        except CatalogError as exc:
            _raise_catalog_http(exc)
        adder = getattr(prov, "add_or_refresh_feed", None)
        if adder is None:
            raise HTTPException(409, "catalog_capability_unavailable", headers=_HEADERS)
        try:
            detail, _not_modified = await run_in_threadpool(adder, payload.feed_url)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        result = Result[PodcastDetail](
            schema_version=1,
            data=detail,
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )
        return JSONResponse(result.model_dump(mode="json"), status_code=201, headers=_HEADERS)

    @router.get("/{provider}/home")
    async def get_home(
        provider: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, _ = _validate_ids(provider)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.home(pid, ctx, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/explore")
    async def get_explore(
        provider: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, _ = _validate_ids(provider)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.explore(pid, ctx, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/collections/{collection_id}")
    async def get_collection(
        provider: str,
        collection_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
        refresh: bool = Query(default=False),
    ):
        deps.guard(request)
        pid, cid = _validate_ids(provider, collection_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.collection(pid, ctx, cid, page, refresh=refresh)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/moods/{mood_id}")
    async def get_mood(
        provider: str,
        mood_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, mid = _validate_ids(provider, mood_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.mood(pid, ctx, mid, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/search")
    async def search_provider(
        provider: str,
        request: Request,
        q: str = Query(default=""),
        filter: str = Query(default="all"),
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, _ = _validate_ids(provider)
        if filter not in _VALID_FILTERS:
            raise HTTPException(422, "catalog_invalid_argument", headers=_HEADERS)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            flt: Filter = filter  # type: ignore[assignment]
            res = await deps.engine.search(pid, ctx, q, flt, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/artists/{artist_id}")
    async def get_artist(
        provider: str,
        artist_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, aid = _validate_ids(provider, artist_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.artist(pid, ctx, aid, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/artists/{artist_id}/{section}")
    async def get_artist_section(
        provider: str,
        artist_id: str,
        section: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, aid = _validate_ids(provider, artist_id)
        if section not in _VALID_ARTIST_SECTIONS:
            raise HTTPException(422, "catalog_invalid_argument", headers=_HEADERS)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            sec: ArtistSection = section  # type: ignore[assignment]
            res = await deps.engine.artist_section(pid, ctx, aid, sec, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/albums/{album_id}")
    async def get_album(
        provider: str,
        album_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
        refresh: bool = Query(default=False),
        manifest: bool = Query(default=False),
    ):
        deps.guard(request)
        pid, aid = _validate_ids(provider, album_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = (await deps.engine.collection_manifest(pid, ctx, "album", aid, page, refresh=refresh)
                   if manifest else await deps.engine.album(pid, ctx, aid, page, refresh=refresh))
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/playlists/{playlist_id}")
    async def get_playlist(
        provider: str,
        playlist_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
        manifest: bool = Query(default=False),
        refresh: bool = Query(default=False),
    ):
        deps.guard(request)
        pid, plid = _validate_ids(provider, playlist_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = (await deps.engine.collection_manifest(pid, ctx, "playlist", plid, page, refresh=refresh)
                   if manifest else await deps.engine.playlist(pid, ctx, plid, page))
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.post("/{provider}/{collection_kind}/{entity_id}/verification")
    async def verify_collection(
        provider: str, collection_kind: Literal["playlists", "albums"], entity_id: str,
        payload: VerificationRequest, request: Request, locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
    ):
        deps.guard(request)
        pid, eid = _validate_ids(provider, entity_id)
        ctx = _build_ctx(request, deps, locale, market)
        try:
            result = await deps.engine.verify_collection(
                pid, ctx, "playlist" if collection_kind == "playlists" else "album", eid, payload,
            )
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(result.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/radio/{song_id}")
    async def get_radio(
        provider: str,
        song_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, sid = _validate_ids(provider, song_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.radio(pid, ctx, sid, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/podcasts/{podcast_id}")
    async def get_podcast(
        provider: str,
        podcast_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
        limit: int = Query(default=20),
        cursor: str | None = Query(default=None),
    ):
        deps.guard(request)
        pid, pod_id = _validate_ids(provider, podcast_id)
        ctx = _build_ctx(request, deps, locale, market)
        page = _build_page(limit, cursor)
        try:
            res = await deps.engine.podcast(pid, ctx, pod_id, page)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/episodes/{episode_id}")
    async def get_episode(
        provider: str,
        episode_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
    ):
        deps.guard(request)
        pid, eid = _validate_ids(provider, episode_id)
        ctx = _build_ctx(request, deps, locale, market)
        try:
            res = await deps.engine.episode(pid, ctx, eid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/episodes/{episode_id}/actions")
    def get_episode_actions(provider: str, episode_id: str, request: Request):
        deps.guard(request)
        pid, eid = _validate_ids(provider, episode_id)
        try:
            prov = deps.engine.registry.get_podcast(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        resolver = getattr(prov, "resolve_episode_actions", None)
        access = resolver(eid) if resolver is not None else MediaAccess(reason="catalog_capability_unavailable")
        result = Result[MediaAccess](
            schema_version=1,
            data=access,
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )
        deps.guard(request)
        return JSONResponse(result.model_dump(mode="json"), headers=_HEADERS)

    def _fetch_episode_enclosure_response(
        prov: Any,
        episode_id: str,
        request: Request,
        *,
        method: str,
        range_header: str | None,
        for_offline: bool,
    ) -> Response:
        enclosure_resolver = getattr(prov, "resolve_episode_enclosure", None)
        if enclosure_resolver is None:
            raise HTTPException(409, "catalog_capability_unavailable", headers=_HEADERS)
        try:
            enc = enclosure_resolver(episode_id)
        except CatalogError as exc:
            _raise_catalog_http(exc)

        dns_resolver = getattr(prov, "_dns_resolver", None)
        client_factory = getattr(prov, "_http_client_factory", None) or (
            lambda: httpx.Client(timeout=httpx.Timeout(15.0, connect=3.0), follow_redirects=False, trust_env=False)
        )

        req_headers = {"User-Agent": "ImageX-MusicHub/1.0"}
        if range_header and not for_offline:
            req_headers["Range"] = range_header

        current_url = enc["enclosure_url"]
        with client_factory() as client:
            for hop in range(MAX_REDIRECT_HOPS + 1):
                deps.guard(request)
                try:
                    resp = client.request(method, current_url, headers=req_headers)
                except httpx.HTTPError:
                    raise HTTPException(503, "catalog_provider_unavailable", headers=_HEADERS) from None
                if resp.status_code in (301, 302, 303, 307, 308):
                    if hop >= MAX_REDIRECT_HOPS:
                        raise HTTPException(422, "too_many_redirects", headers=_HEADERS)
                    loc = resp.headers.get("location")
                    if not loc:
                        raise HTTPException(502, "catalog_upstream_invalid", headers=_HEADERS)
                    try:
                        current_url = validate_public_https_url(urljoin(current_url, loc.strip()), dns_resolver=dns_resolver)
                    except CatalogError as exc:
                        _raise_catalog_http(exc)
                    continue
                if resp.status_code >= 400:
                    if resp.status_code == 416:
                        raise HTTPException(416, "range_not_satisfiable", headers=_HEADERS)
                    raise HTTPException(502, "catalog_upstream_invalid", headers=_HEADERS)
                body = b"" if method == "HEAD" else resp.content
                if for_offline and len(body) > _MAX_OFFLINE_EPISODE_BYTES:
                    raise HTTPException(413, "episode_too_large", headers=_HEADERS)
                out_headers = dict(_HEADERS)
                out_headers["X-ImageX-Episode-Id"] = episode_id
                out_headers["Accept-Ranges"] = resp.headers.get("accept-ranges", "bytes")
                if "content-range" in resp.headers:
                    out_headers["Content-Range"] = resp.headers["content-range"]
                if "content-length" in resp.headers:
                    out_headers["Content-Length"] = resp.headers["content-length"]
                elif method != "HEAD":
                    out_headers["Content-Length"] = str(len(body))
                if "etag" in resp.headers:
                    out_headers["ETag"] = resp.headers["etag"]
                mime = (resp.headers.get("content-type") or enc["enclosure_mime"] or "audio/mpeg").split(";")[0].strip()
                deps.guard(request)
                return Response(
                    content=body,
                    status_code=resp.status_code,
                    media_type=mime,
                    headers=out_headers,
                )
        raise HTTPException(422, "too_many_redirects", headers=_HEADERS)

    @router.api_route("/{provider}/episodes/{episode_id}/stream", methods=["GET", "HEAD"])
    async def stream_episode(provider: str, episode_id: str, request: Request):
        deps.guard(request)
        pid, eid = _validate_ids(provider, episode_id)
        try:
            prov = deps.engine.registry.get_podcast(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        return await run_in_threadpool(
            _fetch_episode_enclosure_response,
            prov,
            eid,
            request,
            method=request.method,
            range_header=request.headers.get("range"),
            for_offline=False,
        )

    @router.get("/{provider}/episodes/{episode_id}/offline")
    async def offline_episode(provider: str, episode_id: str, request: Request):
        deps.guard(request)
        pid, eid = _validate_ids(provider, episode_id)
        try:
            prov = deps.engine.registry.get_podcast(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        return await run_in_threadpool(
            _fetch_episode_enclosure_response,
            prov,
            eid,
            request,
            method="GET",
            range_header=None,
            for_offline=True,
        )

    @router.get("/{provider}/art/{art_id}")
    async def get_editorial_art(provider: str, art_id: str, request: Request):
        deps.guard(request)
        pid, aid = _validate_ids(provider, art_id)
        try:
            prov = deps.engine.registry.get(pid)
            fetcher = getattr(prov, "fetch_editorial_art", None)
            if fetcher is None:
                raise HTTPException(404, "catalog_not_found", headers=_HEADERS)
            try:
                img_bytes, mime = await fetcher(aid, safety_generation=deps.engine.cache.safety_generation)
            except TypeError:
                img_bytes, mime = await fetcher(aid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return Response(content=img_bytes, media_type=mime, headers=_HEADERS)

    @router.get("/{provider}/songs/{song_id}")
    async def get_song(
        provider: str,
        song_id: str,
        request: Request,
        locale: str = Query(default="pt-BR"),
        market: str = Query(default="ZZ"),
    ):
        deps.guard(request)
        pid, sid = _validate_ids(provider, song_id)
        ctx = _build_ctx(request, deps, locale, market)
        try:
            res = await deps.engine.song(pid, ctx, sid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        deps.guard(request)
        return JSONResponse(res.model_dump(mode="json"), headers=_HEADERS)

    @router.get("/{provider}/songs/{song_id}/actions")
    def get_song_actions(provider: str, song_id: str, request: Request):
        deps.guard(request)
        pid, sid = _validate_ids(provider, song_id)
        try:
            prov = deps.engine.registry.get(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        resolver = getattr(prov, "resolve_song_actions", None)
        if resolver is None:
            access = MediaAccess(reason="catalog_capability_unavailable")
        else:
            access = resolver(sid)
        result = Result[MediaAccess](
            schema_version=1,
            data=access,
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )
        deps.guard(request)
        return JSONResponse(result.model_dump(mode="json"), headers=_HEADERS)

    def authorize_file_action(prov, sid, payload, request):
        if not payload.binding_id:
            return
        try:
            request.state.catalog_audio = prov.collection_sessions.authorized_audio(
                payload.binding_id, deps.owner_scope_for_request(request), deps.engine.cache.safety_generation, sid,
            )
        except CatalogError as exc:
            _raise_catalog_http(exc)

    @router.post("/{provider}/songs/{song_id}/offline")
    def save_song_offline(
        provider: str,
        song_id: str,
        payload: CatalogOfflineInput,
        request: Request,
    ):
        deps.guard(request)
        pid, sid = _validate_ids(provider, song_id)
        try:
            prov = deps.engine.registry.get(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        if pid != "youtube_music":
            raise HTTPException(409, "catalog_capability_unavailable", headers=_HEADERS)
        authorize_file_action(prov, sid, payload, request)
        if payload.device_only:
            if deps.prepare_youtube_device_audio is None:
                raise HTTPException(503, "audio_tools_unavailable", headers=_HEADERS)
            return deps.prepare_youtube_device_audio(sid, payload.quality, payload.supported_audio_codecs, request)
        resp = deps.save_youtube_offline_by_id(sid, payload.quality, payload.supported_audio_codecs, request)
        # Idempotently persist catalog_alias linking external song_id -> local track id
        try:
            import json
            body = json.loads(resp.body.decode("utf-8"))
            track_id = body.get("id")
            if isinstance(track_id, str) and track_id:
                deps.library().set_catalog_alias(pid, "song", sid, track_id)
        except Exception:
            pass
        return resp

    @router.post("/{provider}/songs/{song_id}/export")
    def export_song(
        provider: str,
        song_id: str,
        payload: CatalogFileActionInput,
        request: Request,
    ):
        deps.guard(request)
        pid, sid = _validate_ids(provider, song_id)
        try:
            prov = deps.engine.registry.get(pid)
        except CatalogError as exc:
            _raise_catalog_http(exc)
        authorize_file_action(prov, sid, payload, request)
        # Local aliases do not attest that their bytes belong to the bound recording.
        if payload.binding_id:
            raise HTTPException(409, "catalog_capability_unavailable", headers=_HEADERS)
        resolver = getattr(prov, "resolve_local_track_id", None)
        local_track_id = resolver(sid) if resolver is not None else None
        if not local_track_id:
            # §9.4: remote track without local track_id returns 409 catalog_capability_unavailable
            raise HTTPException(409, "catalog_capability_unavailable", headers=_HEADERS)
        return deps.export_local_track_by_id(
            local_track_id,
            payload.quality,
            payload.supported_audio_codecs,
            payload.recording_id,
            payload.release_id,
            request,
        )

    return router


__all__ = ["CatalogFileActionInput", "MusicRouterDeps", "create_music_catalog_router"]
