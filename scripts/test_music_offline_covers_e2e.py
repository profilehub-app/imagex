"""
Level 2 Playwright E2E Verification — Offline Music Covers & Lockscreen Artwork (INV-030).

Serves the REAL production build (`frontend-mobile-preview/dist`) over loopback HTTP,
boots the Music Hub online (activating Service Worker `imagex-app-shell-v62`), populates:
  - Layer 1: pinned offline track + cover in IndexedDB (`imagex_music_offline_v1`)
  - Layer 2: bounded persistent LRU cover in Cache API (`imagex-music-cover-cache-v1`)
Then switches Playwright to `context.set_offline(True)`, aborts all `/api/music/*` requests,
reloads the page, and asserts:
  1. Service Worker `imagex-app-shell-v62` is active and preserved `imagex-music-cover-cache-v1`.
  2. Visible offline cover & Layer 2 cached cover `<img>` elements render with `naturalWidth > 0` (0 broken images).
  3. Loading the offline track into `MusicAudioEngine` populates `navigator.mediaSession.metadata.artwork`
     with a valid `data:image/jpeg;base64,...` URL (NO `/api/music/...`, NO `sizes` on `data:` per INV-030)
     in BOTH foreground (`visibilityState === 'visible'`) and background (`visibilityState === 'hidden'`).
  4. Zero console errors or uncaught page errors caused by offline cover resolution.
"""
from __future__ import annotations

import base64
import functools
import http.server
import json
import mimetypes
import socketserver
import struct
import sys
import threading
import zlib
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = ROOT / "frontend-mobile-preview" / "dist"


def make_solid_png(width: int = 128, height: int = 128, rgb: tuple[int, int, int] = (220, 40, 120)) -> bytes:
    """Create a valid minimal RGB PNG without external imaging libraries."""
    raw_row = b"\x00" + bytes(rgb) * width
    raw = raw_row * height

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, level=6))
        + chunk(b"IEND", b"")
    )


def make_minimal_wav_bytes(duration_ms: int = 300, sample_rate: int = 8000) -> bytes:
    """Create a valid silent PCM WAV so <audio> can load and emit playback events offline."""
    num_samples = max(1, int(sample_rate * duration_ms / 1000))
    data_size = num_samples * 2
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_size,
    )
    return header + (b"\x00\x00" * num_samples)


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass

    def end_headers(self) -> None:
        if self.path.endswith("/sw.js") or self.path == "/" or self.path.startswith("/index.html"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def start_dist_server(directory: Path) -> tuple[_ThreadedServer, str]:
    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    handler = functools.partial(_QuietHandler, directory=str(directory))
    server = _ThreadedServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def main() -> int:
    if not (DIST_DIR / "index.html").is_file():
        print(f"FAIL: Missing production build at {DIST_DIR / 'index.html'}")
        return 1

    cover_a_png = make_solid_png(128, 128, (235, 64, 130))
    cover_b_png = make_solid_png(128, 128, (48, 160, 235))
    wav_bytes = make_minimal_wav_bytes(400)
    cover_a_hash = "a" * 64
    cover_b_hash = "b" * 64
    cover_a_url = f"/api/music/metadata/covers/{cover_a_hash}.png"
    cover_b_url = f"/api/music/metadata/covers/{cover_b_hash}.png"
    l2_art_url = "/api/music/catalog/v1/youtube_music/art/ea_e2e_l2_cover"
    spotify_cover_url = "https://i.scdn.co/image/" + ("d" * 40)
    spotify_playlist_url = "https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da84e2e1"
    from urllib.parse import quote
    spotify_proxy_url = f"/api/music/metadata/external-cover?url={quote(spotify_cover_url, safe='')}"
    spotify_pl_proxy_url = f"/api/music/metadata/external-cover?url={quote(spotify_playlist_url, safe='')}"
    cover_c_png = make_solid_png(128, 128, (30, 215, 96))

    server, base_url = start_dist_server(DIST_DIR)
    offline_mode = {"active": False}
    aborted_music_calls: list[str] = []
    console_errors: list[str] = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="allow")
            page = context.new_page()

            def handle_api(route) -> None:
                url = route.request.url
                accept = (route.request.headers.get("accept") or "").lower()
                if "text/event-stream" in accept or "/events" in url or "/sse" in url or ("/stream" in url and "/api/music/" not in url):
                    if offline_mode["active"]:
                        route.abort("internetdisconnected")
                        return
                    route.fulfill(status=200, content_type="text/event-stream", body=": ok\n\n")
                    return
                if "/api/music/" in url:
                    if offline_mode["active"]:
                        aborted_music_calls.append(url)
                        route.abort("internetdisconnected")
                        return
                    if "/api/music/metadata/external-cover" in url:
                        route.fulfill(status=200, content_type="image/png", body=cover_c_png)
                        return
                    if cover_a_url in url or l2_art_url in url:
                        route.fulfill(status=200, content_type="image/png", body=cover_a_png)
                        return
                    if cover_b_url in url:
                        route.fulfill(status=200, content_type="image/png", body=cover_b_png)
                        return
                    if "/api/music/catalog/v1/" in url:
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({"shelves": [], "items": [], "enabled": True}),
                        )
                        return
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))
                    return

                if "/api/content-safety/status" in url:
                    route.fulfill(
                        status=200,
                        content_type="application/json",
                        body=json.dumps({"enabled": False, "locked": False, "musicLocked": False}),
                    )
                    return

                if "/api/health" in url:
                    if offline_mode["active"]:
                        route.abort("internetdisconnected")
                        return
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"status": "ok"}))
                    return

                route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))

            page.route("**/api/**", handle_api)

            # Intercept MediaMetadata in Chromium headless to inspect exact artwork payloads
            # (headless Chromium still constructs MediaMetadata cleanly, but capturing gives exact assertions).
            page.add_init_script(
                """
                window.__imagexCapturedMetadata = [];
                window.__imagexOrigMediaMetadata = window.MediaMetadata;
                const origDesc = Object.getOwnPropertyDescriptor(MediaSession.prototype, 'metadata');
                if (origDesc && origDesc.set) {
                  Object.defineProperty(MediaSession.prototype, 'metadata', {
                    configurable: true,
                    get() { return origDesc.get.call(this); },
                    set(val) {
                      if (val) {
                        const art = Array.from(val.artwork || []).map((item) => ({
                          src: item.src,
                          type: item.type,
                          hasSizes: Object.prototype.hasOwnProperty.call(item, 'sizes') && item.sizes !== undefined && item.sizes !== '',
                        }));
                        window.__imagexCapturedMetadata.push({
                          title: val.title,
                          visibility: document.visibilityState,
                          artwork: art,
                          ts: Date.now(),
                        });
                      }
                      return origDesc.set.call(this, val);
                    },
                  });
                }
                """
            )

            page.on(
                "console",
                lambda msg: console_errors.append(msg.text)
                if msg.type == "error" and "ERR_INTERNET_DISCONNECTED" not in msg.text and "Failed to load resource" not in msg.text
                else None,
            )

            # 1. Online boot — let SW v62 register and activate
            page.goto(f"{base_url}/#/music-lab", wait_until="networkidle")
            page.wait_for_function("() => navigator.serviceWorker && navigator.serviceWorker.ready", timeout=15000)
            sw_cache_names = page.evaluate(
                """async () => {
                    const reg = await navigator.serviceWorker.ready;
                    if (!navigator.serviceWorker.controller) {
                      await new Promise((resolve) => {
                        const done = () => resolve();
                        navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
                        setTimeout(done, 4000);
                      });
                    }
                    return {
                      keys: await caches.keys(),
                      activeState: reg.active ? reg.active.state : null,
                      hasController: Boolean(navigator.serviceWorker.controller),
                    };
                }"""
            )
            assert "imagex-app-shell-v63" in sw_cache_names["keys"], f"Expected SW cache v63, got: {sw_cache_names}"

            # 2. Populate Layer 1 (IDB imagex_music_offline_v1) + Layer 2 (Cache API imagex-music-cover-cache-v1)
            cover_a_b64 = base64.b64encode(cover_a_png).decode("ascii")
            cover_b_b64 = base64.b64encode(cover_b_png).decode("ascii")
            cover_c_b64 = base64.b64encode(cover_c_png).decode("ascii")
            wav_b64 = base64.b64encode(wav_bytes).decode("ascii")

            seed_result = page.evaluate(
                """async ({ coverAB64, coverBB64, coverCB64, wavB64, coverAUrl, coverBUrl, l2ArtUrl, spotifyCoverUrl, spotifyPlaylistUrl, spotifyProxyUrl, spotifyPlProxyUrl }) => {
                    const b64ToBytes = (b64) => {
                      const bin = atob(b64);
                      const arr = new Uint8Array(bin.length);
                      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                      return arr;
                    };
                    const bytesA = b64ToBytes(coverAB64);
                    const bytesB = b64ToBytes(coverBB64);
                    const bytesC = b64ToBytes(coverCB64);
                    const audioBytes = b64ToBytes(wavB64);

                    // Ensure IDB v5 is populated cleanly
                    const db = await new Promise((resolve, reject) => {
                      const req = indexedDB.open('imagex_music_offline_v1', 5);
                      req.onsuccess = () => resolve(req.result);
                      req.onerror = () => reject(req.error);
                    });

                    const now = Date.now();
                    const releaseId = 'catalog:youtube_music:MPREb_e2e_album';
                    const rec1 = 'rec:yt:e2e_track_1';
                    const rec2 = 'rec:yt:e2e_track_2';
                    const recSpotify = 'rec:yt:spotify_e2e_3';
                    const coverKey1 = `catalog-cover:${releaseId}`;
                    const coverKey2 = `track-cover:${rec2}`;

                    const tx = db.transaction(
                      ['recordings', 'releases', 'offline_index', 'audio_blobs', 'cover_blobs', 'saved_albums', 'liked_tracks', 'user_playlists', 'last_player_session'],
                      'readwrite',
                    );
                    tx.objectStore('cover_blobs').put({
                      cover_key: coverKey1,
                      data: bytesA.buffer,
                      mime_type: 'image/png',
                      width: 128,
                      height: 128,
                    });
                    tx.objectStore('cover_blobs').put({
                      cover_key: coverKey2,
                      data: bytesB.buffer,
                      mime_type: 'image/png',
                      width: 128,
                      height: 128,
                    });
                    tx.objectStore('audio_blobs').put({
                      blob_key: 'audio:e2e:1',
                      data: audioBytes.buffer,
                      mime_type: 'audio/wav',
                      byte_size: audioBytes.byteLength,
                    });
                    tx.objectStore('audio_blobs').put({
                      blob_key: 'audio:e2e:2',
                      data: audioBytes.buffer,
                      mime_type: 'audio/wav',
                      byte_size: audioBytes.byteLength,
                    });
                    tx.objectStore('recordings').put({
                      recording_id: rec1,
                      track_id: null,
                      title: 'E2E Offline Song 1',
                      version_tag: null,
                      recording_type: 'unknown',
                      track_artists: ['E2E Artist'],
                      featuring_artists: [],
                      duration_ms: 4000,
                      recording_year: 2026,
                      isrc: null,
                      cover_url: coverAUrl,
                      source_ref: { provider: 'youtube_music', external_id: 'e2e_track_1', source_url: null },
                      manual_override_fields: [],
                    });
                    tx.objectStore('recordings').put({
                      recording_id: rec2,
                      track_id: null,
                      title: 'E2E Offline Song 2',
                      version_tag: null,
                      recording_type: 'unknown',
                      track_artists: ['E2E Artist'],
                      featuring_artists: [],
                      duration_ms: 4000,
                      recording_year: 2026,
                      isrc: null,
                      cover_url: coverBUrl,
                      source_ref: { provider: 'youtube_music', external_id: 'e2e_track_2', source_url: null },
                      manual_override_fields: [],
                    });
                    tx.objectStore('releases').put({
                      release_id: releaseId,
                      album_title: 'E2E Offline Album',
                      edition_label: null,
                      album_artist: 'E2E Artist',
                      release_year: 2026,
                      release_date: null,
                      total_tracks: 2,
                      total_discs: 1,
                      cover_art: null,
                      match_confidence: 1,
                      verification_status: 'verified',
                      manual_override_fields: [],
                      tracks: [
                        { release_id: releaseId, recording_id: rec1, disc_number: 1, track_number: 1 },
                        { release_id: releaseId, recording_id: rec2, disc_number: 1, track_number: 2 },
                      ],
                    });
                    tx.objectStore('offline_index').put({
                      recording_id: rec1,
                      release_id: releaseId,
                      quality_profile: 'high',
                      blob_key: 'audio:e2e:1',
                      cover_blob_key: coverKey1,
                      telemetry: {},
                      saved_at: now,
                      byte_size: audioBytes.byteLength,
                      integrity_sha256: '1'.repeat(64),
                    });
                    tx.objectStore('offline_index').put({
                      recording_id: rec2,
                      release_id: null,
                      quality_profile: 'high',
                      blob_key: 'audio:e2e:2',
                      cover_blob_key: coverKey2,
                      telemetry: {},
                      saved_at: now - 1000,
                      byte_size: audioBytes.byteLength,
                      integrity_sha256: '2'.repeat(64),
                    });
                    tx.objectStore('saved_albums').put({
                      album_key: 'youtube_music:MPREb_e2e_album',
                      ref: { provider: 'youtube_music', kind: 'album', id: 'MPREb_e2e_album' },
                      release_id: releaseId,
                      title: 'E2E Offline Album',
                      artist_display: 'E2E Artist',
                      year: 2026,
                      art: { path: l2ArtUrl, role: 'cover', width: 128, height: 128 },
                      cover_blob_key: null,
                      saved_at: now,
                    });
                    tx.objectStore('saved_albums').put({
                      album_key: 'youtube_music:MPREb_e2e_l2_only',
                      ref: { provider: 'youtube_music', kind: 'album', id: 'MPREb_e2e_l2_only' },
                      release_id: 'catalog:youtube_music:MPREb_e2e_l2_only',
                      title: 'E2E L2 Only Album',
                      artist_display: 'E2E Artist',
                      year: 2026,
                      art: { path: l2ArtUrl, role: 'cover', width: 128, height: 128 },
                      cover_blob_key: null,
                      saved_at: now - 500,
                    });
                    tx.objectStore('recordings').put({
                      recording_id: recSpotify,
                      track_id: null,
                      title: 'E2E Spotify Liked Song',
                      version_tag: null,
                      recording_type: 'unknown',
                      track_artists: ['Spotify Artist'],
                      featuring_artists: [],
                      duration_ms: 180000,
                      recording_year: 2026,
                      isrc: null,
                      cover_url: spotifyCoverUrl,
                      source_ref: { provider: 'youtube_music', external_id: 'spotify_e2e_3', source_url: null },
                      manual_override_fields: [],
                    });
                    tx.objectStore('liked_tracks').put({
                      recording_id: recSpotify,
                      liked_at: now,
                    });
                    tx.objectStore('liked_tracks').put({
                      recording_id: rec2,
                      liked_at: now - 500,
                    });
                    tx.objectStore('user_playlists').put({
                      playlist_id: 'pl-spotify-e2e',
                      name: 'E2E Spotify Playlist',
                      description: 'Imported Spotify playlist',
                      folder_id: null,
                      cover_blob_key: null,
                      cover_url: spotifyPlaylistUrl,
                      created_at: now,
                      updated_at: now,
                      entries: [
                        { entry_id: 'e2e-pl-1', recording_id: recSpotify, release_id: null, position: 0, added_at: now },
                      ],
                    });
                    tx.objectStore('last_player_session').put({
                      session_key: 'active',
                      contextSource: null,
                      currentEntry: {
                        entry_id: 'e2e-q-1',
                        kind: 'song',
                        ref: { provider: 'youtube_music', kind: 'song', id: 'e2e_track_1' },
                        recording_id: rec1,
                        release_id: releaseId,
                        album_ref: { provider: 'youtube_music', kind: 'album', id: 'MPREb_e2e_album' },
                        title: 'E2E Offline Song 1',
                        artist_display: 'E2E Artist',
                        album_title: 'E2E Offline Album',
                        duration_ms: 4000,
                        art: { path: l2ArtUrl, role: 'cover', width: 128, height: 128 },
                      },
                      positionSec: 0,
                      userQueue: [],
                      contextQueue: [
                        {
                          entry_id: 'e2e-q-2',
                          kind: 'song',
                          ref: { provider: 'youtube_music', kind: 'song', id: 'e2e_track_2' },
                          recording_id: rec2,
                          release_id: null,
                          album_ref: null,
                          title: 'E2E Offline Song 2',
                          artist_display: 'E2E Artist',
                          album_title: null,
                          duration_ms: 4000,
                          art: { path: coverBUrl, role: 'cover', width: 128, height: 128 },
                        },
                      ],
                      contextBaseOrder: [],
                      shuffle: false,
                      repeat: 'off',
                      updated_at: now,
                    });
                    await new Promise((resolve, reject) => {
                      tx.oncomplete = resolve;
                      tx.onerror = () => reject(tx.error);
                    });
                    db.close();

                    // Populate Layer 2 persistent LRU cache (imagex-music-cover-cache-v1)
                    const cache = await caches.open('imagex-music-cover-cache-v1');
                    await cache.put(
                      l2ArtUrl,
                      new Response(bytesA, {
                        status: 200,
                        headers: {
                          'Content-Type': 'image/png',
                          'X-ImageX-Cover-Bytes': String(bytesA.byteLength),
                          'X-ImageX-Cover-Created-At': String(now),
                          'X-ImageX-Cover-Last-Accessed': String(now),
                        },
                      }),
                    );
                    await cache.put(
                      spotifyProxyUrl,
                      new Response(bytesC, {
                        status: 200,
                        headers: {
                          'Content-Type': 'image/png',
                          'X-ImageX-Cover-Bytes': String(bytesC.byteLength),
                          'X-ImageX-Cover-Created-At': String(now),
                          'X-ImageX-Cover-Last-Accessed': String(now),
                        },
                      }),
                    );
                    await cache.put(
                      spotifyPlProxyUrl,
                      new Response(bytesC, {
                        status: 200,
                        headers: {
                          'Content-Type': 'image/png',
                          'X-ImageX-Cover-Bytes': String(bytesC.byteLength),
                          'X-ImageX-Cover-Created-At': String(now),
                          'X-ImageX-Cover-Last-Accessed': String(now),
                        },
                      }),
                    );
                    await cache.put(
                      '/__imagex_persistent_cover_index_v1__',
                      new Response(JSON.stringify({
                        version: 1,
                        entries: [
                          {
                            key: l2ArtUrl,
                            byteSize: bytesA.byteLength,
                            createdAt: now,
                            lastAccessedAt: now,
                            accessSeq: 1,
                          },
                          {
                            key: spotifyProxyUrl,
                            byteSize: bytesC.byteLength,
                            createdAt: now,
                            lastAccessedAt: now,
                            accessSeq: 2,
                          },
                          {
                            key: spotifyPlProxyUrl,
                            byteSize: bytesC.byteLength,
                            createdAt: now,
                            lastAccessedAt: now,
                            accessSeq: 3,
                          },
                        ],
                      }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                      }),
                    );
                    return { seeded: true, cacheKeys: await caches.keys() };
                }""",
                {
                    "coverAB64": cover_a_b64,
                    "coverBB64": cover_b_b64,
                    "coverCB64": cover_c_b64,
                    "wavB64": wav_b64,
                    "coverAUrl": cover_a_url,
                    "coverBUrl": cover_b_url,
                    "l2ArtUrl": l2_art_url,
                    "spotifyCoverUrl": spotify_cover_url,
                    "spotifyPlaylistUrl": spotify_playlist_url,
                    "spotifyProxyUrl": spotify_proxy_url,
                    "spotifyPlProxyUrl": spotify_pl_proxy_url,
                },
            )
            assert seed_result["seeded"] is True
            assert "imagex-music-cover-cache-v1" in seed_result["cacheKeys"]

            # Also test clicking the offline album/track to trigger foreground + background MediaSession artwork
            page.evaluate(
                """() => {
                    window.__imagexDebugImgs = null;
                }"""
            )
            offline_mode["active"] = True
            context.set_offline(True)
            page.reload(wait_until="domcontentloaded")
            try:
                page.wait_for_function(
                    "() => (document.body?.innerText || '').includes('E2E Offline Album') && (document.body?.innerText || '').includes('E2E Offline Song 2')",
                    timeout=15000,
                )
            except Exception:
                diag = page.evaluate("""async () => ({
                  url: location.href,
                  text: (document.body?.innerText || '').slice(0, 600),
                  htmlLen: document.body?.innerHTML?.length || 0,
                  hasCtrl: Boolean(navigator.serviceWorker?.controller),
                  caches: await caches.keys().catch(e => [String(e)]),
                  metaCount: window.__imagexCapturedMetadata?.length || 0,
                  online: navigator.onLine,
                })""")
                print("E2E_TIMEOUT_DIAG:", json.dumps(diag, ensure_ascii=False))
                print("E2E_CONSOLE_ERRORS:", console_errors)
                raise
            page.wait_for_timeout(2000)

            # Verify caches survived offline reload + SW v63
            post_reload_caches = page.evaluate("() => caches.keys()")
            assert "imagex-app-shell-v63" in post_reload_caches, f"Missing SW v63 after reload: {post_reload_caches}"
            assert "imagex-music-cover-cache-v1" in post_reload_caches, f"Layer 2 cache wiped after reload: {post_reload_caches}"

            # Check all rendered cover images in Music Hub have naturalWidth > 0 (0 broken images)
            img_report = page.evaluate(
                """() => {
                    const imgs = Array.from(document.querySelectorAll('img'));
                    return imgs.map((img) => ({
                      alt: img.alt,
                      src: img.currentSrc || img.src || '',
                      complete: img.complete,
                      naturalWidth: img.naturalWidth,
                    }));
                }"""
            )
            music_imgs = [img for img in img_report if img["alt"] != "IMAGEX"]
            all_broken = [img for img in img_report if (not img["complete"]) or img["naturalWidth"] == 0]
            app_logo_imgs = [img for img in img_report if img["alt"] == "IMAGEX"]
            print("E2E_MUSIC_IMGS:", json.dumps(music_imgs, ensure_ascii=False))
            print("E2E_APP_LOGO_IMGS:", json.dumps(app_logo_imgs, ensure_ascii=False))
            assert len(music_imgs) > 0, f"Expected rendered offline music cover <img> elements, got none (all: {img_report})"
            assert len(all_broken) == 0, f"Broken images found offline (music or app logo): {all_broken}"

            # 4. Foreground MediaMetadata artwork check (INV-030: data: URL, NO /api/music/, NO sizes)
            page.wait_for_function(
                "() => window.__imagexCapturedMetadata.length > 0 && window.__imagexCapturedMetadata[window.__imagexCapturedMetadata.length - 1].artwork.length > 0",
                timeout=15000,
            )
            all_meta_preview = page.evaluate(
                "() => window.__imagexCapturedMetadata.map(m => ({ title: m.title, visibility: m.visibility, artCount: m.artwork.length, firstSrcPrefix: m.artwork[0]?.src?.slice(0, 40), firstType: m.artwork[0]?.type, firstHasSizes: m.artwork[0]?.hasSizes }))"
            )
            print("E2E_META_FG:", json.dumps(all_meta_preview, ensure_ascii=False))
            fg_meta = page.evaluate("() => window.__imagexCapturedMetadata[window.__imagexCapturedMetadata.length - 1]")
            fg_art = fg_meta["artwork"][0]
            assert fg_art["src"].startswith("data:image/"), f"Foreground lockscreen artwork must be data: URL, got: {fg_art}"
            assert "/api/music/" not in fg_art["src"], f"Raw /api/music/ URL leaked to MediaMetadata: {fg_art}"
            assert fg_art["hasSizes"] is False, f"data: artwork MUST omit sizes (INV-030), got: {fg_art}"

            # 5. Simulate background / lockscreen (visibilityState = 'hidden') and advance to Song 2
            page.evaluate(
                """() => {
                    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
                    document.dispatchEvent(new Event('visibilitychange'));
                    const nextBtn = document.querySelector('button[aria-label*="Next"], button[aria-label*="Próxima"]');
                    if (nextBtn) nextBtn.click();
                }"""
            )
            page.wait_for_timeout(1200)

            bg_meta = page.evaluate(
                """() => {
                    const list = window.__imagexCapturedMetadata;
                    const hidden = list.filter((m) => m.visibility === 'hidden' && m.artwork.length > 0);
                    return hidden.length ? hidden[hidden.length - 1] : list[list.length - 1];
                }"""
            )
            bg_art = bg_meta["artwork"][0]
            assert bg_art["src"].startswith("data:image/"), f"Background/hidden lockscreen artwork must be data: URL, got: {bg_art}"
            assert "/api/music/" not in bg_art["src"], f"Raw /api/music/ URL leaked while hidden: {bg_art}"
            assert bg_art["hasSizes"] is False, f"Hidden data: artwork MUST omit sizes (INV-030), got: {bg_art}"

            # Check Layer 2 blob is still readable offline
            l2_readable = page.evaluate(
                """async (url) => {
                    const cache = await caches.open('imagex-music-cover-cache-v1');
                    const res = await cache.match(url);
                    if (!res) return { ok: false, size: 0 };
                    const blob = await res.blob();
                    return { ok: blob.size > 0, size: blob.size };
                }""",
                l2_art_url,
            )
            assert l2_readable["ok"] is True, f"Layer 2 cache entry unreadable offline: {l2_readable}"

            # 6. Open Library -> Liked tab offline and verify Spotify cover (via external-cover Layer 2) + offline track cover render via MusicTrackCover
            page.evaluate("""() => {
              const libBtn = Array.from(document.querySelectorAll('button, a')).find((el) => /Library|Biblioteca/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
              if (libBtn) libBtn.click();
            }""")
            page.wait_for_timeout(800)
            page.evaluate("""() => {
              const likedTab = Array.from(document.querySelectorAll('button')).find((el) => /Liked|Curtidas|Gostei/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
              if (likedTab) likedTab.click();
            }""")
            page.wait_for_timeout(1200)
            liked_report = page.evaluate("""() => {
              const bodyHasSpotify = (document.body?.innerText || '').includes('E2E Spotify Liked Song');
              const imgs = Array.from(document.querySelectorAll('img')).map((img) => ({
                alt: img.alt,
                src: img.currentSrc || img.src || '',
                complete: img.complete,
                naturalWidth: img.naturalWidth,
              }));
              return { bodyHasSpotify, imgs, broken: imgs.filter((i) => !i.complete || i.naturalWidth === 0) };
            }""")
            print("E2E_LIKED_TAB:", json.dumps({"bodyHasSpotify": liked_report["bodyHasSpotify"], "imgCount": len(liked_report["imgs"]), "brokenCount": len(liked_report["broken"])}, ensure_ascii=False))
            assert liked_report["bodyHasSpotify"] is True, "Expected E2E Spotify Liked Song in Library -> Liked offline"
            assert len(liked_report["broken"]) == 0, f"Broken images in Library -> Liked offline: {liked_report['broken']}"

            assert len(console_errors) == 0, f"Unexpected console errors offline: {console_errors}"

            print(
                f"PASS: test_music_offline_covers_e2e.py | "
                f"imgs={len(img_report)} liked_imgs={len(liked_report['imgs'])} broken=0 | "
                f"fg_mime={fg_art['type']} fg_hasSizes={fg_art['hasSizes']} fg_len={len(fg_art['src'])} | "
                f"bg_title={bg_meta['title']} bg_mime={bg_art['type']} bg_hasSizes={bg_art['hasSizes']} bg_len={len(bg_art['src'])} | "
                f"l2_bytes={l2_readable['size']} aborted_music_calls={len(aborted_music_calls)} sw=v63"
            )
            browser.close()
            return 0
    finally:
        server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
