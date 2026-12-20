/**
 * Unit tests for Phase 4 (U1): Music Hub navigation (19 screens, p <-> provider, cold link sanitization)
 * and adaptive shell integration (Sidebar, App, MiniTaskDock, index.html, CSS container queries).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const NAV_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicNavigation.ts');
const CSS_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'music', 'music-hub.css');
const HTML_PATH = path.join(ROOT, 'frontend-mobile-preview', 'index.html');
const SIDEBAR_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'layout', 'Sidebar.tsx');
const DOCK_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'layout', 'MiniTaskDock.tsx');
const TOAST_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'layout', 'NotificationToastStack.tsx');
const APP_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'App.tsx');

const navSrc = fs.readFileSync(NAV_PATH, 'utf8');
const cssSrc = fs.readFileSync(CSS_PATH, 'utf8');
const htmlSrc = fs.readFileSync(HTML_PATH, 'utf8');
const sidebarSrc = fs.readFileSync(SIDEBAR_PATH, 'utf8');
const dockSrc = fs.readFileSync(DOCK_PATH, 'utf8');
const toastSrc = fs.readFileSync(TOAST_PATH, 'utf8');
const appSrc = fs.readFileSync(APP_PATH, 'utf8');

// 1. All 19 screens present in ALLOWED_MUSIC_SCREENS
const screens = [
  'home', 'explore', 'mood', 'search', 'collection',
  'artist', 'album', 'playlist', 'library', 'imports',
  'podcast', 'episode', 'audiobook', 'presave',
  'profile', 'history', 'recap', 'preferences', 'jam',
];
for (const s of screens) {
  assert.ok(navSrc.includes(`'${s}'`), `Missing screen in musicNavigation.ts: ${s}`);
}
assert.ok(navSrc.includes("params.set('p', route.provider)"), 'Must serialize provider as query param p');
assert.ok(navSrc.includes('export function sanitizeColdMusicRoute'), 'Missing cold route sanitizer');

// 2. Keep standalone launch, zoom, and translucent iOS status bar (commit 021bdd41)
assert.ok(htmlSrc.includes('viewport-fit=cover'), 'index.html must use viewport-fit=cover');
assert.ok(!htmlSrc.includes('user-scalable=no'), 'index.html must allow WCAG 200% zoom');
assert.ok(htmlSrc.includes('name="apple-mobile-web-app-capable" content="yes"'), 'index.html must support standalone iOS launch');
assert.ok(htmlSrc.includes('name="apple-mobile-web-app-status-bar-style" content="black-translucent"'), 'index.html must use black-translucent status bar for standalone iOS');

// 3. Sidebar moved music-lab into t.profileHub without LAB badge
const profileHubIdx = sidebarSrc.indexOf('title: t.profileHub');
const libraryIdx = sidebarSrc.indexOf('title: t.libraryExplorer');
const musicLabIdx = sidebarSrc.indexOf("id: 'music-lab'");
assert.ok(musicLabIdx > profileHubIdx && musicLabIdx < libraryIdx, 'music-lab must live inside Profile Hub section');
assert.ok(!sidebarSrc.includes("badge: 'LAB'"), 'music-lab must not show LAB badge');
assert.ok(sidebarSrc.includes('h-[100dvh]'), 'Desktop sidebar must use h-[100dvh]');
assert.ok(sidebarSrc.includes('pt-[var(--safe-top-compact,env(safe-area-inset-top,0px))]'), 'Mobile sidebar drawer must apply safe-area padding');

// 4. MiniTaskDock uses --music-bottom-offset on all 3 blocks, NotificationToastStack uses safe-area-inset-top
const offsetMatches = dockSrc.match(/--music-bottom-offset/g) || [];
assert.strictEqual(offsetMatches.length, 3, 'MiniTaskDock must coordinate all 3 blocks via --music-bottom-offset');
assert.ok(toastSrc.includes('env(safe-area-inset-top'), 'NotificationToastStack must respect safe-area-inset-top');

// 5. App.tsx hides TopHeader/TopTabBar in music-lab and guards music-lab hash query
assert.ok(appSrc.includes("currentView !== 'music-lab'"), 'App.tsx must hide TopHeader/TopTabBar in music-lab');
assert.ok(appSrc.includes("currentView === 'music-lab'"), 'App.tsx must preserve music-lab hash query & layout');

// 6. music-hub.css defines Mobile-First container queries + short landscape rail
for (const bp of ['container-name: music-shell', 'min-width: 640px', 'min-width: 960px', 'min-width: 1080px', 'max-height: 480px']) {
  assert.ok(cssSrc.includes(bp), `music-hub.css missing responsive rule: ${bp}`);
}

console.log('PASS: test_music_navigation_unit.cjs (19 screens, PWA viewport, Sidebar, MiniTaskDock, App & CSS verified)');
