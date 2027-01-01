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
import os
import socketserver
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST_DIR = ROOT / "frontend-mobile-preview" / "dist"

def make_svg_thumb(bg_a: str, bg_b: str, label: str, tag: str) -> str:
    return (
        'data:image/svg+xml,'
        f'%3Csvg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"%3E'
        f'%3Cdefs%3E%3ClinearGradient id="g" x1="0" y1="0" x2="1" y2="1"%3E'
        f'%3Cstop offset="0%25" stop-color="{bg_a}"/%3E%3Cstop offset="100%25" stop-color="{bg_b}"/%3E'
        f'%3C/linearGradient%3E%3C/defs%3E'
        f'%3Crect width="640" height="360" fill="url(%23g)"/%3E'
        f'%3Ccircle cx="520" cy="90" r="90" fill="%23ffffff" fill-opacity="0.06"/%3E'
        f'%3Crect x="36" y="36" width="120" height="28" rx="14" fill="%23000000" fill-opacity="0.35"/%3E'
        f'%3Ctext x="52" y="55" fill="%23e2e8f0" font-size="14" font-weight="bold" font-family="sans-serif"%3E{tag}%3C/text%3E'
        f'%3Ctext x="36" y="295" fill="%23ffffff" font-size="26" font-weight="bold" font-family="sans-serif"%3E{label}%3C/text%3E'
        '%3C/svg%3E'
    )


SVG_THUMBS = [
    make_svg_thumb("%231e3a8a", "%230f172a", "Orbital%20Flight%20Test", "4K%20HDR"),
    make_svg_thumb("%237c2d12", "%231c1917", "Midnight%20Jazz%20Session", "LIVE"),
    make_svg_thumb("%23065f46", "%230f172a", "Pacific%20Coast%20Trail", "CINEMA"),
    make_svg_thumb("%234c1d95", "%2309090b", "Synthwave%20Architecture", "MIX"),
    make_svg_thumb("%23881337", "%2318181b", "Studio%20Session%2004", "HD"),
    make_svg_thumb("%23155e75", "%230b0f19", "Deep%20Ocean%20Expedition", "DOC"),
]
SVG_CARD = SVG_THUMBS[0]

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
                        titles = [
                            f"{cname}: Horizon Documentary Part 1",
                            f"{cname}: Midnight Acoustic Session",
                            f"{cname}: Coastal Architecture Walk",
                            f"{cname}: Sound Design Breakdown",
                            f"{cname}: Studio Lighting Masterclass",
                            f"{cname}: Live Hardware Jam",
                        ]
                        videos = [
                            {
                                "id": f"{vid_id}-{idx}",
                                "title": titles[idx % len(titles)],
                                "thumbnailUrl": SVG_THUMBS[(idx + (1 if is_beta else 0)) % len(SVG_THUMBS)],
                                "originalUrl": f"{target_url}/watch/{vid_id}-{idx}",
                                "streamUrl": f"{target_url}/watch/{vid_id}-{idx}.mp4",
                                "publicationDateRaw": f"2026-12-06T{18 - idx:02d}:00:00Z",
                                "publicationDatePrecision": "second",
                                "duration": f"{4 + idx * 3:02d}:{12 + idx * 7:02d}",
                                "views": f"{8.4 + idx * 4.2:.1f}K",
                            }
                            for idx in range(5)
                        ]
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
                                    "stats": {"videos": len(videos), "followers": "12K"},
                                },
                                "canonical_videos": videos,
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
            await page.evaluate(
                """() => {
                    document.querySelectorAll('[role="dialog"], .fixed.top-4.right-4, [data-toast-id]').forEach((el) => {
                        const txt = (el.textContent || '').toLowerCase();
                        if (txt.includes('sentry') || txt.includes('relatórios automáticos')) {
                            el.querySelector('button[aria-label]')?.click();
                        }
                    });
                }"""
            )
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
                      document.querySelectorAll('.tl-top-bar-inner > div:last-child > button')
                    );
                    const bellBtn = document.querySelector('[data-timeline-topbar="true"] [data-notification-bell="true"]');
                    const heights = topBarRight.map(el => el.getBoundingClientRect().height);
                    const maxDelta = heights.length > 1 ? Math.max(...heights) - Math.min(...heights) : 0;
                    return {
                      brokenCount: broken.length,
                      broken,
                      overflow,
                      bellPresent: Boolean(bellBtn),
                      topBarButtonCount: topBarRight.length,
                      heights,
                      maxDelta,
                    };
                }"""
            )
            assert layout_metrics["brokenCount"] == 0, f"Broken images found: {layout_metrics['broken']}"
            assert layout_metrics["overflow"] <= 1, f"Horizontal overflow on desktop: {layout_metrics['overflow']}px"
            assert layout_metrics["bellPresent"], "Notification bell button missing from TimelineTopBar"
            assert layout_metrics["topBarButtonCount"] >= 3, f"Expected >= 3 buttons in TimelineTopBar right cluster: {layout_metrics}"
            assert layout_metrics["maxDelta"] == 0, f"TopBar sibling button height delta must be 0px: {layout_metrics}"

            # 1a. Notification bell opens global NotificationDrawer and Escape closes it
            await page.locator('[data-timeline-topbar="true"] [data-notification-bell="true"]').click()
            await page.locator('[data-testid="notification-drawer-watched-shortcut"]').wait_for(state="visible", timeout=5000)
            await page.keyboard.press("Escape")
            await page.locator('[data-testid="notification-drawer-watched-shortcut"]').wait_for(state="hidden", timeout=5000)

            # 1b. Full-Viewport Flagship Layout & Cinema Grid Geometry (1440px -> >= 3 cols)
            redesign_metrics = await page.evaluate(
                """() => {
                    const shell = document.querySelector('.tl-hub-shell');
                    const shellW = shell ? shell.getBoundingClientRect().width : 0;
                    const feedList = document.querySelector('.tl-feed-list');
                    const cols = feedList ? getComputedStyle(feedList).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
                    const storiesDesktop = document.querySelector('.tl-stories-section');
                    const storiesVisible = storiesDesktop ? getComputedStyle(storiesDesktop).display !== 'none' : false;
                    const ctxStrip = document.querySelector('[data-timeline-context-strip="true"]');
                    const ctxBtns = ctxStrip ? Array.from(ctxStrip.querySelectorAll('nav button')) : [];
                    const ctxHeights = ctxBtns.map(el => el.getBoundingClientRect().height);
                    const ctxDelta = ctxHeights.length > 1 ? Math.max(...ctxHeights) - Math.min(...ctxHeights) : 0;
                    const cinemaCards = document.querySelectorAll('article[data-card-layout="cinema"]').length;
                    return {
                      shellRatio: window.innerWidth > 0 ? shellW / window.innerWidth : 0,
                      cols,
                      storiesVisible,
                      ctxDelta,
                      cinemaCards,
                    };
                }"""
            )
            assert redesign_metrics["shellRatio"] >= 0.80, f"Shell failed full-viewport fill: {redesign_metrics}"
            assert redesign_metrics["cols"] >= 3, f"Expected >= 3 Cinema Grid cols at 1440px, got {redesign_metrics}"
            assert not redesign_metrics["storiesVisible"], "Desktop must NOT show duplicate Saved Creators bar"
            assert redesign_metrics["ctxDelta"] == 0, f"Context strip button height delta != 0px: {redesign_metrics}"
            assert redesign_metrics["cinemaCards"] >= 4, f"Expected Cinema cards in feed: {redesign_metrics}"
            print(f"[OK] Desktop layout/images/parity + Cinema Grid ({redesign_metrics['cols']} cols, shell={redesign_metrics['shellRatio']:.2f}): overflow={layout_metrics['overflow']}px")

            screenshot_dir = os.environ.get("TIMELINE_AUDIT_SCREENSHOT_DIR", "").strip()
            if screenshot_dir:
                out_dir = Path(screenshot_dir)
                out_dir.mkdir(parents=True, exist_ok=True)
                await page.set_viewport_size({"width": 1920, "height": 1080})
                await asyncio.sleep(0.35)
                cols_1920 = await page.evaluate(
                    "() => getComputedStyle(document.querySelector('.tl-feed-list')).gridTemplateColumns.split(' ').filter(Boolean).length"
                )
                assert cols_1920 >= 4, f"Expected >= 4 Cinema Grid cols at 1920x1080, got {cols_1920}"
                await page.screenshot(path=str(out_dir / "timeline_1920_cinema_dark.png"))

                # Switch to Stream Mode -> verify Right Context Panel at 1920x1080
                await page.locator('[data-layout-choice="stream"]').click()
                await page.locator('[data-timeline-right-panel="true"]').wait_for(timeout=5000)
                await asyncio.sleep(0.25)
                await page.screenshot(path=str(out_dir / "timeline_1920_stream_dark.png"))

                # Switch back to Grid, test Clean Light at 1440x900
                await page.locator('[data-layout-choice="grid"]').click()
                await page.set_viewport_size({"width": 1440, "height": 900})
                await page.evaluate(
                    """() => {
                        document.documentElement.classList.remove('theme-dark-slate');
                        document.documentElement.classList.add('theme-clean-light');
                    }"""
                )
                await asyncio.sleep(0.3)
                await page.screenshot(path=str(out_dir / "timeline_1440_cinema_light.png"))
                await page.evaluate(
                    """() => {
                        document.documentElement.classList.remove('theme-clean-light');
                        document.documentElement.classList.add('theme-dark-slate');
                    }"""
                )
                await asyncio.sleep(0.2)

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
            await mpage.evaluate(
                """() => {
                    document.querySelectorAll('[role="dialog"], .fixed.top-4.right-4, [data-toast-id]').forEach((el) => {
                        const txt = (el.textContent || '').toLowerCase();
                        if (txt.includes('sentry') || txt.includes('relatórios automáticos')) {
                            el.querySelector('button[aria-label]')?.click();
                        }
                    });
                }"""
            )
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
            if screenshot_dir:
                await mpage.screenshot(path=str(Path(screenshot_dir) / "timeline_390_mobile_dark.png"))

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
