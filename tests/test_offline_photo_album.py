from io import BytesIO
from types import SimpleNamespace

from fastapi.testclient import TestClient
from PIL import Image

from src.core.models import Album, AlbumImage
from src.server import server


def test_offline_original_manifest_order_cover_and_access(tmp_path, monkeypatch):
    album_id = "offline-fixture"
    directory = tmp_path / album_id
    directory.mkdir()
    originals = []
    items = []
    for i, color in enumerate(("red", "green", "blue")):
        out = BytesIO()
        Image.new("RGB", (81 + i, 107), color).save(out, "PNG")
        originals.append(out.getvalue())
        (directory / f"{i}.png").write_bytes(originals[-1])
        src = f"/api/proxy-image?url=local://albums/{album_id}/{i}.png"
        items.append(AlbumImage(id=f"photo-{i}", position=i, original_url=src, thumbnail_url=src, title=f"Photo {i}"))
    album = Album(album_id=album_id, title="Offline fixture", original_title="Offline fixture",
                  source_page="Upload Local", cover_image_url=items[1].original_url, images=items)
    blocked = False
    safe_mode_enabled = False
    safety = SimpleNamespace(
        is_enabled=lambda: safe_mode_enabled,
        classify_album=lambda *_args, **_kwargs: SimpleNamespace(is_nsfw=blocked),
    )
    monkeypatch.setattr(server, "ALBUMS_DIR", str(tmp_path))
    monkeypatch.setattr(server, "_completed_albums", {album_id: album})
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _: frozenset())
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    client = TestClient(server.app)
    endpoint = f"/api/albums/{album_id}/offline"
    response = client.get(endpoint)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    manifest = response.json()
    assert manifest["id"] == album_id
    assert manifest["title"] == album.title
    assert manifest["coverIndex"] == 1
    assert manifest["isNsfw"] is False
    assert [photo["title"] for photo in manifest["photos"]] == ["Photo 0", "Photo 1", "Photo 2"]
    for photo, expected in zip(manifest["photos"], originals):
        image_url = f'{endpoint}/{photo["id"]}?revision={manifest["revision"]}'
        response = client.get(image_url)
        assert response.status_code == 200
        assert response.content == expected
        assert response.headers["cache-control"] == "private, no-store"
    assert client.get(f"{endpoint}/missing?revision={manifest['revision']}").status_code == 404
    assert client.get(f"{endpoint}/{manifest['photos'][0]['id']}?revision=stale").status_code == 409
    # NSFW album is allowed when Safe Mode is explicitly OFF and stamped isNsfw=True.
    blocked = True
    safe_mode_enabled = False
    nsfw_manifest_res = client.get(endpoint)
    assert nsfw_manifest_res.status_code == 200
    nsfw_manifest = nsfw_manifest_res.json()
    assert nsfw_manifest["isNsfw"] is True
    assert nsfw_manifest["revision"] != manifest["revision"]
    nsfw_image_url = f'{endpoint}/{nsfw_manifest["photos"][0]["id"]}?revision={nsfw_manifest["revision"]}'
    assert client.get(nsfw_image_url).status_code == 200
    # NSFW album MUST be blocked whenever Safe Mode is ON.
    safe_mode_enabled = True
    assert client.get(endpoint).status_code in (403, 404)
    assert client.get(nsfw_image_url).status_code in (403, 404)
    blocked = False
    assert client.get(endpoint).status_code == 200
    safe_mode_enabled = False
    (directory / "2.png").unlink()
    assert client.get(endpoint).status_code == 404


def test_upload_retains_each_proxy_wrapped_original(tmp_path, monkeypatch):
    albums = tmp_path / "albums"
    albums.mkdir()
    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(server, "ALBUMS_DIR", str(albums))
    monkeypatch.setattr(server, "ALBUM_FOLDERS_FILE", str(tmp_path / "folders.json"))
    monkeypatch.setattr(server, "_completed_albums", {})
    monkeypatch.setattr(server, "is_auto_cloud_sync_enabled", lambda: False)
    files = []
    for index in range(3):
        out = BytesIO()
        Image.new("RGB", (81 + index, 107), (index * 50, 100, 150)).save(out, "PNG")
        files.append(("files", (f"{index}.png", out.getvalue(), "image/png")))
    result = TestClient(server.app).post("/api/albums/upload", data={"title": "Offline upload fixture"}, files=files)
    assert result.status_code == 200, result.text
    uploaded = result.json()
    path = albums / uploaded["session_id"]
    assert [image["position"] for image in uploaded["album"]["images"]] == [1, 2, 3]
    assert [(path / f"img_{index + 1}.png").read_bytes() for index in range(3)] == [value[1][1] for value in files]


def test_offline_remote_reuses_cache_follows_safe_redirects_and_retries_502(tmp_path, monkeypatch):
    import hashlib
    import json
    import httpx

    album_id = "offline-remote-fixture"
    img_cached_url = "https://cdn.example.com/cached.png"
    img_redirect_url = "https://host.example.com/redirect.png"
    img_final_url = "https://cdn.example.com/final.png"
    img_flaky_url = "https://cdn.example.com/flaky.png"

    def make_png(color):
        out = BytesIO()
        Image.new("RGB", (120, 120), color).save(out, "PNG")
        return out.getvalue()

    cached_bytes = make_png("purple")
    final_bytes = make_png("orange")
    flaky_bytes = make_png("teal")

    cache_dir = tmp_path / "img_cache"
    cache_dir.mkdir()
    cached_hash = hashlib.sha256(img_cached_url.encode("utf-8")).hexdigest()
    (cache_dir / f"{cached_hash}.bin").write_bytes(cached_bytes)
    (cache_dir / f"{cached_hash}.meta.json").write_text(
        json.dumps({"media_type": "image/png"}), encoding="utf-8"
    )

    items = [
        AlbumImage(id="p0", position=0, original_url=img_cached_url, thumbnail_url=img_cached_url, title="Cached"),
        AlbumImage(id="p1", position=1, original_url=img_redirect_url, thumbnail_url=img_redirect_url, title="Redirect"),
        AlbumImage(id="p2", position=2, original_url=img_flaky_url, thumbnail_url=img_flaky_url, title="Flaky"),
    ]
    album = Album(
        album_id=album_id,
        title="Remote offline fixture",
        original_title="Remote offline fixture",
        source_page="https://example.com/thread",
        cover_image_url=img_cached_url,
        images=items,
    )

    safe_mode_enabled = False
    nsfw_targets = set()
    safety = SimpleNamespace(
        is_enabled=lambda: safe_mode_enabled,
        classify_album=lambda *_args, **_kwargs: SimpleNamespace(is_nsfw=False),
        classify_url=lambda u, **_kwargs: SimpleNamespace(is_nsfw=(u in nsfw_targets)),
    )

    calls = []
    flaky_attempts = {"count": 0}

    class FakeClient:
        async def get(self, url, headers=None, follow_redirects=False):
            calls.append((url, follow_redirects))
            if url == img_cached_url:
                raise AssertionError("Cached original should be served from _IMAGE_CACHE_DIR without remote fetch")
            if url == img_redirect_url:
                return httpx.Response(302, headers={"Location": img_final_url})
            if url == img_final_url:
                return httpx.Response(200, content=final_bytes, headers={"Content-Type": "image/png"})
            if url == img_flaky_url:
                flaky_attempts["count"] += 1
                if flaky_attempts["count"] == 1:
                    return httpx.Response(502, content=b"bad gateway", headers={"Content-Type": "text/plain"})
                return httpx.Response(200, content=flaky_bytes, headers={"Content-Type": "image/png"})
            return httpx.Response(404)

    async def no_sleep(_seconds):
        return None

    monkeypatch.setattr(server, "_IMAGE_CACHE_DIR", str(cache_dir))
    monkeypatch.setattr(server, "_completed_albums", {album_id: album})
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _: frozenset())
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(server, "get_image_proxy_client", lambda: FakeClient())
    monkeypatch.setattr(server.asyncio, "sleep", no_sleep)

    client = TestClient(server.app)
    endpoint = f"/api/albums/{album_id}/offline"
    manifest = client.get(endpoint).json()
    rev = manifest["revision"]

    r0 = client.get(f"{endpoint}/{manifest['photos'][0]['id']}?revision={rev}")
    assert r0.status_code == 200 and r0.content == cached_bytes
    assert r0.headers["cache-control"] == "private, no-store"

    r1 = client.get(f"{endpoint}/{manifest['photos'][1]['id']}?revision={rev}")
    assert r1.status_code == 200 and r1.content == final_bytes

    r2 = client.get(f"{endpoint}/{manifest['photos'][2]['id']}?revision={rev}")
    assert r2.status_code == 200 and r2.content == flaky_bytes
    assert flaky_attempts["count"] == 2

    # Redirect hop to an NSFW target MUST be blocked when Safe Mode is ON.
    safe_mode_enabled = True
    nsfw_targets.add(img_final_url)
    r_blocked = client.get(f"{endpoint}/{manifest['photos'][1]['id']}?revision={rev}")
    assert r_blocked.status_code == 403


def test_offline_manifest_allows_animated_gif_and_rejects_videos(tmp_path, monkeypatch):
    gif_album_id = "offline-gif-fixture"
    vid_album_id = "offline-video-fixture"
    gif_dir = tmp_path / gif_album_id
    gif_dir.mkdir()
    buf = BytesIO()
    frames = [Image.new("RGB", (64, 64), "red"), Image.new("RGB", (64, 64), "blue")]
    frames[0].save(buf, format="GIF", save_all=True, append_images=frames[1:], loop=0, duration=100)
    gif_bytes = buf.getvalue()
    (gif_dir / "anim.gif").write_bytes(gif_bytes)

    gif_src = f"/api/proxy-image?url=local://albums/{gif_album_id}/anim.gif"
    gif_album = Album(
        album_id=gif_album_id,
        title="Animated GIF fixture",
        original_title="Animated GIF fixture",
        source_page="https://example.com/gifs",
        cover_image_url=gif_src,
        images=[
            AlbumImage(
                id="g0",
                position=0,
                original_url=gif_src,
                thumbnail_url=gif_src,
                title="GIF 0",
                media_type="gif",
                format="gif",
                is_animated=True,
                animation_checked=True,
            )
        ],
    )
    video_album = Album(
        album_id=vid_album_id,
        title="Video fixture",
        original_title="Video fixture",
        source_page="https://example.com/videos",
        cover_image_url="https://cdn.example.com/v.mp4",
        images=[
            AlbumImage(
                id="v0",
                position=0,
                original_url="https://cdn.example.com/v.mp4",
                thumbnail_url="https://cdn.example.com/v.jpg",
                title="MP4 0",
                media_type="image",
                format="mp4",
                is_animated=True,
            )
        ],
    )
    safety = SimpleNamespace(
        is_enabled=lambda: False,
        classify_album=lambda *_args, **_kwargs: SimpleNamespace(is_nsfw=False),
        classify_url=lambda *_args, **_kwargs: SimpleNamespace(is_nsfw=False),
    )
    monkeypatch.setattr(server, "ALBUMS_DIR", str(tmp_path))
    monkeypatch.setattr(server, "_completed_albums", {gif_album_id: gif_album, vid_album_id: video_album})
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _: frozenset())
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    client = TestClient(server.app)

    gif_endpoint = f"/api/albums/{gif_album_id}/offline"
    res = client.get(gif_endpoint)
    assert res.status_code == 200, res.text
    manifest = res.json()
    img_res = client.get(f"{gif_endpoint}/{manifest['photos'][0]['id']}?revision={manifest['revision']}")
    assert img_res.status_code == 200
    assert img_res.headers["content-type"].startswith("image/gif")
    assert img_res.content == gif_bytes

    vid_res = client.get(f"/api/albums/{vid_album_id}/offline")
    assert vid_res.status_code == 422
    assert vid_res.json()["detail"] == "offline_photo_album_required"
