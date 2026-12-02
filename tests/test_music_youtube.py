from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server.music_router import create_music_router
from src.server.music_sources.youtube import PlaylistLinkError, YouTubePreviewError, playlist_id_from_link, preview_playlist


@pytest.mark.parametrize("url", [
    "https://youtube.com.example.test/playlist?list=PLfixture",
    "https://attacker@youtube.com/playlist?list=PLfixture",
    "https://www.youtube.com/playlist?list=PL1&list=PL2",
    "https://www.youtube.com:444/playlist?list=PLfixture",
    "http://www.youtube.com/playlist?list=PLfixture",
    "https://www.youtube.com/watch?v=abcdefghijk",
])
def test_rejects_untrusted_or_non_playlist_links(url):
    with pytest.raises(PlaylistLinkError):
        playlist_id_from_link(url)


def _row(item, position, thumb):
    return {"id": item, "snippet": {"title": "Title shown on YouTube", "position": position,
                                   "videoOwnerChannelTitle": "Channel, not artist",
                                   "thumbnails": {"high": {"url": thumb}}},
            "contentDetails": {"videoId": "abcdefghijk"}}


def test_reads_pages_and_keeps_repeated_videos_with_separate_identity():
    assert playlist_id_from_link("https://music.youtube.com/playlist?list=PLfixture") == "PLfixture"
    urls = []
    def reply(req):
        assert req.url.host == "www.googleapis.com"
        assert req.headers["X-Goog-Api-Key"] == "fake-test-key"
        assert "fake-test-key" not in str(req.url)
        urls.append(req.url.path)
        if req.url.path.endswith("/playlists"):
            return httpx.Response(200, json={"items": [{"snippet": {"title": "Demo"}}]})
        if not req.url.params.get("pageToken"):
            return httpx.Response(200, json={"items": [_row("b", 7, "https://bad.example/a")], "nextPageToken": "next"})
        assert req.url.params["pageToken"] == "next"
        return httpx.Response(200, json={"items": [_row("a", 0, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg")]})
    with httpx.Client(transport=httpx.MockTransport(reply)) as client:
        result = preview_playlist(client, "fake-test-key", "PLfixture")
    assert len(urls) == 3
    assert result["complete"] and result["title"] == "Demo"
    a, b = result["items"]
    assert a["playlist_item_id"] == "a" and b["playlist_item_id"] == "b"
    assert a["video_id"] == b["video_id"]
    assert a["channel_name"] == "Channel, not artist"
    assert a["video_thumbnail_url"].startswith("https://i.ytimg.com/") and b["video_thumbnail_url"] is None
    assert not {"artist", "album", "lyrics", "cover"} & a.keys()


def test_preview_has_no_write_and_requires_loopback_safe_mode_off_and_key(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_YOUTUBE_DATA_API_KEY", raising=False)
    locked = {"value": False}
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: locked["value"]))
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as c:
        url = "/api/music/youtube/preview"
        payload = {"url": "https://music.youtube.com/playlist?list=PLfixture"}
        assert c.post(url, json=payload).status_code == 403
        headers = {"Origin": "http://127.0.0.1"}
        assert c.post(url, headers=headers, json=payload).json() == {"detail": "youtube_data_api_not_configured"}
        assert c.post(url, headers={**headers, "X-Forwarded-For": "1.2.3.4"}, json=payload).status_code == 404
        locked["value"] = True
        assert c.post(url, headers=headers, json=payload).status_code == 403
    assert not list(tmp_path.iterdir())


def test_upstream_failure_does_not_propagate_response_body():
    mock = httpx.MockTransport(lambda _: httpx.Response(403, text="private error output"))
    with httpx.Client(transport=mock) as client, pytest.raises(YouTubePreviewError, match="^youtube_access_or_quota$"):
        preview_playlist(client, "fake-test-key", "PLfixture")
