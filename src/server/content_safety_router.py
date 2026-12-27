"""FastAPI REST & SSE router for Content Safety (Safe Mode / NSFW Lock)."""
from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any, NoReturn
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, Header, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
import httpx
from pydantic import BaseModel

from . import connector_registry
from .content_safety_service import (
    InvalidPinError,
    PinRequiredError,
    PinThrottledError,
    SafeModeLockedError,
    get_content_safety_service,
    unwrap_internal_proxy_urls,
)
from .content_safety_visual import get_visual_classifier

router = APIRouter(prefix="/api/content-safety", tags=["Content Safety"])


def raise_safe_mode_blocked(
    reason: str = "safe_mode",
    message: str = "Content blocked while Safe Mode is active.",
) -> NoReturn:
    raise HTTPException(
        status_code=403,
        detail={"code": "SAFE_MODE_BLOCKED", "message": message, "reason": reason},
        headers={"Cache-Control": "no-store"},
    )


def raise_safe_mode_locked(
    reason: str = "safe_mode_locked",
    message: str = "Unlock Safe Mode before performing this action.",
) -> NoReturn:
    raise HTTPException(
        status_code=403,
        detail={"code": "SAFE_MODE_LOCKED", "message": message, "reason": reason},
        headers={"Cache-Control": "no-store"},
    )


def _no_store(payload: Any, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        content=payload,
        status_code=status_code,
        headers={"Cache-Control": "private, no-store"},
    )


class ToggleRequest(BaseModel):
    enabled: bool
    pin: str | None = None


class ConfigRequest(BaseModel):
    startLockedOnBoot: bool | None = None
    policies: dict[str, Any] | None = None
    pin: str | None = None
    newPin: str | None = None
    removePin: bool = False


class OverrideRequest(BaseModel):
    entityType: str
    entityId: str
    state: str


class BatchOverrideRequest(BaseModel):
    entityType: str
    entityIds: list[str]
    state: str


class DeleteVisualModelRequest(BaseModel):
    pin: str | None = None


@router.get("/status")
async def get_content_safety_status():
    svc = get_content_safety_service()
    return _no_store(svc.get_status_payload())


@router.get("/events")
async def stream_content_safety_events():
    svc = get_content_safety_service()
    queue = svc.subscribe_events()

    async def event_stream():
        try:
            ready = {
                "type": "ready",
                "enabled": svc.is_enabled(),
                "revision": svc.get_revision(),
                "allowMusicHubInSafeMode": svc.get_policies().allow_music_hub_in_safe_mode,
                "musicHubBlocked": svc.is_music_hub_blocked(),
            }
            yield f"data: {json.dumps(ready)}\n\n"
            while True:
                try:
                    evt = await asyncio.wait_for(queue.get(), timeout=20.0)
                    yield f"data: {json.dumps(evt)}\n\n"
                except asyncio.TimeoutError:
                    yield f"data: {json.dumps({'type': 'ping', 'revision': svc.get_revision()})}\n\n"
        finally:
            svc.unsubscribe_events(queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/toggle")
async def toggle_content_safety(req: ToggleRequest):
    svc = get_content_safety_service()
    try:
        payload = await asyncio.to_thread(svc.toggle, req.enabled, pin=req.pin)
        return _no_store(payload)
    except PinThrottledError as exc:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "SAFE_MODE_PIN_THROTTLED",
                "message": str(exc),
                "retryAfterSeconds": exc.retry_after,
            },
            headers={"Cache-Control": "no-store", "Retry-After": str(exc.retry_after)},
        ) from exc
    except (PinRequiredError, InvalidPinError) as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "SAFE_MODE_PIN_INVALID", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.post("/config")
async def update_content_safety_config(req: ConfigRequest):
    svc = get_content_safety_service()
    try:
        payload = await asyncio.to_thread(
            svc.update_config,
            start_locked_on_boot=req.startLockedOnBoot,
            policies=req.policies,
            pin=req.pin,
            new_pin=req.newPin,
            remove_pin=req.removePin,
        )
        return _no_store(payload)
    except PinThrottledError as exc:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "SAFE_MODE_PIN_THROTTLED",
                "message": str(exc),
                "retryAfterSeconds": exc.retry_after,
            },
            headers={"Cache-Control": "no-store", "Retry-After": str(exc.retry_after)},
        ) from exc
    except (PinRequiredError, InvalidPinError) as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "SAFE_MODE_PIN_INVALID", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_CONFIG", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.get("/overrides")
async def get_content_safety_overrides():
    svc = get_content_safety_service()
    try:
        return _no_store(svc.get_overrides_payload())
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)


@router.put("/override")
async def put_content_safety_override(req: OverrideRequest):
    svc = get_content_safety_service()
    try:
        res = await asyncio.to_thread(svc.set_override, req.entityType, req.entityId, req.state)
        return _no_store(res)
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_OVERRIDE", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.put("/overrides/batch")
async def put_content_safety_overrides_batch(req: BatchOverrideRequest):
    svc = get_content_safety_service()
    try:
        res = await asyncio.to_thread(svc.set_overrides_batch, req.entityType, req.entityIds, req.state)
        return _no_store(res)
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_OVERRIDE", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.delete("/learned-domains/{domain:path}")
async def delete_learned_safety_domain(domain: str):
    svc = get_content_safety_service()
    try:
        deleted = await asyncio.to_thread(svc.delete_learned_domain, domain)
        return _no_store({"ok": True, "deleted": deleted, "domain": domain})
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)


def _gather_library_snapshot():
    from . import profile_favorites_service, server as srv

    srv._load_albums_from_disk()
    albums = srv._raw_albums_dicts()
    videos = srv.video_service.list_all_videos(include_hidden=True)
    favs = profile_favorites_service.load_favorite_profiles(include_hidden=True)
    creator_map = srv._load_creator_folder_map()
    return albums, videos, favs, creator_map


def _unrated_external_hosts(svc, albums: list[dict], videos: list[dict], favs: list[dict]) -> dict[str, int]:
    counts: dict[str, int] = {}
    with connector_registry.connector_config_paths_for_scan():
        raw_candidates: list[Any] = []
        for a in albums:
            if isinstance(a, dict):
                raw_candidates.extend((a.get("source_page"), a.get("forum_thread_url")))
        for v in videos:
            if isinstance(v, dict):
                raw_candidates.extend((v.get("source_url"), v.get("custom_stream_url"), v.get("stream_url")))
        for f in favs:
            if isinstance(f, dict):
                raw_candidates.append(f.get("url"))

        for raw_url in raw_candidates:
            for u in unwrap_internal_proxy_urls(str(raw_url or "")):
                if not u or not u.startswith(("http://", "https://")):
                    continue
                host = (urlsplit(u).hostname or "").lower().removeprefix("www.").removeprefix("m.")
                if not host or svc._is_mixed_host_or_source(host):
                    continue
                if connector_registry.get_content_rating_for_host(host) != "auto":
                    continue
                verdict = svc.classify_url(u)
                if verdict.is_nsfw:
                    continue
                counts[host] = counts.get(host, 0) + 1
    return counts


@router.get("/visual/status")
async def get_visual_safety_status():
    svc = get_content_safety_service()
    visual = get_visual_classifier(svc.state_path.parent)
    return _no_store(visual.get_status(threshold=svc.get_policies().visual_classifier_threshold))


@router.post("/visual/download")
async def download_visual_safety_model():
    svc = get_content_safety_service()
    visual = get_visual_classifier(svc.state_path.parent)
    try:
        status = await visual.download_model()
        return _no_store(status)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail={"code": "VISUAL_MODEL_DOWNLOAD_FAILED", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.post("/visual/scan")
async def start_visual_safety_scan():
    svc = get_content_safety_service()
    if svc.is_enabled():
        raise_safe_mode_locked()
    visual = get_visual_classifier(svc.state_path.parent)
    albums, videos, favs, creator_map = await asyncio.to_thread(_gather_library_snapshot)
    data_dir = svc.state_path.parent
    thumbs_dir = data_dir / "videos" / ".thumbnails"
    try:
        from . import server as srv
        srv_thumbs = getattr(getattr(srv, "video_service", None), "thumbnails_dir", None)
        if srv_thumbs:
            thumbs_dir = Path(srv_thumbs)
    except Exception as exc:
        logging.getLogger(__name__).debug("visual_scan_thumbs_dir_fallback err=%s", exc)
    candidates: list[Path] = []

    with connector_registry.connector_config_paths_for_scan():
        nsfw_creators = svc.build_nsfw_creator_folder_set(favs)
        nsfw_v_folders = svc.find_nsfw_dedicated_folders(
            videos, kind="video", creator_folder_map=creator_map, nsfw_creator_folders=nsfw_creators
        )
        for v in videos:
            if not isinstance(v, dict):
                continue
            if svc.classify_video(
                v,
                creator_folder_map=creator_map,
                nsfw_creator_folders=nsfw_creators,
                nsfw_dedicated_folders=nsfw_v_folders,
            ).is_nsfw:
                continue
            vid = str(v.get("id") or "").strip()
            if vid:
                for ext in (".jpg", ".jpeg", ".png", ".webp"):
                    tp = thumbs_dir / f"{vid}{ext}"
                    if tp.is_file():
                        candidates.append(tp)
                        break

        nsfw_a_folders = svc.find_nsfw_dedicated_folders(
            albums, kind="album", nsfw_creator_folders=nsfw_creators
        )
        for a in albums:
            if not isinstance(a, dict):
                continue
            if svc.classify_album(
                a, nsfw_creator_folders=nsfw_creators, nsfw_dedicated_folders=nsfw_a_folders
            ).is_nsfw:
                continue
            cov = str(a.get("cover_image_url") or "").strip()
            if cov.startswith("local://albums/"):
                rel = cov[len("local://albums/"):].lstrip("/")
                tp = data_dir / "albums" / rel
                if tp.is_file():
                    candidates.append(tp)

    def _on_done() -> None:
        svc.notify_library_changed("visual_scan")

    try:
        status = visual.start_background_scan(candidates, on_complete=_on_done)
        return _no_store(status)
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "VISUAL_SCAN_UNAVAILABLE", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.delete("/visual/model")
async def delete_visual_safety_model(
    req: DeleteVisualModelRequest | None = Body(default=None),
    x_safe_mode_pin: str | None = Header(default=None, alias="X-Safe-Mode-Pin"),
):
    svc = get_content_safety_service()
    if svc.is_enabled():
        raise_safe_mode_locked()
    pin = (req.pin if req is not None else None) or x_safe_mode_pin
    try:
        await asyncio.to_thread(
            svc.update_config,
            policies={"visualClassifierEnabled": False},
            pin=pin,
        )
    except PinThrottledError as exc:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "SAFE_MODE_PIN_THROTTLED",
                "message": str(exc),
                "retryAfterSeconds": exc.retry_after,
            },
            headers={"Cache-Control": "no-store", "Retry-After": str(exc.retry_after)},
        ) from exc
    except (PinRequiredError, InvalidPinError) as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "SAFE_MODE_PIN_INVALID", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc
    visual = get_visual_classifier(svc.state_path.parent)
    status = await asyncio.to_thread(visual.delete_model)
    return _no_store(status)


@router.post("/scan-library-domains")
async def scan_library_unrated_domains():
    svc = get_content_safety_service()
    if svc.is_enabled():
        raise_safe_mode_locked()
    albums, videos, favs, _ = await asyncio.to_thread(_gather_library_snapshot)
    host_counts = await asyncio.to_thread(_unrated_external_hosts, svc, albums, videos, favs)
    hosts_to_probe = [h for h, _ in sorted(host_counts.items(), key=lambda kv: kv[1], reverse=True)[:40]]

    sem = asyncio.Semaphore(4)
    newly_flagged: list[str] = []

    async def _probe(host: str) -> None:
        url = f"https://{host}/"
        async with sem:
            try:
                async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
                    resp = await client.get(url)
                if resp.status_code == 200 and "html" in (resp.headers.get("content-type") or "").lower():
                    sig = svc.inspect_and_record_html(str(resp.url or url), resp.text[:262_144], headers=dict(resp.headers))
                    if sig.is_nsfw:
                        newly_flagged.append(host)
            except Exception:
                pass

    await asyncio.gather(*(_probe(h) for h in hosts_to_probe))
    return _no_store({
        "scanned": len(hosts_to_probe),
        "newlyFlagged": newly_flagged,
        "learnedDomainsCount": len(svc.get_overrides_payload().get("learnedDomains") or {}),
    })


@router.get("/audit-visible")
async def audit_visible_under_safe_mode():
    svc = get_content_safety_service()
    if svc.is_enabled():
        raise_safe_mode_locked()
    albums, videos, favs, creator_map = await asyncio.to_thread(_gather_library_snapshot)

    def _compute():
        with connector_registry.connector_config_paths_for_scan():
            bundle = connector_registry.load_connector_bundle()
            connectors_loaded = bool(
                bundle.catalogs or bundle.forums or bundle.video_portals or bundle.image_hosts or bundle.native_adapters
            )
            nsfw_creators = svc.build_nsfw_creator_folder_set(favs)
            nsfw_v_folders = svc.find_nsfw_dedicated_folders(
                videos, kind="video", creator_folder_map=creator_map, nsfw_creator_folders=nsfw_creators
            )
            nsfw_a_folders = svc.find_nsfw_dedicated_folders(
                albums, kind="album", nsfw_creator_folders=nsfw_creators
            )

            vid_folders: dict[str, dict[str, int]] = {}
            total_v = 0
            for v in videos:
                if not isinstance(v, dict):
                    continue
                if svc.classify_video(
                    v,
                    creator_folder_map=creator_map,
                    nsfw_creator_folders=nsfw_creators,
                    nsfw_dedicated_folders=nsfw_v_folders,
                ).is_nsfw:
                    continue
                total_v += 1
                fld = str(v.get("folder") or "Geral").strip() or "Geral"
                entry = vid_folders.setdefault(fld, {"visibleCount": 0, "unattributedCount": 0})
                entry["visibleCount"] += 1
                has_ext_video = any(
                    unwrap_internal_proxy_urls(str(cand or ""))
                    for cand in (v.get("source_url"), v.get("custom_stream_url"), v.get("stream_url"))
                )
                if not has_ext_video:
                    entry["unattributedCount"] += 1

            alb_folders: dict[str, dict[str, int]] = {}
            total_a = 0
            for a in albums:
                if not isinstance(a, dict):
                    continue
                if svc.classify_album(
                    a, nsfw_creator_folders=nsfw_creators, nsfw_dedicated_folders=nsfw_a_folders
                ).is_nsfw:
                    continue
                total_a += 1
                fld = str(a.get("folder") or "Geral").strip() or "Geral"
                entry = alb_folders.setdefault(fld, {"visibleCount": 0, "unattributedCount": 0})
                entry["visibleCount"] += 1
                has_ext_album = any(
                    unwrap_internal_proxy_urls(str(cand or ""))
                    for cand in (a.get("source_page"), a.get("forum_thread_url"))
                )
                if not has_ext_album:
                    entry["unattributedCount"] += 1

            host_counts = _unrated_external_hosts(svc, albums, videos, favs)
            return {
                "connectorsLoaded": connectors_loaded,
                "videoFolders": [
                    {"name": k, **val}
                    for k, val in sorted(vid_folders.items(), key=lambda kv: kv[1]["visibleCount"], reverse=True)
                ],
                "albumFolders": [
                    {"name": k, **val}
                    for k, val in sorted(alb_folders.items(), key=lambda kv: kv[1]["visibleCount"], reverse=True)
                ],
                "unratedHosts": [
                    {"host": h, "itemCount": c}
                    for h, c in sorted(host_counts.items(), key=lambda kv: kv[1], reverse=True)
                ],
                "totalVisibleVideos": total_v,
                "totalVisibleAlbums": total_a,
            }

    payload = await asyncio.to_thread(_compute)
    return _no_store(payload)
