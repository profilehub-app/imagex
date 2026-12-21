"""Real Chromium (Playwright) + real uvicorn HTTP/1.1 6-connection concurrency regression suite.

No mocked network stack, no fake HTTP client: every test spins up a real uvicorn HTTP/1.1
server on 127.0.0.1 and runs the real esbuild-bundled production TypeScript modules inside
headless Chromium with strict timeouts so no regression (or deadlock) can ever slip through.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
import hashlib
from io import BytesIO
import math
from pathlib import Path
import socket
import struct
import subprocess
import threading
import time
import wave

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
import uvicorn


ROOT = Path(__file__).resolve().parents[1]
FRONT = ROOT / "frontend-mobile-preview"

PNG_PIXEL = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
    b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _make_playable_wav_bytes(duration_sec: float = 2.5, sample_rate: int = 8000) -> bytes:
    buf = BytesIO()
    n_frames = int(duration_sec * sample_rate)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_frames):
            val = int(12000 * math.sin(2.0 * math.pi * 440.0 * (i / sample_rate)))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


def _bundle_browser_iife(contents: str, global_name: str) -> str:
    js_builder = f"""
const esbuild = require('./node_modules/esbuild');
const out = esbuild.buildSync({{
  stdin: {{
    resolveDir: process.cwd(),
    loader: 'ts',
    contents: {contents!r},
  }},
  bundle: true,
  write: false,
  format: 'iife',
  globalName: {global_name!r},
  platform: 'browser',
  target: 'es2020',
  loader: {{ '.css': 'empty' }},
  define: {{ 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{{}}' }},
  logLevel: 'silent',
}});
process.stdout.write(out.outputFiles[0].text);
"""
    proc = subprocess.run(
        ["node", "-e", js_builder],
        cwd=str(FRONT),
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout


@contextmanager
def _run_uvicorn(app: FastAPI, stop_event: threading.Event):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]

    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        loop="asyncio",
        log_level="warning",
        timeout_graceful_shutdown=1,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    thread.start()

    deadline = time.monotonic() + 10.0
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started, "uvicorn HTTP/1.1 test server did not start"

    try:
        yield port
    finally:
        stop_event.set()
        server.should_exit = True
        thread.join(timeout=5.0)
        sock.close()


def _attach_sse_routes(app: FastAPI, stop_sse: threading.Event, state: dict, state_lock: threading.Lock) -> None:
    @app.get("/api/content-safety/events")
    async def sse_safety(request: Request):
        async def gen():
            with state_lock:
                state["sse_safety_open"] = state.get("sse_safety_open", 0) + 1
            try:
                yield 'data: {"type":"ready"}\n\n'
                while not stop_sse.is_set() and not await request.is_disconnected():
                    await asyncio.sleep(0.15)
                    yield ": ping\n\n"
            finally:
                with state_lock:
                    state["sse_safety_open"] = max(0, state.get("sse_safety_open", 1) - 1)

        return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.get("/api/music/devices/events")
    async def sse_devices(request: Request):
        async def gen():
            with state_lock:
                state["sse_devices_open"] = state.get("sse_devices_open", 0) + 1
            try:
                yield "event: connected\ndata: {}\n\n"
                while not stop_sse.is_set() and not await request.is_disconnected():
                    await asyncio.sleep(0.15)
                    yield ": keepalive\n\n"
            finally:
                with state_lock:
                    state["sse_devices_open"] = max(0, state.get("sse_devices_open", 1) - 1)

        return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


def test_negative_control_chromium_enforces_http1_6_socket_limit():
    """Negative control: proves this harness genuinely hits Chromium's 6-socket HTTP/1.1 cap."""
    from playwright.sync_api import sync_playwright

    state: dict = {}
    state_lock = threading.Lock()
    stop_sse = threading.Event()
    app = FastAPI()
    _attach_sse_routes(app, stop_sse, state, state_lock)

    @app.get("/", response_class=HTMLResponse)
    async def index():
        return HTMLResponse(
            """<!doctype html>
<html>
  <head><meta charset="utf-8"><title>HTTP/1.1 Negative Control</title></head>
  <body>
    <script>
      window.__runControl = async function() {
        const es = new EventSource('/api/content-safety/events');
        const safetyReady = new Promise((r) => { es.onopen = () => r(true); });
        const devCtrl = new AbortController();
        let devReady = false;
        const devFetch = fetch('/api/music/devices/events', { signal: devCtrl.signal }).then(async (res) => {
          devReady = res.ok;
          const reader = res.body.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        }).catch(() => {});

        await safetyReady;
        for (let i = 0; i < 40 && !devReady; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }

        const slowPromises = [0, 1, 2, 3].map((i) => fetch(`/api/slow/${i}`).then((r) => r.text()));
        await new Promise((r) => setTimeout(r, 150));

        const t0 = performance.now();
        const probeResp = await fetch('/api/probe');
        await probeResp.text();
        const probeMs = Math.round(performance.now() - t0);

        await Promise.all(slowPromises);
        es.close();
        devCtrl.abort();
        void devFetch;
        return { devReady, probeMs };
      };
    </script>
  </body>
</html>"""
        )

    @app.get("/api/slow/{idx}")
    async def slow(idx: int):
        await asyncio.sleep(1.0)
        return Response(f"slow-{idx}", media_type="text/plain")

    @app.get("/api/probe")
    async def probe():
        await asyncio.sleep(0.01)
        return Response("ok", media_type="text/plain")

    with _run_uvicorn(app, stop_sse) as port:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                page.goto(f"http://127.0.0.1:{port}/", wait_until="load")
                res = page.evaluate("() => window.__runControl()")
            finally:
                browser.close()

    print(f"[NEGATIVE CONTROL HTTP/1.1] sse_ready={res['devReady']} queued_probe_ms={res['probeMs']}")
    assert res["devReady"] is True
    assert res["probeMs"] >= 650, (
        f"Expected 5th request to queue behind 2 SSE + 4 slow sockets (>=650ms), got {res['probeMs']}ms"
    )


def test_real_chromium_photoOfflineDb_and_audio_under_http1_with_two_sse_no_deadlock():
    """Bundles real photoOfflineDb.ts (IndexedDB + Image.decode + networkPriorityGate)."""
    from playwright.sync_api import sync_playwright

    bundle_js = _bundle_browser_iife(
        """
        export {
          saveOfflinePhotoAlbum,
          setOfflinePhotoAudioPriority,
          loadOfflinePhotoAlbumAsAlbum,
        } from './src/services/photoOfflineDb';
        """,
        "ImageXOffline",
    )
    wav_bytes = _make_playable_wav_bytes(duration_sec=2.5, sample_rate=8000)
    revision = hashlib.sha256(b"test_alb_rev_1").hexdigest()
    photo_ids = [hashlib.sha256(f"photo_{i}".encode()).hexdigest() for i in range(12)]

    state = {
        "sse_safety_open": 0,
        "sse_devices_open": 0,
        "photo_in_flight": 0,
        "photo_completed": 0,
        "photo_started_while_critical": 0,
        "max_photo_conc_while_active": 0,
        "remote_critical": False,
        "remote_active": False,
    }
    state_lock = threading.Lock()
    stop_sse = threading.Event()

    app = FastAPI()
    _attach_sse_routes(app, stop_sse, state, state_lock)

    @app.get("/", response_class=HTMLResponse)
    async def index():
        return HTMLResponse(
            """<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Real photoOfflineDb HTTP/1.1 Harness</title></head>
  <body>
    <audio id="deck" preload="auto"></audio>
    <script src="/bundle.js"></script>
    <script>
      window.__runOfflineTest = async function() {
        const es = new EventSource('/api/content-safety/events');
        const safetyReady = new Promise((r) => { es.onopen = () => r(true); });
        const devCtrl = new AbortController();
        let devReady = false;
        const devFetch = fetch('/api/music/devices/events', { signal: devCtrl.signal }).then(async (res) => {
          devReady = res.ok;
          const reader = res.body.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        }).catch(() => {});

        await safetyReady;
        for (let i = 0; i < 40 && !devReady; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }

        let lastSaved = 0;
        const savePromise = window.ImageXOffline.saveOfflinePhotoAlbum(
          'test_alb',
          (saved) => { lastSaved = saved; },
        );

        // Let both workers saturate photo requests before starting audio
        await new Promise((r) => setTimeout(r, 280));

        const audio = document.getElementById('deck');
        let stallEvents = 0;
        let errorEvents = 0;
        audio.addEventListener('stalled', () => { stallEvents += 1; });
        audio.addEventListener('error', () => { errorEvents += 1; });

        await fetch('/__phase/critical');
        window.ImageXOffline.setOfflinePhotoAudioPriority({ remoteActive: true, remoteCritical: true });

        const t0 = performance.now();
        const canPlayPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('audio canplay timeout')), 4000);
          const onReady = () => {
            if (audio.readyState >= 3) {
              clearTimeout(timer);
              audio.removeEventListener('canplay', onReady);
              audio.removeEventListener('canplaythrough', onReady);
              resolve(performance.now() - t0);
            }
          };
          audio.addEventListener('canplay', onReady);
          audio.addEventListener('canplaythrough', onReady);
          audio.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('audio error event'));
          }, { once: true });
        });

        audio.src = '/api/music/stream/test_track';
        audio.load();
        const audioCanPlayMs = Math.round(await canPlayPromise);
        const audioReadyState = audio.readyState;

        // KEEP remoteActive: true until AFTER savePromise resolves (worker-1 deadlock regression guard)
        await fetch('/__phase/active');
        window.ImageXOffline.setOfflinePhotoAudioPriority({ remoteActive: true, remoteCritical: false });

        const saveResult = await Promise.race([
          savePromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('DEADLOCK: saveOfflinePhotoAlbum timed out while remoteActive=true')), 10000)),
        ]);

        window.ImageXOffline.setOfflinePhotoAudioPriority({ remoteActive: false, remoteCritical: false });
        const stored = await window.ImageXOffline.loadOfflinePhotoAlbumAsAlbum('test_alb');
        const storedCount = stored?.album?.images?.length ?? 0;
        const hasCover = Boolean(stored?.album?.coverImage);
        stored?.revokeAll?.();

        es.close();
        devCtrl.abort();
        void devFetch;

        return {
          sseOpen: devReady,
          audioCanPlayMs,
          audioReadyState,
          stallEvents,
          errorEvents,
          saveTotal: saveResult.total,
          lastSaved,
          storedCount,
          hasCover,
        };
      };
    </script>
  </body>
</html>"""
        )

    @app.get("/bundle.js")
    async def serve_bundle():
        return Response(bundle_js, media_type="application/javascript")

    @app.get("/__phase/{name}")
    async def set_phase(name: str):
        with state_lock:
            state["remote_critical"] = name == "critical"
            state["remote_active"] = name in ("critical", "active")
        return {"ok": True}

    @app.get("/api/albums/test_alb/offline")
    async def offline_manifest():
        return JSONResponse(
            {
                "id": "test_alb",
                "title": "Test Offline Album",
                "revision": revision,
                "coverIndex": 0,
                "isNsfw": False,
                "photos": [{"id": pid, "title": f"Photo {i}"} for i, pid in enumerate(photo_ids)],
            }
        )

    @app.get("/api/albums/test_alb/offline/{photo_id}")
    async def offline_photo(photo_id: str):
        assert photo_id in photo_ids
        with state_lock:
            state["photo_in_flight"] += 1
            if state["remote_critical"]:
                state["photo_started_while_critical"] += 1
            if state["remote_active"] and not state["remote_critical"]:
                if state["photo_in_flight"] > state["max_photo_conc_while_active"]:
                    state["max_photo_conc_while_active"] = state["photo_in_flight"]
        try:
            await asyncio.sleep(0.20)
            return Response(
                PNG_PIXEL,
                media_type="image/png",
                headers={"Content-Length": str(len(PNG_PIXEL)), "Cache-Control": "private, no-store"},
            )
        finally:
            with state_lock:
                state["photo_in_flight"] -= 1
                state["photo_completed"] += 1

    @app.get("/api/music/stream/test_track")
    async def audio_stream(request: Request):
        await asyncio.sleep(0.10)
        total = len(wav_bytes)
        rng = request.headers.get("range")
        if rng and rng.startswith("bytes="):
            start_s, end_s = rng[6:].split(",", 1)[0].split("-", 1)
            start = int(start_s) if start_s else 0
            end = min(int(end_s) if end_s else total - 1, total - 1)
            chunk = wav_bytes[start : end + 1]
            return Response(
                chunk,
                status_code=206,
                media_type="audio/wav",
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes {start}-{end}/{total}",
                    "Content-Length": str(len(chunk)),
                    "Cache-Control": "no-store",
                },
            )
        return Response(
            wav_bytes,
            status_code=200,
            media_type="audio/wav",
            headers={"Accept-Ranges": "bytes", "Content-Length": str(total), "Cache-Control": "no-store"},
        )

    with _run_uvicorn(app, stop_sse) as port:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                page.goto(f"http://127.0.0.1:{port}/", wait_until="load")
                res = page.evaluate("() => window.__runOfflineTest()")
            finally:
                browser.close()

    print(
        "[REAL CHROMIUM photoOfflineDb HTTP/1.1] "
        f"audio_canplay_ms={res['audioCanPlayMs']} readyState={res['audioReadyState']} "
        f"sse_open={res['sseOpen']} saved={res['saveTotal']}/12 idb_images={res['storedCount']}/12 "
        f"has_cover={res['hasCover']} photo_started_while_critical={state['photo_started_while_critical']} "
        f"max_photo_conc_while_active={state['max_photo_conc_while_active']} "
        f"stalls={res['stallEvents']} errors={res['errorEvents']}"
    )

    assert res["sseOpen"] is True
    assert res["audioCanPlayMs"] < 2500
    assert res["audioReadyState"] >= 3
    assert res["stallEvents"] == 0
    assert res["errorEvents"] == 0
    assert res["saveTotal"] == 12
    assert res["storedCount"] == 12
    assert res["hasCover"] is True
    assert state["photo_started_while_critical"] == 0
    assert state["max_photo_conc_while_active"] <= 1


def test_real_chromium_profile_hub_no_background_spam_and_suspend_abort():
    """Bundles real App/Directory/Timeline stores + Safe Mode rehydrate + priority gate."""
    from playwright.sync_api import sync_playwright

    bundle_js = _bundle_browser_iife(
        """
        export { useAppStore } from './src/store/useAppStore';
        export { useProfileDirectoryLibraryStore, shortcutKey } from './src/store/useProfileDirectoryLibraryStore';
        export { useProfileTimelineStore } from './src/store/useProfileTimelineStore';
        export { runTimelineSafetyRehydrate } from './src/services/timelineSafetySync';
        export { setBackgroundAudioPriority } from './src/services/networkPriorityGate';
        """,
        "ImageXStores",
    )

    state = {
        "recent_post_count": 0,
        "recent_in_flight": 0,
        "recent_max_conc_while_active": 0,
        "recent_track_active": False,
        "put_favorites_count": 0,
        "put_favorites_names": [],
    }
    state_lock = threading.Lock()
    stop_sse = threading.Event()
    app = FastAPI()

    @app.get("/", response_class=HTMLResponse)
    async def index():
        return HTMLResponse(
            """<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Real ProfileHub Stores Harness</title></head>
  <body>
    <script>
      localStorage.setItem('imagex_profile_favorites_sync_v1', JSON.stringify({ version: 1, initialized: true, pending: {} }));
    </script>
    <script src="/bundle.js"></script>
    <script>
      window.__runStoresTest = async function() {
        const S = window.ImageXStores;
        const makeCreators = (count, prefix) => Array.from({ length: count }, (_, i) => ({
          id: `${prefix}_${i}`,
          name: `Creator ${i}`,
          handle: `@${prefix}_${i}`,
          avatar: '',
          banner: '',
          site: 'portal.example',
          profileUrl: `https://portal.example/${prefix}/${i}`,
          verified: false,
          stats: {},
          playlists: [],
        }));

        // Assertion A: Off-view Safe Mode rehydrate fires 0 POST /api/profile-hub/recent
        S.useAppStore.setState({ currentView: 'music-lab' });
        S.useProfileTimelineStore.setState({
          creators: makeCreators(5, 'offview'),
          freshBootState: 'ready',
          creatorRefreshedAt: {},
        });
        await S.runTimelineSafetyRehydrate();
        await new Promise((r) => setTimeout(r, 250));
        const offviewSnap = await (await fetch('/__stats')).json();

        // Assertion B: 10 equal cloned portalInfo updates -> 0 phantom PUTs; 1 real change -> 1 PUT
        const favUrl = 'https://example.com/creator/alice';
        S.useProfileDirectoryLibraryStore.setState({
          favorites: [{
            key: S.shortcutKey('profile', favUrl),
            kind: 'profile',
            url: favUrl,
            name: 'Alice',
            imageUrl: 'https://cdn.example.com/avatar.jpg',
            bannerUrl: 'https://cdn.example.com/banner.jpg',
            entityKind: 'creator',
            source: 'portal',
            verified: true,
            portalInfo: { tier: 'gold', tags: ['a', 'b'], meta: { count: 10, region: 'BR' } },
            visitedAt: 1000,
          }],
          favoritesHydrated: true,
        });
        for (let i = 0; i < 10; i++) {
          S.useProfileDirectoryLibraryStore.getState().updateFavoriteMetadata({
            kind: 'profile',
            url: favUrl,
            name: 'Alice',
            imageUrl: 'https://cdn.example.com/avatar.jpg',
            bannerUrl: 'https://cdn.example.com/banner.jpg',
            entityKind: 'creator',
            source: 'portal',
            verified: true,
            portalInfo: { meta: { region: 'BR', count: 10 }, tags: ['a', 'b'], tier: 'gold', extra: undefined },
          });
        }
        await new Promise((r) => setTimeout(r, 120));
        const phantomSnap = await (await fetch('/__stats')).json();

        S.useProfileDirectoryLibraryStore.getState().updateFavoriteMetadata({
          kind: 'profile',
          url: favUrl,
          name: 'Alice Real Change',
          imageUrl: 'https://cdn.example.com/avatar.jpg',
          portalInfo: { tier: 'gold', tags: ['a', 'b'], meta: { count: 10, region: 'BR' } },
        });
        await new Promise((r) => setTimeout(r, 120));
        const realPutSnap = await (await fetch('/__stats')).json();

        // Assertion C1: Active refreshTimeline while remoteActive=true completes 5/5 with conc<=1 and NO deadlock
        await fetch('/__phase/active_reset');
        S.setBackgroundAudioPriority({ remoteActive: true, remoteCritical: false });
        S.useAppStore.setState({ currentView: 'timeline-preview' });
        S.useProfileTimelineStore.setState({
          creators: makeCreators(5, 'active'),
          freshBootState: 'ready',
          creatorRefreshedAt: {},
          loadTimelineData: async () => {},
        });
        await Promise.race([
          S.useProfileTimelineStore.getState().refreshTimeline(undefined, { force: true, flushImmediately: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('DEADLOCK: refreshTimeline timed out while remoteActive=true')), 10000)),
        ]);
        const activeSnap = await (await fetch('/__stats')).json();
        S.setBackgroundAudioPriority({ remoteActive: false, remoteCritical: false });

        // Assertion C2: suspendRequests aborts remaining slow creators
        await fetch('/__phase/reset_counts');
        S.useProfileTimelineStore.setState({
          creators: makeCreators(8, 'slow'),
          freshBootState: 'ready',
          creatorRefreshedAt: {},
          loadTimelineData: async () => {},
        });
        const slowPromise = S.useProfileTimelineStore.getState().refreshTimeline(undefined, { force: true, flushImmediately: true });
        await new Promise((r) => setTimeout(r, 80));
        S.useProfileTimelineStore.getState().suspendRequests();
        await Promise.race([
          slowPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('suspendRequests did not settle refreshTimeline within 3000ms')), 3000)),
        ]);
        await new Promise((r) => setTimeout(r, 120));
        const suspendSnap = await (await fetch('/__stats')).json();

        return {
          offviewRecent: offviewSnap.recent_post_count,
          phantomPuts: phantomSnap.put_favorites_count,
          realPuts: realPutSnap.put_favorites_count,
          realPutNames: realPutSnap.put_favorites_names,
          activeRecent: activeSnap.recent_post_count,
          activeMaxConc: activeSnap.recent_max_conc_while_active,
          suspendRecent: suspendSnap.recent_post_count,
        };
      };
    </script>
  </body>
</html>"""
        )

    @app.get("/bundle.js")
    async def serve_bundle():
        return Response(bundle_js, media_type="application/javascript")

    @app.get("/__stats")
    async def stats():
        with state_lock:
            return JSONResponse(dict(state))

    @app.get("/__phase/{name}")
    async def phase(name: str):
        with state_lock:
            if name == "active_reset":
                state["recent_post_count"] = 0
                state["recent_in_flight"] = 0
                state["recent_max_conc_while_active"] = 0
                state["recent_track_active"] = True
            elif name == "reset_counts":
                state["recent_post_count"] = 0
                state["recent_in_flight"] = 0
                state["recent_track_active"] = False
        return {"ok": True}

    @app.get("/api/profile-hub/timeline/integrated-sources")
    async def integrated_sources():
        return JSONResponse({"ok": True, "sources": []})

    @app.get("/api/profile-hub/timeline/browse-sources")
    async def browse_sources():
        return JSONResponse({"sources": []})

    @app.get("/api/profile-hub/favorites")
    async def get_favorites():
        return JSONResponse({"favorites": []})

    @app.put("/api/profile-hub/favorites")
    async def put_favorite(request: Request):
        payload = await request.json()
        with state_lock:
            state["put_favorites_count"] += 1
            state["put_favorites_names"].append(payload.get("name"))
        return JSONResponse({"ok": True})

    @app.post("/api/profile-hub/recent")
    async def post_recent(request: Request):
        payload = await request.json()
        url = str(payload.get("url") or "")
        delay = 0.5 if "/slow/" in url else 0.15
        with state_lock:
            state["recent_post_count"] += 1
            state["recent_in_flight"] += 1
            if state["recent_track_active"]:
                if state["recent_in_flight"] > state["recent_max_conc_while_active"]:
                    state["recent_max_conc_while_active"] = state["recent_in_flight"]
        try:
            await asyncio.sleep(delay)
            return JSONResponse(
                {
                    "profile_key": url,
                    "source_url": url,
                    "name": "Creator",
                    "cover_url": None,
                    "description": None,
                    "highlights": {"status": "partial", "items": [], "loaded_count": 0},
                    "playlists": {"status": "partial", "items": [], "loaded_count": 0},
                    "albums": {"status": "partial", "items": [], "loaded_count": 0},
                    "videos": {"status": "partial", "items": [], "loaded_count": 0},
                    "gifs": {"status": "partial", "items": [], "loaded_count": 0},
                }
            )
        finally:
            with state_lock:
                state["recent_in_flight"] = max(0, state["recent_in_flight"] - 1)

    with _run_uvicorn(app, stop_sse) as port:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                page.goto(f"http://127.0.0.1:{port}/", wait_until="load")
                res = page.evaluate("() => window.__runStoresTest()")
            finally:
                browser.close()

    print(
        "[REAL CHROMIUM ProfileHub STORES] "
        f"offview_recent={res['offviewRecent']} phantom_puts={res['phantomPuts']} "
        f"real_puts={res['realPuts']} active_recent={res['activeRecent']}/5 "
        f"active_max_conc={res['activeMaxConc']} suspend_recent={res['suspendRecent']}/8"
    )

    assert res["offviewRecent"] == 0
    assert res["phantomPuts"] == 0
    assert res["realPuts"] == 1
    assert res["realPutNames"] == ["Alice Real Change"]
    assert res["activeRecent"] == 5
    assert res["activeMaxConc"] <= 1
    assert res["suspendRecent"] < 8
