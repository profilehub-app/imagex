"""Gate 4 & Gate 5 Real Browser Empirical Proof for Music Hub Phase 1 (P1-P4).

Serves the real built `frontend-mobile-preview/dist` bundle with `Cache-Control: no-store`
on all `/api/music/` endpoints and verifies across Desktop (1280x800) and iPhone (390x844):
  1. Zero double-fetch of `/art/` covers (every unique art URL fetched <= 1 time).
  2. Zero broken images (`naturalWidth === 0`) and zero console/page errors.
  3. Real `Home -> Album -> history.back()` navigation triggers 0 `/home`, 0 `/radio/`,
     and 0 `/art/` refetches, keeps the exact Home DOM node mounted, and restores
     `scrollTop` within +/-2px.
  4. Fresh `en-US` / `America/New_York` context automatically requests `market=US` (not `BR`).
"""
from __future__ import annotations

from collections import Counter
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST_DIR = ROOT / "frontend-mobile-preview" / "dist"


def _make_png(rgb: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (128, 128), rgb).save(buf, format="PNG")
    return buf.getvalue()


ART_IMAGES: dict[str, bytes] = {
    f"ea_proof_{i:02d}": _make_png(((i * 37) % 220 + 20, (i * 67) % 220 + 20, (i * 97) % 220 + 20))
    for i in range(1, 17)
}


def _art(idx: int) -> dict:
    return {
        "path": f"/api/music/catalog/v1/youtube_music/art/ea_proof_{idx:02d}",
        "role": "cover",
        "width": 544,
        "height": 544,
    }


def _song(idx: int, album_id: str = "MPREb_proof_01") -> dict:
    vid = f"PrfSong{idx:04d}"[:11]
    return {
        "ref": {"provider": "youtube_music", "kind": "song", "id": vid},
        "title": f"Proof Track {idx}",
        "art": _art(((idx - 1) % 16) + 1),
        "artists": [{"name": f"Proof Artist {((idx - 1) % 4) + 1}", "artist": None}],
        "featuring": [],
        "version_tag": None,
        "album": {"provider": "youtube_music", "kind": "album", "id": album_id},
        "duration_ms": 195000,
        "explicit": False,
        "available": True,
        "can_stream": True,
        "can_save_offline": True,
        "can_export": False,
    }


def _album(idx: int) -> dict:
    aid = f"MPREb_proof_{idx:02d}"
    return {
        "ref": {"provider": "youtube_music", "kind": "album", "id": aid},
        "title": f"Proof Album {idx}",
        "art": _art(((idx - 1) % 16) + 1),
        "artists": [{"name": f"Proof Artist {idx}", "artist": None}],
        "release_type": "album",
        "edition_label": None,
        "year": 2026,
        "track_count": 6,
        "explicit": False,
    }


def _build_home_feed() -> dict:
    shelves = [
        {
            "id": "ytm_quick_discover",
            "title": "Recommended Releases",
            "eyebrow": "DISCOVER",
            "items": [_album(i) for i in range(1, 7)],
            "has_more": False,
        },
        {
            "id": "ytm_editorial_songs",
            "title": "Fresh Tracks",
            "eyebrow": "NEW MUSIC",
            "items": [_song(i) for i in range(1, 9)],
            "has_more": False,
        },
        {
            "id": "ytm_more_albums",
            "title": "New Albums & Singles",
            "eyebrow": "CATALOG",
            "items": [_album(i) for i in range(7, 13)],
            "has_more": False,
        },
        {
            "id": "ytm_evening_vibes",
            "title": "Evening Selections",
            "eyebrow": "MOODS",
            "items": [_album(i) for i in range(1, 7)],
            "has_more": False,
        },
        {
            "id": "ytm_focus_picks",
            "title": "Focus Picks",
            "eyebrow": "FOCUS",
            "items": [_song(i) for i in range(9, 15)],
            "has_more": False,
        },
    ]
    return {
        "schema_version": 1,
        "data": {"items": shelves, "next_cursor": None},
        "partial": False,
        "issues": [],
        "fetched_at": "2026-12-13T15:00:00Z",
        "freshness": "fresh",
    }


def _build_album_detail(album_id: str) -> dict:
    idx = int(album_id.rsplit("_", 1)[-1]) if album_id.rsplit("_", 1)[-1].isdigit() else 1
    alb = _album(idx)
    tracks = []
    for t in range(1, 7):
        s = _song(t, album_id=album_id)
        tracks.append({
            "entry_id": f"ent_{album_id}_{t}",
            "position": t,
            "track_number": t,
            "disc_number": 1,
            "song": s,
            "art_owner": {"provider": "youtube_music", "kind": "edition", "id": album_id, "edition_id": album_id},
            "resolution": {
                "status": "verified",
                "seq": 0,
                "audio": {
                    "provider": "youtube_music",
                    "id": s["ref"]["id"],
                    "edition_id": album_id,
                    "version": None,
                    "duration_ms": s["duration_ms"],
                    "binding_id": f"bind_{album_id}_{t}",
                },
                "reason": None,
            },
        })
    return {
        "schema_version": 1,
        "data": {
            "manifest": {
                "session_id": f"sess_{album_id}",
                "revision": "rev_1",
                "first_position": 1,
                "through_position": 6,
                "origin_exhausted": True,
                "filtered_positions": [],
                "total_exact": 6,
            },
            "album": alb,
            "release_date": "2026-01-15",
            "total_discs": 1,
            "alternate_editions": [],
            "tracks": {
                "next_cursor": None,
                "items": tracks,
            },
        },
        "partial": False,
        "issues": [],
        "fetched_at": "2026-12-13T15:00:00Z",
        "freshness": "fresh",
    }


class ProofHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "application/javascript"}

    def log_message(self, *_args):
        pass

    def _reply(self, status: int, body: bytes | dict, content_type: str = "application/json") -> None:
        raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        if not path.startswith("/api/"):
            return super().do_GET()

        self.server.requests.append((path, qs))

        if path == "/api/music/devices/events" or "text/event-stream" in (self.headers.get("Accept") or ""):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b": ok\n\n")
            return
        if path == "/api/content-safety/status":
            return self._reply(200, {"enabled": False, "revision": 1})
        if path == "/api/music/catalogue":
            return self._reply(200, {"tracks": [], "playlists": [], "releases": []})
        if path == "/api/music/metadata/releases":
            return self._reply(200, {"releases": []})
        if path == "/api/music/playlists/saved-catalog":
            return self._reply(200, {"playlists": []})
        if path == "/api/music/notifications/feed":
            return self._reply(200, {"items": [], "unread": 0})
        if path == "/api/music/catalog/v1/providers":
            return self._reply(200, {
                "schema_version": 1,
                "data": {"providers": [{"provider": "youtube_music", "label": "YouTube Music", "operations": ["home", "explore", "album", "radio", "search"], "filters": ["all", "songs"]}]},
                "partial": False, "issues": [], "fetched_at": "2026-12-13T15:00:00Z", "freshness": "fresh",
            })
        if path == "/api/music/catalog/v1/youtube_music/home":
            return self._reply(200, _build_home_feed())
        if path.startswith("/api/music/catalog/v1/youtube_music/albums/"):
            aid = path.rsplit("/", 1)[-1]
            return self._reply(200, _build_album_detail(aid))
        if path.startswith("/api/music/catalog/v1/youtube_music/radio/"):
            return self._reply(200, {
                "schema_version": 1,
                "data": {"items": [_song(i) for i in range(1, 9)], "next_cursor": None},
                "partial": False, "issues": [], "fetched_at": "2026-12-13T15:00:00Z", "freshness": "fresh",
            })
        if path == "/api/music/catalog/v1/search":
            return self._reply(200, {
                "schema_version": 1,
                "data": {"items": [_song(i) for i in range(1, 6)], "next_cursor": None},
                "partial": False, "issues": [], "fetched_at": "2026-12-13T15:00:00Z", "freshness": "fresh",
            })
        if path.startswith("/api/music/catalog/v1/youtube_music/art/"):
            art_id = path.rsplit("/", 1)[-1]
            img = ART_IMAGES.get(art_id)
            if not img:
                return self._reply(404, {"detail": "catalog_not_found"})
            return self._reply(200, img, content_type="image/png")

        return self._reply(200, {})

    def do_POST(self):
        path = urlsplit(self.path).path
        self.server.requests.append((f"POST:{path}", {}))
        return self._reply(200, {"ok": True})

    def do_PUT(self):
        path = urlsplit(self.path).path
        self.server.requests.append((f"PUT:{path}", {}))
        return self._reply(200, {"ok": True})


def _run_viewport_proof(browser, base_url: str, server, *, name: str, viewport: dict, locale: str, tz: str) -> dict:
    server.requests.clear()
    context = browser.new_context(viewport=viewport, locale=locale, timezone_id=tz)
    page = context.new_page()
    console_errors: list[str] = []
    page_errors: list[str] = []
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(f"{base_url}/#/music-lab", wait_until="domcontentloaded")
    page.wait_for_selector('[data-music-screen="home"]', timeout=10000)
    page.wait_for_selector("text=Proof Album 1", timeout=10000)
    page.wait_for_timeout(800)

    # Check all visible/mounted images loaded cleanly (zero naturalWidth === 0)
    img_stats = page.evaluate("""() => {
      const imgs = Array.from(document.querySelectorAll('.music-hub img'));
      const broken = imgs.filter(img => !img.complete || img.naturalWidth === 0).map(img => img.src);
      return { total: imgs.length, broken };
    }""")
    assert img_stats["total"] >= 8, f"[{name}] Expected >= 8 rendered cover images, got {img_stats['total']}"
    assert img_stats["broken"] == [], f"[{name}] Broken images detected: {img_stats['broken']}"

    # Verify zero double-fetch on /art/ endpoints
    art_counts = Counter(p for p, _ in server.requests if "/art/" in p)
    duplicated = {k: v for k, v in art_counts.items() if v > 1}
    assert not duplicated, f"[{name}] Double-fetch detected on /art/: {duplicated}"

    # Verify market auto-detection
    home_reqs = [(p, qs) for p, qs in server.requests if p.endswith("/youtube_music/home")]
    assert len(home_reqs) >= 1, f"[{name}] Expected /home request"
    detected_market = home_reqs[0][1].get("market", [None])[0]
    expected_market = "US" if locale == "en-US" else "BR"
    assert detected_market == expected_market, f"[{name}] Expected market={expected_market}, got {detected_market}"

    # Scroll Home to an Album card in a lower shelf, stamp DOM marker & record exact scrollTop
    album_btn = page.locator(".music-hub-canvas-content:not([hidden]) button:has-text('Proof Album 1')").first
    album_btn.scroll_into_view_if_needed()
    scroll_info = page.evaluate("""() => {
      const canvas = document.querySelector('.music-hub-canvas');
      const homeEl = document.querySelector('.music-hub-canvas-content');
      if (!canvas || !homeEl) return null;
      window.__proofHomeNode = homeEl;
      if (canvas.scrollTop < 200) {
        const maxScroll = Math.max(0, canvas.scrollHeight - canvas.clientHeight);
        canvas.scrollTop = Math.min(350, maxScroll);
      }
      return { actual: canvas.scrollTop, maxScroll: Math.max(0, canvas.scrollHeight - canvas.clientHeight) };
    }""")
    assert scroll_info and scroll_info["actual"] >= 200, f"[{name}] Expected scrollable Home canvas >= 200px, got {scroll_info}"

    home_count_before = sum(1 for p, _ in server.requests if p.endswith("/youtube_music/home"))
    radio_count_before = sum(1 for p, _ in server.requests if "/radio/" in p)
    art_count_before = sum(1 for p, _ in server.requests if "/art/" in p)

    # Open Album (click without changing scrollTop further)
    album_btn.click()
    page.wait_for_selector('[data-music-screen="album"]', timeout=10000)
    page.wait_for_selector(".music-hub-canvas-content:not([hidden]) >> text=Proof Track 1", timeout=10000)
    page.wait_for_timeout(300)

    # Go Back via real browser history.back()
    page.go_back()
    page.wait_for_selector('[data-music-screen="home"]', timeout=10000)
    page.wait_for_timeout(500)

    home_count_after = sum(1 for p, _ in server.requests if p.endswith("/youtube_music/home"))
    radio_count_after = sum(1 for p, _ in server.requests if "/radio/" in p)
    art_count_after = sum(1 for p, _ in server.requests if "/art/" in p)

    assert home_count_after == home_count_before, f"[{name}] Back triggered /home refetch ({home_count_before} -> {home_count_after})"
    assert radio_count_after == radio_count_before, f"[{name}] Back triggered /radio/ refetch ({radio_count_before} -> {radio_count_after})"
    assert art_count_after == art_count_before, f"[{name}] Back triggered /art/ refetch ({art_count_before} -> {art_count_after})"

    back_state = page.evaluate("""() => {
      const canvas = document.querySelector('.music-hub-canvas');
      const homeEl = document.querySelector('.music-hub-canvas-content');
      const imgs = Array.from(document.querySelectorAll('.music-hub img'));
      const broken = imgs.filter(img => !img.complete || img.naturalWidth === 0).map(img => img.src);
      return {
        sameDomNode: homeEl === window.__proofHomeNode,
        scrollTop: canvas ? canvas.scrollTop : -1,
        broken,
      };
    }""")
    assert back_state["sameDomNode"] is True, f"[{name}] Home DOM node was unmounted/remounted on Back!"
    scroll_delta = abs(back_state["scrollTop"] - scroll_info["actual"])
    assert scroll_delta <= 2, f"[{name}] ScrollTop drifted by {scroll_delta}px (before={scroll_info['actual']}, after={back_state['scrollTop']})"
    assert back_state["broken"] == [], f"[{name}] Broken images after Back: {back_state['broken']}"
    assert console_errors == [], f"[{name}] Console errors: {console_errors}"
    assert page_errors == [], f"[{name}] Page errors: {page_errors}"

    context.close()
    return {
        "viewport": name,
        "images_loaded": img_stats["total"],
        "unique_art_urls": len(art_counts),
        "max_art_fetches_per_url": max(art_counts.values()) if art_counts else 0,
        "detected_market": detected_market,
        "scroll_before": scroll_info["actual"],
        "scroll_after": back_state["scrollTop"],
        "scroll_delta_px": scroll_delta,
        "back_home_refetches": home_count_after - home_count_before,
        "back_art_refetches": art_count_after - art_count_before,
        "same_dom_node": back_state["sameDomNode"],
    }


def main() -> None:
    assert DIST_DIR.is_dir(), f"Missing built dist dir at {DIST_DIR}"
    handler = partial(ProofHandler, directory=str(DIST_DIR))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.requests = []
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            desktop = _run_viewport_proof(
                browser,
                base_url,
                server,
                name="desktop-1280x800",
                viewport={"width": 1280, "height": 800},
                locale="en-US",
                tz="America/New_York",
            )
            iphone = _run_viewport_proof(
                browser,
                base_url,
                server,
                name="iphone-390x844",
                viewport={"width": 390, "height": 844},
                locale="pt-BR",
                tz="America/Sao_Paulo",
            )
            browser.close()
        print("PASS Gate 4 Browser Proof:")
        print(json.dumps({"desktop": desktop, "iphone": iphone}, indent=2))
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
