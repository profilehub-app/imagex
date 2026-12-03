"""Read-only metadata preview using the official YouTube Data API."""
from __future__ import annotations

import json
import re
from urllib.parse import parse_qs, urlsplit

import httpx

_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}
_ID = re.compile(r"[A-Za-z0-9_-]{2,128}")
_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_BASE = "https://www.googleapis.com/youtube/v3/"
_MAX_PAGES = 10


class PlaylistLinkError(ValueError):
    pass


class YouTubePreviewError(RuntimeError):
    pass


def playlist_id_from_link(link: str) -> str:
    try:
        parts = urlsplit(link.strip())
        ids = parse_qs(parts.query, max_num_fields=32).get("list", [])
        if (parts.scheme != "https" or parts.hostname not in _HOSTS
                or parts.username is not None or parts.password is not None
                or parts.port not in (None, 443)
                or len(ids) != 1 or not _ID.fullmatch(ids[0])):
            raise PlaylistLinkError("Invalid YouTube playlist link")
        return ids[0]
    except ValueError:
        raise PlaylistLinkError("Invalid YouTube playlist link") from None


def _text(value: object) -> str:
    return "".join(c for c in value if c.isprintable()).strip()[:300] if isinstance(value, str) else ""


def _thumbnail(snippet: dict) -> str | None:
    thumbs = snippet.get("thumbnails")
    if not isinstance(thumbs, dict):
        return None
    for size in ("high", "medium", "default"):
        props = thumbs.get(size)
        url = props.get("url") if isinstance(props, dict) else None
        if isinstance(url, str) and re.fullmatch(r"https://(?:i\.ytimg\.com|img\.youtube\.com)/[A-Za-z0-9_./-]{1,300}", url):
            return url
    return None


def preview_playlist(client: httpx.Client, api_key: str, list_id: str) -> dict:
    if not _ID.fullmatch(list_id):
        raise PlaylistLinkError("Invalid YouTube playlist ID")

    def get(resource: str, params: dict) -> dict:
        try:
            with client.stream("GET", _BASE + resource, params=params, headers={"X-Goog-Api-Key": api_key}) as res:
                if res.status_code in (403, 404, 429):
                    raise YouTubePreviewError("youtube_access_or_quota")
                res.raise_for_status()
                data = bytearray()
                for chunk in res.iter_bytes():
                    if len(data) + len(chunk) > 1024 * 1024:
                        raise YouTubePreviewError("youtube_response_too_large")
                    data.extend(chunk)
                parsed = json.loads(data)
                if not isinstance(parsed, dict):
                    raise ValueError
                return parsed
        except (httpx.HTTPError, ValueError):
            raise YouTubePreviewError("youtube_upstream_error") from None

    info = get("playlists", {"id": list_id, "part": "snippet", "fields": "items(snippet(title))"})
    try:
        name = _text(info["items"][0]["snippet"]["title"])
    except (IndexError, KeyError, TypeError):
        raise YouTubePreviewError("youtube_playlist_unavailable") from None
    rows = []
    tokens = set()
    token = None
    for _ in range(_MAX_PAGES):
        query = {"playlistId": list_id, "maxResults": 50, "part": "snippet,contentDetails",
                 "fields": "nextPageToken,items(id,snippet(title,position,videoOwnerChannelTitle,thumbnails),contentDetails(videoId))"}
        if token:
            query["pageToken"] = token
        payload = get("playlistItems", query)
        try:
            for item in payload["items"]:
                sn = item["snippet"]
                video = item["contentDetails"]["videoId"]
                if not isinstance(video, str) or not _VIDEO_ID.fullmatch(video):
                    raise ValueError
                pos = sn["position"]
                if type(pos) is not int or pos < 0:
                    raise ValueError
                rows.append({"playlist_item_id": _text(item["id"]), "position": pos,
                             "video_id": video, "video_title": _text(sn.get("title")),
                             "channel_name": _text(sn.get("videoOwnerChannelTitle")),
                             "video_thumbnail_url": _thumbnail(sn)})
        except (KeyError, TypeError, ValueError, AttributeError):
            raise YouTubePreviewError("youtube_invalid_playlist_data") from None
        token = payload.get("nextPageToken")
        if not token:
            return {"playlist_id": list_id, "title": name, "items": sorted(rows, key=lambda row: row["position"]),
                    "complete": True}
        if not isinstance(token, str) or len(token) > 512 or token in tokens:
            raise YouTubePreviewError("youtube_invalid_page_token")
        tokens.add(token)
    return {"playlist_id": list_id, "title": name, "items": sorted(rows, key=lambda row: row["position"]),
            "complete": False}


def video_id_from_link(link: str) -> str:
    try:
        parts = urlsplit(link.strip())
        if (parts.scheme != "https" or parts.hostname not in _HOSTS or parts.username is not None
                or parts.password is not None or parts.port not in (None, 443)):
            raise ValueError
        if parts.hostname == "youtu.be":
            video = parts.path.removeprefix("/")
        elif parts.path == "/watch":
            keys = parse_qs(parts.query, max_num_fields=32).get("v", [])
            video = keys[0] if len(keys) == 1 else ""
        else:
            video = ""
        if not _VIDEO_ID.fullmatch(video):
            raise ValueError
        return video
    except ValueError:
        raise PlaylistLinkError("Invalid YouTube video link") from None


def public_playlist_preview(list_id: str) -> dict:
    """Bounded public metadata lookup, without account credentials."""
    import yt_dlp

    if not _ID.fullmatch(list_id):
        raise PlaylistLinkError("Invalid YouTube playlist ID")
    try:
        with yt_dlp.YoutubeDL({
            "quiet": True, "no_warnings": True, "extract_flat": "in_playlist",
            "playlistend": 51, "socket_timeout": 8, "extractor_retries": 0,
            "cachedir": False, "ignoreerrors": False,
        }) as downloader:
            result = downloader.extract_info("https://www.youtube.com/playlist?list=" + list_id, download=False)
        entries = result["entries"]
        if not isinstance(entries, list):
            raise ValueError
        rows = []
        for position, entry in enumerate(entries[:50]):
            video = entry.get("id") if isinstance(entry, dict) else None
            if not isinstance(video, str) or not _VIDEO_ID.fullmatch(video):
                raise ValueError
            rows.append({"playlist_item_id": str(position), "position": position,
                         "video_id": video, "video_title": _text(entry.get("title")),
                         "channel_name": _text(entry.get("channel") or entry.get("uploader")),
                         "video_thumbnail_url": None})
        return {"playlist_id": list_id, "title": _text(result["title"]),
                "items": rows, "complete": len(entries) <= 50}
    except (yt_dlp.utils.DownloadError, KeyError, ValueError, TypeError):
        raise YouTubePreviewError("youtube_playlist_unavailable") from None


def public_playlist_page(
    list_id: str,
    *,
    offset: int = 0,
    batch_size: int = 50,
) -> dict:
    """Paginated public playlist enumerator (batches of up to 50) for full imports (Phase 6 / F2).

    Preserves `public_playlist_preview` untouched for legacy callers.
    Examines batch_size + 1 entries starting at offset + 1 so 50/51/52 boundaries are exact.
    """
    import yt_dlp

    if not _ID.fullmatch(list_id):
        raise PlaylistLinkError("Invalid YouTube playlist ID")
    start = max(0, int(offset))
    size = max(1, min(int(batch_size), 50))
    try:
        with yt_dlp.YoutubeDL({
            "quiet": True,
            "no_warnings": True,
            "extract_flat": "in_playlist",
            "playliststart": start + 1,
            "playlistend": start + size + 1,
            "socket_timeout": 8,
            "extractor_retries": 0,
            "cachedir": False,
            "ignoreerrors": True,
        }) as downloader:
            result = downloader.extract_info(
                "https://www.youtube.com/playlist?list=" + list_id,
                download=False,
            )
        if not isinstance(result, dict):
            raise ValueError("empty_playlist_result")
        entries = result.get("entries")
        if not isinstance(entries, list):
            raise ValueError("missing_entries")
        has_more = len(entries) > size
        page_entries = entries[:size]
        rows = []
        for idx, entry in enumerate(page_entries):
            pos = start + idx + 1
            if not isinstance(entry, dict):
                rows.append({
                    "origin_entry_id": f"yt_pos_{pos}",
                    "position": pos,
                    "kind": "unavailable",
                    "video_id": None,
                    "title": "",
                    "artists": [],
                    "duration_ms": None,
                })
                continue
            vid = entry.get("id")
            valid_vid = vid if isinstance(vid, str) and _VIDEO_ID.fullmatch(vid) else None
            dur_s = entry.get("duration")
            dur_ms = int(dur_s * 1000) if isinstance(dur_s, (int, float)) and dur_s > 0 else None
            channel = _text(entry.get("channel") or entry.get("uploader"))
            rows.append({
                "origin_entry_id": f"yt_{pos}_{valid_vid or 'unavail'}",
                "position": pos,
                "kind": "song" if valid_vid else "unavailable",
                "video_id": valid_vid,
                "title": _text(entry.get("title")),
                "artists": [channel] if channel else [],
                "duration_ms": dur_ms,
            })
        raw_total = result.get("playlist_count")
        total_hint = int(raw_total) if isinstance(raw_total, int) and raw_total > 0 else None
        return {
            "playlist_id": list_id,
            "title": _text(result.get("title")) or list_id,
            "items": rows,
            "has_more": has_more,
            "next_offset": (start + len(rows)) if has_more else None,
            "total_hint": total_hint,
        }
    except PlaylistLinkError:
        raise
    except Exception:
        raise YouTubePreviewError("youtube_playlist_unavailable") from None
