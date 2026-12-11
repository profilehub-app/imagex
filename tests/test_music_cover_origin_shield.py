"""Tests for origin-side cover shielding: atomic writes and catalog album cover persistence."""
from __future__ import annotations

import hashlib

import base64
from io import BytesIO
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image, ImageDraw
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_router import _atomic_write_cover_bytes, create_music_router


def _square_cover_bytes(color: tuple[int, int, int] = (40, 120, 200), fmt: str = "JPEG") -> bytes:
    img = Image.new("RGB", (600, 600), color)
    draw = ImageDraw.Draw(img)
    draw.rectangle((100, 100, 500, 500), fill=(220, 230, 240))
    buf = BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _make_edition(release_id: str = "catalog:youtube_music:MPREb_test01", **extra) -> dict:
    payload = {
        "release_id": release_id,
        "album_title": "Shielded Album",
        "album_artist": "Test Artist",
        "total_tracks": 1,
        "total_discs": 1,
        "tracks": [
            {
                "release_id": release_id,
                "recording_id": "rec:youtube_music:vid00000001",
                "disc_number": 1,
                "track_number": 1,
                "recording": {
                    "recording_id": "rec:youtube_music:vid00000001",
                    "title": "Opening Track",
                    "track_artists": ["Test Artist"],
                    "source_ref": {"provider": "youtube_music", "external_id": "vid00000001"},
                },
            }
        ],
    }
    payload.update(extra)
    return payload


def _build_client(tmp_path: Path) -> TestClient:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, lambda: None, lambda: False))
    return TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51002))


def test_atomic_write_cover_bytes_writes_cleanly_and_cleans_tmp_on_error(tmp_path, monkeypatch):
    covers_dir = tmp_path / "covers"
    target = covers_dir / ("a" * 64 + ".jpg")
    original = _square_cover_bytes((20, 40, 60))

    _atomic_write_cover_bytes(target, original)
    assert target.read_bytes() == original
    assert not list(covers_dir.glob("*.tmp"))

    # Simulate failure during os.replace: original file must remain intact and no .tmp left behind
    def boom_replace(_src, _dst):
        raise OSError("simulated disk error")

    monkeypatch.setattr("src.server.music_router.os.replace", boom_replace)
    with pytest.raises(OSError, match="simulated disk error"):
        _atomic_write_cover_bytes(target, _square_cover_bytes((200, 10, 10)))

    assert target.read_bytes() == original
    assert not list(covers_dir.glob("*.tmp"))


def test_put_library_album_persists_cover_from_data_url_and_resolves_proxy_source_url(tmp_path):
    raw = _square_cover_bytes((50, 160, 110))
    data_url = f"data:image/jpeg;base64,{base64.b64encode(raw).decode('ascii')}"
    real_url = "https://lh3.googleusercontent.com/test-album-cover=w600-h600-l90-rj"
    art_id = "ea_" + ("1" * 20)
    proxy_path = f"/api/music/catalog/v1/youtube_music/art/{art_id}"

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    lib.set_catalog_alias("youtube_music_art", "art", art_id, f"cover|{real_url}")

    headers = {"Origin": "http://127.0.0.1"}
    payload = _make_edition(cover_source_url=proxy_path, cover_data_url=data_url)

    with _build_client(tmp_path) as client:
        res = client.put("/api/music/metadata/library-albums", json=payload, headers=headers)
        assert res.status_code == 200, res.text
        saved = res.json()
        assert saved["cover_art"] is not None
        cover_id = saved["cover_art"]["cover_id"]
        assert saved["cover_art"]["source_url"] == real_url
        assert (tmp_path / "covers" / cover_id).is_file()
        assert not list((tmp_path / "covers").glob("*.tmp"))

        # Serving persisted cover from disk works
        cov_res = client.get(f"/api/music/metadata/covers/{cover_id}")
        assert cov_res.status_code == 200
        assert cov_res.content[:2] == b"\xff\xd8"


def test_put_library_album_fetches_from_source_url_and_self_heals_atomically(tmp_path, monkeypatch):
    raw = _square_cover_bytes((90, 90, 210))
    real_url = "https://lh3.googleusercontent.com/server-fetch-cover=w600-h600-l90-rj"
    calls: list[str] = []

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method: str, url: str):
            resp = self.get(url)
            class _Ctx:
                def __enter__(self_inner): return resp
                def __exit__(self_inner, *a): return False
            return _Ctx()

        def get(self, url: str):
            calls.append(url)
            req = httpx.Request("GET", url)
            return httpx.Response(200, content=raw, request=req)

    monkeypatch.setattr("src.server.music_router.httpx.Client", FakeClient)

    headers = {"Origin": "http://127.0.0.1"}
    payload = _make_edition(
        release_id="catalog:youtube_music:MPREb_fetch02",
        cover_source_url=real_url,
    )

    with _build_client(tmp_path) as client:
        res = client.put("/api/music/metadata/library-albums", json=payload, headers=headers)
        assert res.status_code == 200, res.text
        saved = res.json()
        assert saved["cover_art"] is not None
        assert saved["cover_art"]["source_url"] == real_url
        cover_id = saved["cover_art"]["cover_id"]
        cover_file = tmp_path / "covers" / cover_id
        assert cover_file.is_file()
        assert calls == [real_url]

        # Delete cover on disk and verify self-heal restores it atomically from stored source_url
        cover_file.unlink()
        assert not cover_file.exists()
        path = f"/api/music/metadata/covers/{cover_id}"
        assert client.get(path, params={"local_only": "1"}).status_code == 404
        assert not cover_file.exists()
        assert calls == [real_url]
        healed = client.get(path)
        assert healed.status_code == 200
        assert cover_file.is_file()
        assert not list((tmp_path / "covers").glob("*.tmp"))
        assert len(calls) == 2


@pytest.mark.parametrize(("suffix", "fmt", "mime"), [("jpg", "JPEG", "image/jpeg"), ("png", "PNG", "image/png")])
def test_local_only_cover_returns_original_bytes_and_rejects_corruption(tmp_path, suffix, fmt, mime):
    raw = _square_cover_bytes(fmt=fmt)
    cover_id = f"{hashlib.sha256(raw).hexdigest()}.{suffix}"
    cover_file = tmp_path / "covers" / cover_id
    _atomic_write_cover_bytes(cover_file, raw)
    path = f"/api/music/metadata/covers/{cover_id}"
    with _build_client(tmp_path) as client:
        res = client.get(path, params={"local_only": "1"})
        assert res.status_code == 200
        assert res.content == raw
        assert res.headers["content-type"] == mime
        assert res.headers["cache-control"] == "no-store"
        assert client.get(path, params={"local_only": "1"}, headers={"Host": "external.test"}).status_code == 404

        cover_file.write_bytes(raw[:64])
        assert client.get(path, params={"local_only": "1"}).status_code == 404
        assert cover_file.read_bytes() == raw[:64]


def test_local_only_cover_distinguishes_storage_failure_from_missing(tmp_path, monkeypatch):
    raw = _square_cover_bytes()
    cover_id = f"{hashlib.sha256(raw).hexdigest()}.jpg"
    cover_file = tmp_path / "covers" / cover_id
    _atomic_write_cover_bytes(cover_file, raw)
    open_path = Path.open

    def temporarily_unavailable(path, *args, **kwargs):
        if path == cover_file:
            raise PermissionError("simulated temporary storage error")
        return open_path(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", temporarily_unavailable)
    with _build_client(tmp_path) as client:
        res = client.get(f"/api/music/metadata/covers/{cover_id}", params={"local_only": "1"})
        assert res.status_code == 503
        assert res.headers["cache-control"] == "no-store"


def test_put_library_album_gracefully_degrades_on_blocked_or_invalid_cover(tmp_path):
    headers = {"Origin": "http://127.0.0.1"}
    bad_rect = Image.new("RGB", (1280, 720), (100, 120, 140))
    buf = BytesIO()
    bad_rect.save(buf, format="JPEG")
    bad_data_url = f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"

    payload = _make_edition(
        release_id="catalog:youtube_music:MPREb_degrade03",
        cover_source_url="https://127.0.0.1/evil.jpg",
        cover_data_url=bad_data_url,
    )
    with _build_client(tmp_path) as client:
        res = client.put("/api/music/metadata/library-albums", json=payload, headers=headers)
        assert res.status_code == 200, res.text
        saved = res.json()
        assert saved["release_id"] == "catalog:youtube_music:MPREb_degrade03"
        assert saved["cover_art"] is None


def test_put_library_album_backfills_missing_cover_without_overwriting_album_fields(tmp_path):
    headers = {"Origin": "http://127.0.0.1"}
    release_id = "catalog:youtube_music:MPREb_backfill04"
    first = _make_edition(release_id=release_id, album_title="Original Title")
    raw = _square_cover_bytes((150, 70, 180))
    data_url = f"data:image/jpeg;base64,{base64.b64encode(raw).decode('ascii')}"
    real_url = "https://lh3.googleusercontent.com/backfill-cover=w600-h600"
    retry = _make_edition(
        release_id=release_id,
        album_title="Should Not Overwrite",
        cover_source_url=real_url,
        cover_data_url=data_url,
    )

    with _build_client(tmp_path) as client:
        r1 = client.put("/api/music/metadata/library-albums", json=first, headers=headers)
        assert r1.status_code == 200
        assert r1.json()["cover_art"] is None

        r2 = client.put("/api/music/metadata/library-albums", json=retry, headers=headers)
        assert r2.status_code == 200
        body = r2.json()
        assert body["album_title"] == "Original Title"
        assert body["cover_art"] is not None
        assert body["cover_art"]["source_url"] == real_url


def test_put_library_album_still_rejects_forged_cover_art_object(tmp_path):
    headers = {"Origin": "http://127.0.0.1"}
    forged = _make_edition(
        release_id="catalog:youtube_music:MPREb_forged05",
        cover_art={
            "cover_id": ("b" * 64) + ".jpg",
            "source": "manual_url",
            "mime_type": "image/jpeg",
            "width": 600,
            "height": 600,
            "byte_size": 12345,
            "sha256": "b" * 64,
            "source_url": "https://coverartarchive.org/release/123/front-1200",
        },
    )
    with _build_client(tmp_path) as client:
        res = client.put("/api/music/metadata/library-albums", json=forged, headers=headers)
        assert res.status_code == 422


def test_put_library_album_handles_base64_whitespace_and_rejects_oversized_stream(tmp_path, monkeypatch):
    raw = _square_cover_bytes((180, 120, 60))
    b64 = base64.b64encode(raw).decode("ascii")
    chunked_b64 = "\n".join(b64[i:i+64] for i in range(0, len(b64), 64))
    headers = {"Origin": "http://127.0.0.1"}

    with _build_client(tmp_path) as client:
        # 1. Base64 with RFC 2045 newlines must decode cleanly
        payload = _make_edition(
            release_id="catalog:youtube_music:MPREb_b64ws",
            cover_source_url="https://lh3.googleusercontent.com/ws-cover=w600-h600",
            cover_data_url=f"data:image/jpeg;base64,{chunked_b64}",
        )
        res = client.put("/api/music/metadata/library-albums", json=payload, headers=headers)
        assert res.status_code == 200, res.text
        assert res.json()["cover_art"] is not None

        # 2. Oversized stream (> MAX_INPUT_BYTES) must abort gracefully without OOM
        class OversizedClient:
            def __init__(self, *args, **kwargs): pass
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def stream(self, method: str, url: str):
                class _Resp:
                    next_request = None
                    status_code = 200
                    headers = {"content-length": str(99 * 1024 * 1024)}
                    url = "https://lh3.googleusercontent.com/huge=w600-h600"
                    def iter_bytes(self):
                        raise AssertionError("Should abort via content-length before reading body")
                class _Ctx:
                    def __enter__(self_inner): return _Resp()
                    def __exit__(self_inner, *a): return False
                return _Ctx()

        monkeypatch.setattr("src.server.music_router.httpx.Client", OversizedClient)
        payload2 = _make_edition(
            release_id="catalog:youtube_music:MPREb_huge",
            cover_source_url="https://lh3.googleusercontent.com/huge=w600-h600",
        )
        res2 = client.put("/api/music/metadata/library-albums", json=payload2, headers=headers)
        assert res2.status_code == 200, res2.text
        assert res2.json()["cover_art"] is None


def test_put_library_album_repairs_orphan_cover_id_without_recoverable_url_preserving_tracks(tmp_path):
    """Existing cover_id with missing file on disk and source_url=None must be repaired from browser cover_data_url without touching tracks or title."""
    from src.server.music_library import MusicLibrary
    from src.server.music_metadata_models import MusicCoverArt, MusicReleaseEdition

    headers = {"Origin": "http://127.0.0.1"}
    release_id = "catalog:youtube_music:MPREb_orphan404"
    orphan_cover_id = "b249adabf7dd929a91ac4c5ea9e3f7b02cb6676f8702ae674059878a521dd524.jpg"

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    initial = MusicReleaseEdition.model_validate(_make_edition(release_id=release_id))
    initial = initial.model_copy(
        update={
            "album_title": "Original Saved Title",
            "cover_art": MusicCoverArt(
                cover_id=orphan_cover_id,
                source="manual_upload",
                source_url=None,
                mime_type="image/jpeg",
                width=600,
                height=600,
                sha256=orphan_cover_id.split(".")[0],
                byte_size=12345,
            ),
        }
    )
    lib.upsert_release_edition(initial)
    assert not (tmp_path / "covers" / orphan_cover_id).exists()

    # Browser sends a valid replacement cover_data_url (and tries to pass a different title/track title)
    fresh_bytes = _square_cover_bytes((20, 175, 115))
    fresh_data_url = f"data:image/jpeg;base64,{base64.b64encode(fresh_bytes).decode('ascii')}"
    incoming = _make_edition(release_id=release_id, cover_data_url=fresh_data_url)
    incoming["album_title"] = "Should Not Overwrite Title"
    incoming["tracks"][0]["recording"]["title"] = "Should Not Overwrite Track"

    with _build_client(tmp_path) as client:
        # Confirm orphan cover indeed 404s before repair
        assert client.get(f"/api/music/metadata/covers/{orphan_cover_id}", headers=headers).status_code == 404

        res = client.put("/api/music/metadata/library-albums", json=incoming, headers=headers)
        assert res.status_code == 200, res.text
        saved = res.json()

        # Cover reference is repaired and file exists on disk (200 OK)
        assert saved["cover_art"] is not None
        new_cover_id = saved["cover_art"]["cover_id"]
        assert new_cover_id != orphan_cover_id
        assert (tmp_path / "covers" / new_cover_id).is_file()
        assert client.get(f"/api/music/metadata/covers/{new_cover_id}", headers=headers).status_code == 200

        # Title and tracks remain completely untouched
        assert saved["album_title"] == "Original Saved Title"
        assert len(saved["tracks"]) == 1
        assert saved["tracks"][0]["recording"]["title"] == initial.tracks[0].recording.title


def test_put_library_album_does_not_overwrite_valid_manual_cover_on_disk(tmp_path):
    """A valid manual cover whose file exists on disk must never be overwritten by a catalog PUT."""
    from src.server.music_library import MusicLibrary
    from src.server.music_metadata_models import MusicCoverArt, MusicReleaseEdition

    headers = {"Origin": "http://127.0.0.1"}
    release_id = "catalog:youtube_music:MPREb_manual_ok"
    manual_bytes = _square_cover_bytes((220, 40, 90))
    manual_sha = hashlib.sha256(manual_bytes).hexdigest()
    manual_cover_id = f"{manual_sha}.jpg"
    (tmp_path / "covers").mkdir(parents=True, exist_ok=True)
    (tmp_path / "covers" / manual_cover_id).write_bytes(manual_bytes)

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    initial = MusicReleaseEdition.model_validate(_make_edition(release_id=release_id))
    lib.upsert_release_edition(initial)
    lib.set_release_cover(
        release_id,
        MusicCoverArt(
            cover_id=manual_cover_id,
            source="manual_upload",
            source_url=None,
            mime_type="image/jpeg",
            width=600,
            height=600,
            sha256=manual_sha,
            byte_size=len(manual_bytes),
        ),
    )

    other_bytes = _square_cover_bytes((30, 80, 210))
    other_data_url = f"data:image/jpeg;base64,{base64.b64encode(other_bytes).decode('ascii')}"
    incoming = _make_edition(release_id=release_id, cover_data_url=other_data_url)

    with _build_client(tmp_path) as client:
        res = client.put("/api/music/metadata/library-albums", json=incoming, headers=headers)
        assert res.status_code == 200, res.text
        saved = res.json()
        assert saved["cover_art"]["cover_id"] == manual_cover_id
        assert "cover_art" in saved["manual_override_fields"]
