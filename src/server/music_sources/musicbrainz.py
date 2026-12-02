"""Conservative, opt-in recording lookup. Never guess an album from a recording."""
import re
from threading import Lock
from time import monotonic

import httpx

from .local import _tag

_ISRC = re.compile(r"[A-Z]{2}[A-Z0-9]{3}[0-9]{7}")
_SEARCH = "https://musicbrainz.org/ws/2/recording/"
_LOCK = Lock()
_not_before = 0.0


def lookup_recording(isrc: str, user_agent: str) -> dict:
    """Return only recording facts, or empty if unavailable, ambiguous, or throttled."""
    global _not_before
    isrc = isrc.strip().upper().replace("-", "")
    if not user_agent or not _ISRC.fullmatch(isrc):
        return {}
    with _LOCK:
        if monotonic() < _not_before:
            return {}
        _not_before = monotonic() + 1.05
    try:
        with httpx.Client(timeout=3, follow_redirects=False, trust_env=False,
                          headers={"User-Agent": user_agent}) as client:
            response = client.get(_SEARCH, params={"query": f"isrc:{isrc}", "fmt": "json", "limit": 2})
        response.raise_for_status()
        data = response.json()
        if data.get("count") != 1 or len(data["recordings"]) != 1:
            return {}
        recording = data["recordings"][0]
        if isrc not in recording.get("isrcs", []) or recording.get("video") is True:
            return {}
        artists = "".join(
            (item.get("name") or item["artist"]["name"]) + (item.get("joinphrase") or "")
            for item in recording["artist-credit"]
        )
        return {key: value for key, value in
                {"title": _tag(recording["title"]), "artist": _tag(artists)}.items() if value}
    except (httpx.HTTPError, KeyError, IndexError, ValueError, TypeError, AttributeError):
        return {}
