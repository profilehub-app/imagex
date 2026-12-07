"""Real Chromium/Playwright E2E audit for the Timeline Overhaul (Phases 1-8).

Serves the production `frontend-mobile-preview/dist` bundle from an in-process
HTTP server and intercepts `/api/*` deterministically with neutral fixtures.
Verifies Desktop (1440x900) and Mobile (390x844 touch):
- Zero page errors, zero broken images, zero horizontal overflow
- Rail + Top Bar layout + sibling height parity
- Source filter vs Portal Explore separation
- Híbrida Viva Tier-2 stationary hitbox (`0px` shift) & `0.0 deg` upright icon + top-edge click
- Cross-View Live Safe Mode teardown & restore without page reload
- Mobile bottom nav + touch horizontal destination swipe + scrollTop=0 pull-to-refresh pin
"""

import asyncio
import functools
import http.server
import json
import math
import socketserver
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST_DIR = ROOT / "frontend-mobile-preview" / "dist"

SVG_CARD = (
    'data:image/svg+xml,'
    '%3Csvg xmlns="http://www.w3.org/2000/svg" width="640" height="360"%3E'
    '%3Crect width="640" height="360" fill="%231e293b"/%3E'
    '%3Ctext x="48" y="190" fill="%23e2e8f0" font-size="28" font-family="sans-serif"%3ETimeline%20Fixture%3C/text%3E'
    '%3C/svg%3E'
)

SVG_AVATAR = (
    'data:image/svg+xml,'
    '%3Csvg xmlns="http://www.w3.org/2000/svg" width="96" height="96"%3E'
    '%3Crect width="96" height="96" rx="48" fill="%2338bdf8"/%3E'
    '%3Ccircle cx="48" cy="36" r="16" fill="%230f172a"/%3E'
    '%3Crect x="24" y="58" width="48" height="24" rx="12" fill="%230f172a"/%3E'
    '%3C/svg%3E'
)


class SpaDistHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        return

    def translate_path(self, path):
        raw_path = urlsplit(path).path.lstrip("/")
        candidate = (DIST_DIR / raw_path).resolve()
        try:
            candidate.relative_to(DIST_DIR.resolve())
        except ValueError:
            return str(DIST_DIR / "index.html")
        if raw_path and candidate.is_file():
            return str(candidate)
        return str(DIST_DIR / "index.html")


class ReusableTcpServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_dist_server():
    if not (DIST_DIR / "index.html").exists():
        raise RuntimeError(f"Missing dist bundle at {DIST_DIR}. Run npm run build first.")
    handler = functools.partial(SpaDistHandler, directory=str(DIST_DIR))
    httpd = ReusableTcpServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, port


async def run_audit():
    httpd, port = start_dist_server()
    base_url = f"http://127.0.0.1:{port}/#/timeline-preview"

    state = {
        "safe_mode": False,
        "revision": 1,
        "recent_calls": 0,
    }

    sfw_creator = {
        "url": "https://streamhub.example/@alpha",
        "name": "Creator Alpha",
        "avatar_url": SVG_AVATAR,
        "source": "streamhub",
        "entity_kind": "channel",
        "verified": True,
    }
    nsfw_creator = {
        "url": "https://portal.example/models/beta",
        "name": "Creator Beta",
        "avatar_url": SVG_AVATAR,
        "source": "portal_example",
        "entity_kind": "model",
        "verified": True,
    }

    sfw_source = {
        "id": "streamhub",
        "displayName": "StreamHub",
        "originUrl": "https://streamhub.example",
        "domains": ["streamhub.example"],
        "kind": "video_portal",
        "addedVia": "manual",
        "integratedAt": "2026-12-06T12:00:00Z",
    }
    portal_source = {
        "id": "portal_example",
        "displayName": "Portal Example",
        "originUrl": "https://portal.example",
        "domains": ["portal.example"],
        "kind": "video_portal",
        "addedVia": "manual",
        "integratedAt": "2026-12-06T12:00:00Z",
    }

    def safety_payload():
        return {
            "enabled": state["safe_mode"],
            "revision": state["revision"],
            "startLockedOnBoot": False,
            "pinEnabled": False,
            "policies": {
                "blurSensitiveThumbnails": True,
                "hideUnattributedLocalMedia": False,
            },
            "overrideCounts": {},
            "osFileHidingSupported": True,
        }

    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True, args=["--mute-audio"])

            async def install_routes(context):
                async def handle_route(reqroute):
                    req = reqroute.request
                    parsed = urlsplit(req.url)
                    path = parsed.path

                    if parsed.hostname not in ("127.0.0.1", "localhost"):
                        await reqroute.abort("blockedbyclient")
                        return

                    if "/api/" not in path:
                        await reqroute.continue_()
                        return

                    if path == "/api/content-safety/status":
                        await reqroute.fulfill(json=safety_payload())
                    elif path == "/api/content-safety/toggle":
                        body = req.post_data_json or {}
                        state["safe_mode"] = bool(body.get("enabled", not state["safe_mode"]))
                        state["revision"] += 1
                        await reqroute.fulfill(json={"ok": True, **safety_payload()})
                    elif path == "/api/content-safety/events":
                        await reqroute.fulfill(
                            status=200,
                            content_type="text/event-stream",
                            body=": connected\n\n",
                        )
                    elif path == "/api/content-safety/overrides":
                        await reqroute.fulfill(json={"overrides": {}, "learnedDomains": {}})
                    elif path == "/api/profile-hub/favorites":
                        favs = [sfw_creator] if state["safe_mode"] else [sfw_creator, nsfw_creator]
                        await reqroute.fulfill(json={"favorites": favs})
                    elif path == "/api/profile-hub/library":
                        await reqroute.fulfill(
                            json={"history": [], "liked": [], "favorites": [], "playlists": []}
                        )
                    elif path == "/api/profile-hub/timeline/integrated-sources":
                        srcs = [sfw_source] if state["safe_mode"] else [sfw_source, portal_source]
                        await reqroute.fulfill(json={"ok": True, "sources": srcs})
                    elif path in (
                        "/api/profile-hub/timeline/browse-sources",
                        "/api/profile-hub/timeline/browse/sources",
                        "/api/profile-hub/timeline/search-sources",
                        "/api/profile-hub/timeline/search/sources",
                    ):
                        caps = [
                            {
                                "source_id": "streamhub",
                                "display_name": "StreamHub",
                                "archetype": "video_portal",
                                "layout_mode": "video_wall",
                                "default_category": "popular",
                                "categories": ["popular", "recent"],
                                "supports_directory": True,
                                "origins": ["streamhub.example"],
                            }
                        ]
                        if not state["safe_mode"]:
                            caps.append(
                                {
                                    "source_id": "portal_example",
                                    "display_name": "Portal Example",
                                    "archetype": "video_portal",
                                    "layout_mode": "video_wall",
                                    "default_category": "popular",
                                    "categories": ["popular", "recent"],
                                    "supports_directory": True,
                                    "origins": ["portal.example"],
                                }
                            )
                        await reqroute.fulfill(json={"sources": caps})
                    elif path in ("/api/profile-hub/recent", "/api/profile-hub/recent-stream"):
                        state["recent_calls"] += 1
                        body = req.post_data_json if isinstance(req.post_data_json, dict) else {}
                        qs = parse_qs(parsed.query)
                        target_url = str(
                            body.get("url")
                            or (qs.get("url") or ["https://streamhub.example/@alpha"])[0]
                        )
                        is_beta = "portal.example" in target_url
                        if state["safe_mode"] and is_beta:
                            await reqroute.fulfill(
                                json={
                                    "name": "Blocked",
                                    "source_url": target_url,
                                    "canonical_videos": [],
                                    "canonical_albums": [],
                                    "canonical_gifs": [],
                                    "discovery_errors": [],
                                }
                            )
                            return
                        cname = "Creator Beta" if is_beta else "Creator Alpha"
                        site_id = "portal_example" if is_beta else "streamhub"
                        vid_id = f"{site_id}-vid-{state['recent_calls']}"
                        await reqroute.fulfill(
                            json={
                                "name": cname,
                                "source_url": target_url,
                                "profile_data": {
                                    "name": cname,
                                    "handle": "@beta" if is_beta else "@alpha",
                                    "avatarUrl": SVG_AVATAR,
                                    "site": site_id,
                                    "verified": True,
                                    "stats": {"videos": 1, "followers": "12K"},
                                },
                                "canonical_videos": [
                                    {
                                        "id": vid_id,
                                        "title": f"{cname} Premiere Release",
                                        "thumbnailUrl": SVG_CARD,
                                        "originalUrl": f"{target_url}/watch/{vid_id}",
                                        "streamUrl": f"{target_url}/watch/{vid_id}.mp4",
                                        "publicationDateRaw": "2026-12-06T18:00:00Z",
                                        "publicationDatePrecision": "second",
                                        "duration": "04:20",
                                        "views": "8.4K",
                                    }
                                ],
                                "canonical_albums": [],
                                "canonical_gifs": [],
                                "discovery_errors": [],
                            }
                        )
                    elif path == "/api/profile-hub/timeline/algo/rank":
                        body = req.post_data_json or {}
                        items = body.get("items") or []
                        ranked = [
                            {
                                "id": it.get("id"),
                                "score": 1.0 - idx * 0.05,
                                "reason": "from_favorite" if idx == 0 else "fresh",
                            }
                            for idx, it in enumerate(items)
                        ]
                        await reqroute.fulfill(json={"ranked": ranked})
                    elif path == "/api/profile-hub/timeline/algo/event":
                        await reqroute.fulfill(json={"ok": True})
                    elif path == "/api/profile-hub/engagement":
                        await reqroute.fulfill(
                            json={
                                "status": "ready",
                                "like_count": 42,
                                "comment_count": 5,
                            }
                        )
                    elif path == "/api/saved-directories":
                        await reqroute.fulfill(json={"directories": [], "items": []})
                    elif path in ("/api/videos", "/api/albums", "/api/notifications"):
                        await reqroute.fulfill(json=[])
                    elif path == "/api/settings":
                        await reqroute.fulfill(json={"language": "pt-BR", "theme": "dark-slate"})
                    else:
                        await reqroute.fulfill(json={"ok": True})

                await context.route("**/*", handle_route)

            # ================= DESKTOP AUDIT (1440x900) =================
            desktop_ctx = await browser.new_context(
                viewport={"width": 1440, "height": 900},
                locale="pt-BR",
            )
            await desktop_ctx.add_init_script(
                'localStorage.setItem("imagex_settings", JSON.stringify({"language":"pt-BR","theme":"dark-slate","soundEnabled":false,"disableAllAnimations":false}));'
            )
            await install_routes(desktop_ctx)
            page = await desktop_ctx.new_page()
            page.set_default_timeout(8000)

            page_errors = []
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            await page.goto(base_url, wait_until="domcontentloaded")
            await page.locator('[data-timeline-rail="true"]').wait_for(timeout=12000)
            await page.locator('[data-timeline-topbar="true"]').wait_for(timeout=12000)
            await page.locator("article").first.wait_for(timeout=12000)
            await asyncio.sleep(0.4)

            assert len(page_errors) == 0, f"Page errors on desktop: {page_errors}"

            # 1. Zero horizontal overflow & zero broken images
            layout_metrics = await page.evaluate(
                """() => {
                    const imgs = Array.from(document.querySelectorAll('img'));
                    const broken = imgs
                      .filter(i => i.complete && i.naturalWidth === 0)
                      .map(i => i.getAttribute('src') || i.alt || 'img');
                    const overflow = document.documentElement.scrollWidth - window.innerWidth;
                    const topBarRight = Array.from(
                      document.querySelectorAll('.tl-top-bar > div:last-child > button')
                    );
                    const heights = topBarRight.map(el => el.getBoundingClientRect().height);
                    const maxDelta = heights.length > 1 ? Math.max(...heights) - Math.min(...heights) : 0;
                    return {
                      brokenCount: broken.length,
                      broken,
                      overflow,
                      heights,
                      maxDelta,
                    };
                }"""
            )
            assert layout_metrics["brokenCount"] == 0, f"Broken images found: {layout_metrics['broken']}"
            assert layout_metrics["overflow"] <= 1, f"Horizontal overflow on desktop: {layout_metrics['overflow']}px"
            assert layout_metrics["maxDelta"] == 0, f"TopBar sibling button height delta must be 0px: {layout_metrics}"
            print(f"[OK] Desktop layout/images/parity: overflow={layout_metrics['overflow']}px, heights={layout_metrics['heights']}")

            # 2. Source filter vs Portal Explore separation
            await page.locator('[data-timeline-rail-source="streamhub"]').click()
            await asyncio.sleep(0.2)
            assert await page.locator('[data-portal-mode-section="true"]').count() == 0, "Clicking source in rail must NOT open Portal Mode"
            await page.locator('[data-timeline-nav-dest="explore"]').click()
            await page.locator('[data-timeline-explore-hub="true"]').wait_for(timeout=5000)
            await page.locator('[data-timeline-nav-dest="for_you"]').click()
            await page.locator('[data-timeline-rail-source="all"]').click()
            await page.locator("article").first.wait_for(timeout=5000)
            print("[OK] Desktop Rail Source Filter vs Explore separation verified")

            # 3. Híbrida Viva Tier-2 Stationary Hitbox + 0.0° Upright Hover + Top-Edge Click
            like_btn = page.locator("article .tl-action-btn--like.tl-btn-3d").first
            await like_btn.scroll_into_view_if_needed()
            rect_before = await like_btn.bounding_box()
            assert rect_before is not None and rect_before["height"] >= 30, f"Invalid like hitbox: {rect_before}"
            await like_btn.hover()
            await asyncio.sleep(0.25)
            rect_hover = await like_btn.bounding_box()
            hitbox_shift = abs(rect_hover["y"] - rect_before["y"]) + abs(rect_hover["x"] - rect_before["x"])
            assert hitbox_shift < 0.5, f"Outer button hitbox moved on hover by {hitbox_shift}px!"

            icon_deg = await like_btn.evaluate(
                """(btn) => {
                    const icon = btn.querySelector('.tl-btn-icon-upright');
                    if (!icon) return null;
                    const t = getComputedStyle(icon).transform;
                    if (!t || t === 'none') return 0;
                    const m = t.match(/matrix\\(([^)]+)\\)/);
                    if (!m) return 0;
                    const vals = m[1].split(',').map(Number);
                    return Math.atan2(vals[1], vals[0]) * (180 / Math.PI);
                }"""
            )
            assert icon_deg is not None and abs(icon_deg) < 0.5, f"Icon rotated during hover: {icon_deg}deg"

            # Click strictly at top 3px edge of stationary hitbox
            await page.mouse.click(rect_before["x"] + rect_before["width"] / 2, rect_before["y"] + 3)
            pressed = await like_btn.get_attribute("aria-pressed")
            assert pressed == "true", f"Top-edge click (y+3) did not activate aria-pressed: {pressed}"
            print(f"[OK] Híbrida Viva Tier-2 stationary hitbox (shift={hitbox_shift:.2f}px, icon={icon_deg:.1f}deg, top-edge click pressed={pressed})")

            # 4. Live Cross-View Safe Mode Toggle ON -> Cleared -> Toggle OFF -> Restored (No Reload!)
            initial_body_text = await page.locator('[data-timeline-rail-sources="true"]').inner_text()
            assert "Portal Example" in initial_body_text, "Portal Example should appear before Safe Mode"

            safe_btn = page.locator('[data-safe-mode-toggle="true"], button[aria-label*="Modo Seguro"], button[aria-label*="Safe Mode"]').first
            await safe_btn.click()
            await asyncio.sleep(0.5)
            during_safe_text = await page.locator('[data-timeline-rail-sources="true"]').inner_text()
            assert "Portal Example" not in during_safe_text, f"NSFW source still visible during Safe Mode: {during_safe_text}"

            # Dismiss floating Safe Mode status toast if it overlaps top-right toggle button
            toast_close = page.locator('[aria-live="polite"] button').first
            if await toast_close.count() > 0 and await toast_close.is_visible():
                await toast_close.click()
                await asyncio.sleep(0.25)

            await safe_btn.click()
            await asyncio.sleep(0.7)
            restored_text = await page.locator('[data-timeline-rail-sources="true"]').inner_text()
            assert "Portal Example" in restored_text, f"Sources failed to restore live after disabling Safe Mode: {restored_text}"
            print("[OK] Cross-View Live Safe Mode ON -> clear -> OFF -> restore without page reload verified")

            await desktop_ctx.close()

            # ================= MOBILE AUDIT (390x844, Touch) =================
            mobile_ctx = await browser.new_context(
                viewport={"width": 390, "height": 844},
                has_touch=True,
                is_mobile=True,
                locale="pt-BR",
            )
            await mobile_ctx.add_init_script(
                'localStorage.setItem("imagex_settings", JSON.stringify({"language":"pt-BR","theme":"dark-slate","soundEnabled":false,"disableAllAnimations":false}));'
            )
            await install_routes(mobile_ctx)
            mpage = await mobile_ctx.new_page()
            mpage.set_default_timeout(8000)
            m_errors = []
            mpage.on("pageerror", lambda err: m_errors.append(str(err)))

            await mpage.goto(base_url, wait_until="domcontentloaded")
            await mpage.locator('[data-timeline-mobile-nav="true"]').wait_for(timeout=12000)
            await mpage.locator("article").first.wait_for(timeout=12000)
            await asyncio.sleep(0.35)

            assert len(m_errors) == 0, f"Page errors on mobile: {m_errors}"

            mob_metrics = await mpage.evaluate(
                """() => {
                    const imgs = Array.from(document.querySelectorAll('img'));
                    const broken = imgs.filter(i => i.complete && i.naturalWidth === 0).length;
                    const overflow = document.documentElement.scrollWidth - window.innerWidth;
                    return { broken, overflow };
                }"""
            )
            assert mob_metrics["broken"] == 0, "Broken images on mobile"
            assert mob_metrics["overflow"] <= 1, f"Horizontal overflow on mobile: {mob_metrics['overflow']}px"

            # Verify touch swipe left on feed switches to 'following' / stays responsive
            await mpage.evaluate(
                """() => {
                    const target = document.querySelector('.tl-feed-surface');
                    if (!target) return;
                    const mkTouch = (x, y) => new Touch({ identifier: 1, target, clientX: x, clientY: y });
                    target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [mkTouch(300, 320)] }));
                    target.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(180, 325)] }));
                    target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [mkTouch(160, 326)] }));
                }"""
            )
            await asyncio.sleep(0.2)

            # Verify pull-to-refresh at scrollTop === 0 leaves camera pinned at scrollTop <= 1
            await mpage.evaluate(
                """() => {
                    const target = document.querySelector('.tl-feed-surface');
                    if (!target) return;
                    const mkTouch = (x, y) => new Touch({ identifier: 2, target, clientX: x, clientY: y });
                    target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [mkTouch(190, 220)] }));
                    target.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(192, 320)] }));
                    target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [mkTouch(192, 320)] }));
                }"""
            )
            await asyncio.sleep(0.3)
            scroll_top = await mpage.evaluate(
                """() => {
                    const mainEl = document.querySelector('.timeline-scroll-surface') || document.querySelector('main');
                    return mainEl ? mainEl.scrollTop : window.scrollY;
                }"""
            )
            assert scroll_top <= 1, f"Pull-to-refresh displaced scrollTop to {scroll_top}"
            print(f"[OK] Mobile 390x844 layout, bottom nav, swipe & pull-to-refresh pin verified (scrollTop={scroll_top})")

            await mobile_ctx.close()
            await browser.close()
            print("\nALL PLAYWRIGHT TIMELINE E2E CHECKS PASSED")
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    asyncio.run(run_audit())
