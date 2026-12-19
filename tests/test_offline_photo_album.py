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
