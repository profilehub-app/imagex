const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

function setupDomGlobals() {
  const storage = new Map();
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };
  const sessionMem = new Map();
  global.sessionStorage = {
    getItem: (k) => (sessionMem.has(k) ? sessionMem.get(k) : null),
    setItem: (k, v) => sessionMem.set(k, String(v)),
    removeItem: (k) => sessionMem.delete(k),
    clear: () => sessionMem.clear(),
  };
  global.window = global;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.location = { hash: '', pathname: '/', search: '' };
  global.window.history = {
    replaceState: (_state, _title, nextUrl) => {
      if (typeof nextUrl === 'string' && nextUrl.startsWith('#')) {
        global.window.location.hash = nextUrl;
      }
    },
    pushState: (_state, _title, nextUrl) => {
      if (typeof nextUrl === 'string' && nextUrl.startsWith('#')) {
        global.window.location.hash = nextUrl;
      }
    },
  };
  global.document = {
    documentElement: { classList: { add() {}, remove() {} } },
    title: 'IMAGEX',
    fullscreenElement: null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  if (typeof global.navigator === 'undefined') {
    global.navigator = {};
  }
  const handlers = new Map();
  global.navigator.mediaSession = {
    metadata: { title: 'Private Video', artist: 'Secret' },
    playbackState: 'playing',
    setActionHandler: (action, fn) => {
      if (fn == null) handlers.delete(action);
      else handlers.set(action, fn);
    },
    setPositionState: () => {},
    _handlers: handlers,
  };
  global.MediaMetadata = function MediaMetadata(init) {
    return { ...init };
  };
  const deletedDbs = [];
  global.indexedDB = {
    open: () => ({
      onupgradeneeded: null,
      set onsuccess(cb) {
        cb({
          target: {},
        });
      },
      set onerror(_cb) {},
    }),
    deleteDatabase: (name) => {
      deletedDbs.push(name);
      const req = {};
      queueMicrotask(() => {
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    },
    _deletedDbs: deletedDbs,
  };
  if (!global.__origSetTimeout) {
    global.__origSetTimeout = global.setTimeout;
    global.__origSetInterval = global.setInterval;
  }
  global.setTimeout = (...args) => {
    const t = global.__origSetTimeout(...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  global.setInterval = (...args) => {
    const t = global.__origSetInterval(...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
}

function loadTask6Bundle() {
  setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        export { translations } from './src/i18n/translations';
        export { clearAllMediaSessions } from './src/components/video-player/engine/useMediaSession';
        export {
          catalogSnapshot,
          readTimelineCatalog,
          writeTimelineCatalog,
          clearTimelineCatalog,
        } from './src/services/timelineCatalogCache';
        export { useContentSafetyStore } from './src/store/useContentSafetyStore';
        export { runSafeModeTeardown, runSafeModeRehydrate } from './src/services/safeModeTeardown';
        export { useAppStore } from './src/store/useAppStore';
        export { useMiniPlayerStore } from './src/store/useMiniPlayerStore';
        export { usePersistentPlayerStore } from './src/store/usePersistentPlayerStore';
        export { useProfileHubStore } from './src/store/useProfileHubStore';
        export { useProfileDirectoryLibraryStore } from './src/store/useProfileDirectoryLibraryStore';
        export { useProfileHubLibraryStore } from './src/store/useProfileHubLibraryStore';
        export { useProfileTimelineStore } from './src/store/useProfileTimelineStore';
        export { useProfileAvatarStore } from './src/store/useProfileAvatarStore';
        export { useSavedDirectoriesStore } from './src/store/useSavedDirectoriesStore';
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = new Module('content-safety-frontend-unit');
  mod._compile(bundle.outputFiles[0].text, path.join(front, 'content-safety-frontend-unit.cjs'));
  return mod.exports;
}

test('translations pt-BR and en-US have complete non-empty safeMode key parity', () => {
  const fx = loadTask6Bundle();
  const ptSafe = fx.translations['pt-BR'].safeMode;
  const enSafe = fx.translations['en-US'].safeMode;
  assert.ok(ptSafe && typeof ptSafe === 'object', 'pt-BR safeMode translations missing');
  assert.ok(enSafe && typeof enSafe === 'object', 'en-US safeMode translations missing');

  const ptKeys = Object.keys(ptSafe).sort();
  const enKeys = Object.keys(enSafe).sort();
  assert.deepEqual(ptKeys, enKeys, 'safeMode translation keys mismatch between pt-BR and en-US');
  assert.ok(ptKeys.length >= 45, 'expected comprehensive bilingual safeMode translations');
  for (const key of ptKeys) {
    assert.ok(typeof ptSafe[key] === 'string' && ptSafe[key].trim().length > 0, `empty pt-BR.safeMode.${key}`);
    assert.ok(typeof enSafe[key] === 'string' && enSafe[key].trim().length > 0, `empty en-US.safeMode.${key}`);
  }
});

test('clearAllMediaSessions and runSafeModeTeardown wipe active playback, modals, history, tabs, and transient caches cleanly', async () => {
  const fx = loadTask6Bundle();

  // Seed active NSFW/sensitive UI state across stores and storage
  fx.useContentSafetyStore.setState({ enabled: true, hydrated: true, revision: 2 });
  localStorage.setItem('imagex_profile_history_v1', JSON.stringify([{ key: 'p1', url: 'https://portal.example/u1', visitedAt: 1 }]));
  localStorage.setItem('imagex_profile_hub_library_v1', JSON.stringify({ history: [{ id: 'v1' }], liked: [], favorites: [], playlists: [] }));
  localStorage.setItem('imagex_web_scraper_draft', JSON.stringify({ url: 'https://portal.example/v' }));
  localStorage.setItem('imagex_multi_album_state', JSON.stringify({ url: 'https://portal.example/a' }));
  global.window.location.hash = '#/album-detail?id=alb_nsfw_1';

  fx.useMiniPlayerStore.setState({
    activeSession: {
      source: { id: 'vid_n', url: 'https://portal.example/stream.mp4', title: 'Hidden' },
      handoff: { currentTime: 12, duration: 60, isPlaying: true, isMuted: false, playbackRate: 1 },
      sessionKey: 'k1',
      openedAt: Date.now(),
    },
  });
  fx.usePersistentPlayerStore.setState({
    modalSlot: { element: null, source: { id: 'vid_n', url: 'https://portal.example/stream.mp4' } },
    watchSlot: { element: null, source: { id: 'vid_n', url: 'https://portal.example/stream.mp4' } },
    miniSlot: { element: null, sourceId: 'vid_n' },
  });
  fx.useAppStore.setState({
    currentView: 'album-detail',
    activeAlbumId: 'alb_nsfw_1',
    lightboxImage: { id: 'img1', title: 'Hidden Photo', originalUrl: 'https://portal.example/1.jpg' },
    lightboxAlbum: { id: 'alb_nsfw_1', title: 'Hidden', contentSafety: { isNsfw: true, override: 'auto', reason: 'test' } },
    slideshowOpen: true,
    activePlayingVideo: { id: 'vid_n', title: 'Hidden', contentSafety: { isNsfw: true, override: 'auto', reason: 'test' } },
    coPilotOpen: true,
    exportModalOpen: true,
    commandPaletteOpen: true,
    notificationDrawerOpen: true,
    aiChatOpen: true,
    albums: [{ id: 'alb_nsfw_1', title: 'Hidden', contentSafety: { isNsfw: true, override: 'auto', reason: 'test' } }],
    openTabs: [
      { id: 't-home', title: 'Home', viewId: 'home' },
      { id: 't-alb-nsfw', title: 'Album NSFW', viewId: 'album-detail', albumId: 'alb_nsfw_1' },
      { id: 't-ph', title: 'Profile Hub', viewId: 'profile-hub' },
    ],
    notifications: [
      { id: 'n1', type: 'info', title: 'Safe notice', message: 'App updated', timestamp: '12:00', isRead: false },
      { id: 'n2', type: 'info', title: 'Hidden notice', message: 'Saved from portal.example', linkViewId: 'album-detail', linkAlbumId: 'alb_nsfw_1', timestamp: '12:01', isRead: false },
    ],
    aiChatMessages: [
      { id: 'm1', sender: 'user', text: 'Hi', timestamp: '12:00' },
      { id: 'm2', sender: 'agent', text: 'Found', timestamp: '12:01', mediaItems: [{ type: 'album', id: 'alb_nsfw_1', album_id: 'alb_nsfw_1' }] },
    ],
  });

  // Mock fetch cleanly so re-sync calls inside teardown/rehydrate succeed deterministically
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
    if (u.includes('/api/albums/folders')) return { ok: true, status: 200, json: async () => ({ folders: [{ id: 'Geral', name: 'Geral', count: 0 }], total_albums: 0 }) };
    if (u.includes('/api/albums')) return { ok: true, status: 200, json: async () => [] };
    if (u.includes('/api/videos')) return { ok: true, status: 200, json: async () => ({ videos: [], folders: [] }) };
    if (u.includes('/api/trash')) return { ok: true, status: 200, json: async () => ({ items: [], stats: { total_items: 0, photos_count: 0, videos_count: 0, albums_count: 0, total_size_bytes: 0 } }) };
    if (u.includes('/api/jobs')) return { ok: true, status: 200, json: async () => [] };
    if (u.includes('/api/patterns')) return { ok: true, status: 200, json: async () => [] };
    if (u.includes('/api/profile-hub/favorites')) return { ok: true, status: 200, json: async () => ({ favorites: [] }) };
    if (u.includes('/api/profile-hub/library/state')) return { ok: true, status: 200, json: async () => ({ history: [], liked: [], favorites: [], playlists: [] }) };
    if (u.includes('/api/profile-hub/saved-directories')) return { ok: true, status: 200, json: async () => ({ directories: [] }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  await fx.runSafeModeTeardown();

  // MediaSession cleared
  assert.equal(global.navigator.mediaSession.metadata, null);
  assert.equal(global.navigator.mediaSession.playbackState, 'none');

  // Mini-player & persistent player slots dismissed
  assert.equal(fx.useMiniPlayerStore.getState().activeSession, null);
  assert.equal(fx.usePersistentPlayerStore.getState().modalSlot, null);
  assert.equal(fx.usePersistentPlayerStore.getState().watchSlot, null);
  assert.equal(fx.usePersistentPlayerStore.getState().miniSlot, null);

  // App modals closed, album/profile tabs sanitized, URL hash reset off deep link
  const appState = fx.useAppStore.getState();
  assert.equal(appState.lightboxImage, null);
  assert.equal(appState.slideshowOpen, false);
  assert.equal(appState.activePlayingVideo, null);
  assert.equal(appState.coPilotOpen, false);
  assert.equal(appState.exportModalOpen, false);
  assert.equal(appState.commandPaletteOpen, false);
  assert.equal(appState.notificationDrawerOpen, false);
  assert.equal(appState.aiChatOpen, false);
  assert.notEqual(appState.currentView, 'album-detail');
  assert.equal(appState.openTabs.some((t) => t.albumId === 'alb_nsfw_1'), false);
  assert.doesNotMatch(global.window.location.hash, /album-detail/);

  // Transient caches / localStorage sensitive keys scrubbed; IndexedDB catalog wiped
  assert.equal(localStorage.getItem('imagex_profile_history_v1'), null);
  assert.equal(localStorage.getItem('imagex_profile_hub_library_v1'), null);
  assert.equal(localStorage.getItem('imagex_web_scraper_draft'), null);
  assert.equal(localStorage.getItem('imagex_multi_album_state'), null);
  assert.ok(global.indexedDB._deletedDbs.includes('imagex_timeline_catalog'));

  // Timeline catalog read/write disabled while Safe Mode is active
  const snap = fx.catalogSnapshot({ creators: [], posts: [] }, [], {});
  assert.equal(await fx.writeTimelineCatalog(snap), false);
  assert.equal(await fx.readTimelineCatalog(), null);

  // Notifications & AI chat messages sanitized cleanly in-memory
  assert.equal(appState.notifications.some((n) => n.linkAlbumId === 'alb_nsfw_1'), false);
  assert.ok(appState.notifications.some((n) => n.id === 'n1'));
  const cleanedAgentMsg = appState.aiChatMessages.find((m) => m.id === 'm2');
  assert.ok(!cleanedAgentMsg || (cleanedAgentMsg.mediaItems || []).length === 0);
});

test('BroadcastChannel event with enabled=true triggers teardown immediately', async () => {
  const listeners = [];
  global.BroadcastChannel = class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
    }
    postMessage(_msg) {}
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    }
    removeEventListener(type, fn) {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    }
    close() {}
  };

  const fx = loadTask6Bundle();
  fx.useContentSafetyStore.setState({ enabled: false, hydrated: true, revision: 1 });
  fx.useAppStore.setState({ lightboxImage: { id: 'x', title: 'Test', originalUrl: 'https://portal.example/a.jpg' } });

  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/content-safety/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          enabled: true,
          revision: 3,
          startLockedOnBoot: false,
          pinEnabled: false,
          policies: {
            allowRemoteAssetsForSafeOverrides: true,
            mixedContainerDeletePolicy: 'preserve_hidden',
            strictUnratedConnectors: false,
            quickLockShortcutEnabled: true,
            osFileHidingMode: 'hidden_and_system',
          },
          overrideCounts: {},
          osFileHidingSupported: true,
        }),
      };
    }
    if (u.includes('/api/albums') || u.includes('/api/jobs')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    return { ok: true, status: 200, json: async () => ({ items: [], folders: [], directories: [], favorites: [] }) };
  };

  const disconnect = fx.useContentSafetyStore.getState().connectRealtimeSync();
  assert.ok(listeners.length >= 1, 'Expected BroadcastChannel message listener registered');
  await listeners[0]({ data: { type: 'toggled', enabled: true, revision: 3 } });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(fx.useContentSafetyStore.getState().enabled, true);
  assert.equal(fx.useAppStore.getState().lightboxImage, null);
  disconnect();
});

test('App.tsx gates initial render and deep links behind ContentSafety hydration and binds Ctrl+Shift+L', () => {
  const appSrc = fs.readFileSync(path.join(front, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /useContentSafetyStore/);
  assert.match(appSrc, /hydrated/);
  assert.match(appSrc, /connectRealtimeSync/);
  assert.match(appSrc, /quickLockShortcutEnabled/);
  assert.match(appSrc, /ctrlKey\s*\|\|\s*metaKey|e\.ctrlKey\s*\|\|\s*e\.metaKey/);
});

test('Task 7: SafeModeToggleButton & SafeModePinModal exist, satisfy motion-system, theme contrast, i18n, and mount in all 5 views + App.tsx', () => {
  const togglePath = path.join(front, 'src/components/common/SafeModeToggleButton.tsx');
  const pinModalPath = path.join(front, 'src/components/common/SafeModePinModal.tsx');
  assert.ok(fs.existsSync(togglePath), 'SafeModeToggleButton.tsx must exist');
  assert.ok(fs.existsSync(pinModalPath), 'SafeModePinModal.tsx must exist');

  const toggleSrc = fs.readFileSync(togglePath, 'utf8');
  const modalSrc = fs.readFileSync(pinModalPath, 'utf8');

  // Motion architecture compliance (docs/motion-system.md & motionConfig.ts)
  assert.match(toggleSrc, /cute-press/);
  assert.match(toggleSrc, /cute-icon-btn/);
  assert.match(toggleSrc, /cute-tilt-hop/);
  assert.match(toggleSrc, /bookmark-boing/);
  assert.match(toggleSrc, /cute-halo-pulse/);
  assert.match(toggleSrc, /cute-badge-pop/);
  assert.match(toggleSrc, /getSpeedClass/);
  assert.match(toggleSrc, /soundEffects/);
  assert.match(toggleSrc, /disableAllAnimations/);

  assert.match(modalSrc, /ModalPortal/);
  assert.match(modalSrc, /getModalAnimationClass/);
  assert.match(modalSrc, /getSpeedClass/);
  assert.match(modalSrc, /glass-panel-elevated/);
  assert.match(modalSrc, /cute-toast-wiggle/);
  assert.match(modalSrc, /cute-press/);
  assert.match(modalSrc, /soundEffects/);
  assert.match(modalSrc, /disableAllAnimations/);
  assert.match(modalSrc, /retryAfterSeconds|pinCooldownUntil/);
  assert.match(modalSrc, /Escape/);

  // Theme tokens & bilingual translations
  assert.match(toggleSrc, /bg-surface-elevated/);
  assert.match(toggleSrc, /border-border/);
  assert.match(toggleSrc, /translations\[.*\b(?:lang|language)\b.*\]\??\.safeMode/);
  assert.match(modalSrc, /translations\[.*\b(?:lang|language)\b.*\]\??\.safeMode/);

  // Mount points across all 5 headers/bars & App.tsx
  const topHeaderSrc = fs.readFileSync(path.join(front, 'src/components/layout/TopHeader.tsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.join(front, 'src/components/layout/Sidebar.tsx'), 'utf8');
  const tlMobileSrc = fs.readFileSync(path.join(front, 'src/components/profile-hub/timeline/TimelineMobileHeader.tsx'), 'utf8');
  const tlViewSrc = fs.readFileSync(path.join(front, 'src/components/profile-hub/timeline/ProfileTimelineView.tsx'), 'utf8');
  const libViewSrc = fs.readFileSync(path.join(front, 'src/components/profile-hub/library/ProfileHubLibraryView.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(front, 'src/App.tsx'), 'utf8');

  assert.match(topHeaderSrc, /<SafeModeToggleButton\b[^>]*variant="header"/);
  assert.doesNotMatch(sidebarSrc, /<SafeModeToggleButton/);
  assert.match(tlMobileSrc, /<SafeModeToggleButton\b[^>]*variant="mobile"/);
  assert.match(tlViewSrc, /<SafeModeToggleButton\b[^>]*variant="toolbar"/);
  assert.match(libViewSrc, /<SafeModeToggleButton\b[^>]*variant="mobile"/);
  assert.match(libViewSrc, /<SafeModeToggleButton\b[^>]*variant="toolbar"/);
  assert.match(appSrc, /<SafeModePinModal\s*\/>/);
});

test('Task 7: SafeModeToggleButton and SafeModePinModal render cleanly via React SSR in pt-BR/en-US and respect disableAllAnimations', () => {
  setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { SafeModeToggleButton, SafeModeToggleView } from './src/components/common/SafeModeToggleButton';
        import { SafeModePinDialogContent } from './src/components/common/SafeModePinModal';
        export { React, renderToStaticMarkup, SafeModeToggleButton, SafeModeToggleView, SafeModePinDialogContent };
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__dirname', '__filename', bundle.outputFiles[0].text);
  fn(Module.createRequire(path.join(front, 'package.json')), mod, mod.exports, front, path.join(front, 'task7.tsx'));
  const fx = mod.exports;

  // Store-backed default toggle renders cleanly
  const defaultHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeToggleButton, { variant: 'header' }));
  assert.match(defaultHtml, /data-safe-mode-toggle="true"/);

  // Presentational trigger variants respect pt-BR / en-US and disableAllAnimations
  const htmlLockedPt = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeToggleView, {
    variant: 'header',
    enabled: true,
    pinEnabled: true,
    lang: 'pt-BR',
    disableAllAnimations: false,
    confirmAnim: 'locked',
    onClick: () => {},
  }));
  assert.match(htmlLockedPt, /Modo Seguro ON/);
  assert.match(htmlLockedPt, /Modo Seguro ativo/);
  assert.match(htmlLockedPt, /lucide-lock/);
  assert.match(htmlLockedPt, /cute-tilt-hop/);
  assert.match(htmlLockedPt, /bookmark-boing/);
  assert.match(htmlLockedPt, /cute-halo-pulse/);

  const htmlMobilePt = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeToggleView, {
    variant: 'mobile',
    enabled: true,
    pinEnabled: false,
    lang: 'pt-BR',
    disableAllAnimations: false,
    onClick: () => {},
  }));
  assert.match(htmlMobilePt, /data-safe-mode-enabled="true"/);
  assert.match(htmlMobilePt, /cute-icon-btn/);
  assert.match(htmlMobilePt, /cute-badge-pop/);

  const htmlUnlockedEnNoAnim = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeToggleView, {
    variant: 'sidebar',
    compact: false,
    enabled: false,
    pinEnabled: false,
    lang: 'en-US',
    disableAllAnimations: true,
    onClick: () => {},
  }));
  assert.match(htmlUnlockedEnNoAnim, /Safe Mode OFF/);
  assert.doesNotMatch(htmlUnlockedEnNoAnim, /cute-tilt-hop|cute-press|cute-row-btn|cute-badge-pop|bookmark-boing|cute-halo-pulse/);

  const pinDialogPt = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModePinDialogContent, {
    purpose: 'unlock',
    lang: 'pt-BR',
    disableAllAnimations: false,
    modalAnimation: 'scale',
    animationSpeed: 'normal',
    currentPin: '',
    newPin: '',
    confirmPin: '',
    onCurrentPinChange: () => {},
    onNewPinChange: () => {},
    onConfirmPinChange: () => {},
    displayedError: 'PIN incorreto. Tente novamente.',
    errorKey: 1,
    submitting: false,
    cooldownSeconds: 0,
    onCancel: () => {},
    onSubmit: () => {},
  }));
  assert.match(pinDialogPt, /Desbloquear Modo Seguro/);
  assert.match(pinDialogPt, /cute-toast-wiggle/);
  assert.match(pinDialogPt, /glass-panel-elevated/);
  assert.match(pinDialogPt, /animate-modal-scale/);
});

test('Task 8: SafeModeSettingsSection satisfies policies, lock-gating, motion-system, i18n, and mounts in SettingsView.tsx', () => {
  const sectionPath = path.join(front, 'src/components/settings/SafeModeSettingsSection.tsx');
  assert.ok(fs.existsSync(sectionPath), 'SafeModeSettingsSection.tsx must exist');

  const sectionSrc = fs.readFileSync(sectionPath, 'utf8');
  const settingsViewSrc = fs.readFileSync(path.join(front, 'src/components/views/SettingsView.tsx'), 'utf8');

  // All 5 configurable policies + startLockedOnBoot
  assert.match(sectionSrc, /startLockedOnBoot/);
  assert.match(sectionSrc, /allowRemoteAssetsForSafeOverrides/);
  assert.match(sectionSrc, /mixedContainerDeletePolicy/);
  assert.match(sectionSrc, /strictUnratedConnectors/);
  assert.match(sectionSrc, /quickLockShortcutEnabled/);
  assert.match(sectionSrc, /osFileHidingMode/);
  assert.match(sectionSrc, /osFileHidingSupported/);

  // Motion system + theme tokens + i18n
  assert.match(sectionSrc, /cute-press/);
  assert.match(sectionSrc, /cute-card-lift/);
  assert.match(sectionSrc, /cute-tilt-hop/);
  assert.match(sectionSrc, /cute-badge-pop/);
  assert.match(sectionSrc, /bookmark-boing/);
  assert.match(sectionSrc, /cute-halo-pulse/);
  assert.match(sectionSrc, /getViewTransitionClass/);
  assert.match(sectionSrc, /getSpeedClass/);
  assert.match(sectionSrc, /soundEffects/);
  assert.match(sectionSrc, /disableAllAnimations/);
  assert.match(sectionSrc, /glass-panel/);
  assert.match(sectionSrc, /translations\[.*\b(?:lang|language)\b.*\]\??\.safeMode/);

  // Mounted in SettingsView.tsx
  assert.match(settingsViewSrc, /<SafeModeSettingsSection\s*\/>/);
});

test('Task 8: SafeModeSettingsPanel hides Override Manager while locked, respects osFileHidingSupported, and renders unlocked tabs cleanly', () => {
  setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { SafeModeSettingsPanel } from './src/components/settings/SafeModeSettingsSection';
        export { React, renderToStaticMarkup, SafeModeSettingsPanel };
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__dirname', '__filename', bundle.outputFiles[0].text);
  fn(Module.createRequire(path.join(front, 'package.json')), mod, mod.exports, front, path.join(front, 'task8.tsx'));
  const fx = mod.exports;

  const basePolicies = {
    allowRemoteAssetsForSafeOverrides: true,
    mixedContainerDeletePolicy: 'preserve_hidden',
    strictUnratedConnectors: false,
    quickLockShortcutEnabled: true,
    osFileHidingMode: 'hidden_and_system',
  };

  // While Safe Mode is locked + non-Windows host + policies expanded: no override entries leak, OS notice visible
  const htmlLocked = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeSettingsPanel, {
    enabled: true,
    pinEnabled: true,
    startLockedOnBoot: true,
    policies: basePolicies,
    osFileHidingSupported: false,
    overrides: {
      sources: {},
      domains: { 'secret.example': 'nsfw' },
      creators: {},
      albumFolders: {},
      videoFolders: {},
      playlists: {},
      albums: { 'alb_secret_99': 'nsfw' },
      videos: {},
      directories: {},
    },
    learnedDomains: { 'secret.example': { reason: 'heuristics', hits: 3, updatedAt: 1 } },
    lang: 'en-US',
    disableAllAnimations: false,
    policiesOpen: true,
    activeTab: 'albums',
    onToggleSafeMode: () => {},
    onToggleStartLocked: () => {},
    onOpenPinAction: () => {},
    onUpdatePolicy: () => {},
    onTogglePoliciesOpen: () => {},
    onSelectTab: () => {},
    onSetOverride: () => {},
    onDeleteLearnedDomain: () => {},
  }));
  assert.match(htmlLocked, /Unlock Safe Mode to inspect and manage manual overrides/);
  assert.doesNotMatch(htmlLocked, /alb_secret_99/);
  assert.doesNotMatch(htmlLocked, /secret\.example/);
  assert.match(htmlLocked, /only supported on Windows, Linux, and Android/);

  // While Safe Mode is unlocked on Windows: Override Manager & Detected Sites visible with row actions
  const htmlUnlocked = fx.renderToStaticMarkup(fx.React.createElement(fx.SafeModeSettingsPanel, {
    enabled: false,
    pinEnabled: false,
    startLockedOnBoot: false,
    policies: basePolicies,
    osFileHidingSupported: true,
    overrides: {
      sources: {},
      domains: { 'portal.example': 'nsfw' },
      creators: {},
      albumFolders: {},
      videoFolders: {},
      playlists: {},
      albums: { 'alb_vis_1': 'sfw' },
      videos: {},
      directories: {},
    },
    learnedDomains: { 'portal.example': { reason: 'keywords', hits: 2, updatedAt: 1 } },
    lang: 'pt-BR',
    disableAllAnimations: false,
    policiesOpen: true,
    activeTab: 'albums',
    onToggleSafeMode: () => {},
    onToggleStartLocked: () => {},
    onOpenPinAction: () => {},
    onUpdatePolicy: () => {},
    onTogglePoliciesOpen: () => {},
    onSelectTab: () => {},
    onSetOverride: () => {},
    onDeleteLearnedDomain: () => {},
  }));
  assert.match(htmlUnlocked, /alb_vis_1/);
  assert.match(htmlUnlocked, /cute-card-lift/);
  assert.match(htmlUnlocked, /cute-badge-pop/);
  assert.match(htmlUnlocked, /Voltar para Automático/);
});

test('Task 9: ContentSafetyMenuItem & ContentSafetyBadge follow lock-gating, motion-system, i18n, and wire across all views', () => {
  const menuPath = path.join(front, 'src/components/common/ContentSafetyMenuItem.tsx');
  assert.ok(fs.existsSync(menuPath), 'ContentSafetyMenuItem.tsx must exist');

  const menuSrc = fs.readFileSync(menuPath, 'utf8');
  assert.match(menuSrc, /cute-press/);
  assert.match(menuSrc, /cute-icon-btn/);
  assert.match(menuSrc, /cute-tilt-hop/);
  assert.match(menuSrc, /cute-badge-pop/);
  assert.match(menuSrc, /bookmark-boing/);
  assert.match(menuSrc, /cute-halo-pulse/);
  assert.match(menuSrc, /getSpeedClass/);
  assert.match(menuSrc, /soundEffects/);
  assert.match(menuSrc, /disableAllAnimations/);
  assert.match(menuSrc, /translations\[.*\b(?:lang|language)\b.*\]\??\.safeMode/);

  const expectedWired = [
    'src/components/views/GalleryView.tsx',
    'src/components/views/AlbumDetailView.tsx',
    'src/components/views/VideosView.tsx',
    'src/components/common/VideoPlayerModal.tsx',
    'src/components/profile-hub/library/ProfileHubLibraryView.tsx',
    'src/components/profile-hub/timeline/AdaptiveProfileHeader.tsx',
    'src/components/profile-hub/timeline/TimelineSourcesSheet.tsx',
    'src/components/profile-hub/ProfileHeader.tsx',
    'src/components/profile-hub/QuickProfileFavorites.tsx',
    'src/components/profile-hub/SavedDirectories.tsx',
  ];
  for (const rel of expectedWired) {
    const src = fs.readFileSync(path.join(front, rel), 'utf8');
    assert.match(src, /ContentSafetyMenuItem/, `Expected ${rel} to wire ContentSafetyMenuItem`);
  }

  // TimelineSourcesSheet wires both integrated sources ('sources') and saved creators ('creators')
  const sourcesSheetSrc = fs.readFileSync(path.join(front, 'src/components/profile-hub/timeline/TimelineSourcesSheet.tsx'), 'utf8');
  assert.match(sourcesSheetSrc, /entityType=["']sources["']/);
  assert.match(sourcesSheetSrc, /entityType=["']creators["']/);

  // GalleryView wires albums and delegates albumFolders UI to GalleryFolderMegaMenu
  const gallerySrc = fs.readFileSync(path.join(front, 'src/components/views/GalleryView.tsx'), 'utf8');
  assert.match(gallerySrc, /GalleryFolderMegaMenu/);
  assert.match(gallerySrc, /entityType=["']albums["']/);
  const galleryFolderMenuSrc = fs.readFileSync(
    path.join(front, 'src/components/views/GalleryFolderMegaMenu.tsx'),
    'utf8',
  );
  assert.match(galleryFolderMenuSrc, /ContentSafetyBadge/);
  assert.match(galleryFolderMenuSrc, /ContentSafetyMenuItem/);
  assert.match(galleryFolderMenuSrc, /entityType=["']albumFolders["']/);

  // VideosView wires both folders ('videoFolders') and videos ('videos') + clears inline playing videos on lock
  const videosSrc = fs.readFileSync(path.join(front, 'src/components/views/VideosView.tsx'), 'utf8');
  assert.match(videosSrc, /entityType=["']videoFolders["']/);
  assert.match(videosSrc, /entityType=["']videos["']/);
  assert.match(videosSrc, /useContentSafetyStore/);

  // Subtle UI leak hardening & default folder fallback checks
  const fallbackUsers = [
    'src/components/common/FolderSelectModal.tsx',
    'src/components/views/ExtractorView.tsx',
    'src/components/views/WebVideoScraperView.tsx',
  ];
  for (const rel of fallbackUsers) {
    const src = fs.readFileSync(path.join(front, rel), 'utf8');
    assert.match(src, /resolveSafeDefaultFolder/, `Expected ${rel} to use resolveSafeDefaultFolder`);
  }

  const leakGuarded = [
    'src/components/common/CommandPalette.tsx',
    'src/components/views/HomeView.tsx',
    'src/components/views/ShortsView.tsx',
    'src/components/views/TrashView.tsx',
    'src/components/views/DuplicatesView.tsx',
    'src/components/layout/MiniTaskDock.tsx',
    'src/components/layout/NotificationDrawer.tsx',
    'src/components/layout/AiChatDrawer.tsx',
  ];
  for (const rel of leakGuarded) {
    const src = fs.readFileSync(path.join(front, rel), 'utf8');
    assert.match(src, /useContentSafetyStore/, `Expected ${rel} to observe useContentSafetyStore for Safe Mode hardening`);
  }

  // Connector session cache & extension bridge checks
  const rootDir = path.resolve(front, '..');
  const readXSrc = fs.readFileSync(path.join(rootDir, 'chrome-x-connector/read-x.js'), 'utf8');
  const workerSrc = fs.readFileSync(path.join(rootDir, 'chrome-x-connector/worker.js'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(front, 'src/services/connectorSessionCache.ts'), 'utf8');
  const liveXSrc = fs.readFileSync(path.join(front, 'src/services/liveXConnector.ts'), 'utf8');
  const teardownSrc = fs.readFileSync(path.join(front, 'src/services/safeModeTeardown.ts'), 'utf8');

  assert.match(readXSrc, /isSensitive:\s*Boolean\(sensitive\)/);
  assert.match(readXSrc, /isSensitive:\s*profileSensitive/);
  assert.match(workerSrc, /CLEAR_SAFE_MODE_CACHE/);
  assert.match(bridgeSrc, /CLEAR_SAFE_MODE_CACHE/);
  assert.match(liveXSrc, /configureConnectorSessionCache/);
  assert.match(teardownSrc, /clearConnectorSessionCache/);
});

test('Task 9: ContentSafetyMenuView and ContentSafetyBadge enforce lock-only Mark NSFW vs unlocked Safe/Auto actions', () => {
  setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { ContentSafetyMenuView, ContentSafetyBadgeView } from './src/components/common/ContentSafetyMenuItem';
        export { React, renderToStaticMarkup, ContentSafetyMenuView, ContentSafetyBadgeView };
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__dirname', '__filename', bundle.outputFiles[0].text);
  fn(Module.createRequire(path.join(front, 'package.json')), mod, mod.exports, front, path.join(front, 'task9.tsx'));
  const fx = mod.exports;

  // When Safe Mode is ON: ONLY "Mark as NSFW" is allowed/shown; badge NEVER renders
  const lockedHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.ContentSafetyMenuView, {
    safeModeEnabled: true,
    safetyMeta: { isNsfw: false, override: 'auto', reason: 'auto' },
    variant: 'menu',
    lang: 'en-US',
    disableAllAnimations: false,
    onSelectOverride: () => {},
  }));
  assert.match(lockedHtml, /Mark as NSFW/);
  assert.doesNotMatch(lockedHtml, /Mark as Safe|Reset to Auto/);

  const lockedBadgeHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.ContentSafetyBadgeView, {
    safeModeEnabled: true,
    safetyMeta: { isNsfw: true, override: 'nsfw', reason: 'test' },
    lang: 'en-US',
    disableAllAnimations: false,
  }));
  assert.equal(lockedBadgeHtml, '');

  // When Safe Mode is OFF and item is manual/auto NSFW: Mark as Safe & Reset to Auto appear + Badge pops
  const unlockedNsfwHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.ContentSafetyMenuView, {
    safeModeEnabled: false,
    safetyMeta: { isNsfw: true, override: 'nsfw', reason: 'manual' },
    variant: 'menu',
    lang: 'pt-BR',
    disableAllAnimations: false,
    onSelectOverride: () => {},
  }));
  assert.match(unlockedNsfwHtml, /Marcar como Seguro \(SFW\)/);
  assert.match(unlockedNsfwHtml, /Voltar para Automático/);

  const unlockedBadgeHtml = fx.renderToStaticMarkup(fx.React.createElement(fx.ContentSafetyBadgeView, {
    safeModeEnabled: false,
    safetyMeta: { isNsfw: true, override: 'nsfw', reason: 'manual' },
    lang: 'pt-BR',
    disableAllAnimations: false,
  }));
  assert.match(unlockedBadgeHtml, /NSFW/);
  assert.match(unlockedBadgeHtml, /cute-badge-pop/);
});

test('Safe Mode visual fixes: full-width accordion avoids hover clip and uses Clean Light compatible surface classes', () => {
  const indexCss = fs.readFileSync(path.join(front, 'src/index.css'), 'utf8');
  const sectionSrc = fs.readFileSync(path.join(front, 'src/components/settings/SafeModeSettingsSection.tsx'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(front, 'src/components/common/SafeModePinModal.tsx'), 'utf8');
  const toggleSrc = fs.readFileSync(path.join(front, 'src/components/common/SafeModeToggleButton.tsx'), 'utf8');
  const menuSrc = fs.readFileSync(path.join(front, 'src/components/common/ContentSafetyMenuItem.tsx'), 'utf8');

  // CSS rules for wide tactile rows, theme-aware border-focus backlight, and Clean Light / dark surface contrast
  assert.match(indexCss, /\.cute-row-btn:not\(:disabled\):hover[\s\S]{0,180}scale:\s*1\.012[\s\S]{0,180}--border-focus/);
  assert.match(indexCss, /\.safe-focus-border:hover[\s\S]{0,120}--border-focus/);
  assert.match(indexCss, /\.cute-chevron-hop/);
  assert.match(indexCss, /\.safe-surface-panel/);
  assert.match(indexCss, /\.safe-surface-card/);
  assert.match(indexCss, /\.safe-surface-modal/);
  assert.match(indexCss, /\.safe-toggle-locked/);
  assert.match(indexCss, /\.theme-clean-light\s+\.safe-status-badge-locked/);

  // Full-width Advanced Policies trigger uses single border without ghost outer frame on hover, rowBtnCls/headerRowCls, chevronHopCls, shrink-0 icon
  const accordionMatch = sectionSrc.match(/Collapsible Advanced Safe Mode Policies[\s\S]*?<\/button>/);
  assert.ok(accordionMatch, 'Expected policies accordion block');
  assert.doesNotMatch(accordionMatch[0], /overflow-hidden/);
  assert.match(accordionMatch[0], /rowBtnCls/);
  assert.match(accordionMatch[0], /headerRowCls/);
  assert.doesNotMatch(accordionMatch[0], /iconBtnCls/);
  assert.match(accordionMatch[0], /chevronHopCls/);
  assert.match(accordionMatch[0], /shrink-0[\s\S]{0,80}SlidersHorizontal/);

  // Safe Mode components must not use Tailwind /opacity modifiers on hex surface vars
  for (const src of [sectionSrc, modalSrc, toggleSrc, menuSrc]) {
    assert.doesNotMatch(src, /\bbg-surface(?:-elevated)?\/\d+\b/);
  }
  assert.match(sectionSrc, /safe-surface-panel/);
  assert.match(sectionSrc, /safe-surface-card/);
  assert.match(modalSrc, /safe-surface-modal/);
  assert.match(toggleSrc, /safe-toggle-locked/);
});

test('Offline NSFW stays accessible when Safe Mode is ON and manual All/SFW/NSFW filter works across views', () => {
  const fx = loadTask6Bundle();

  // Bilingual i18n parity for new safety filter keys
  for (const section of ['gallery', 'videos', 'localLibrary']) {
    for (const key of ['safetyFilterLabel', 'safetyFilterAll', 'safetyFilterSfw', 'safetyFilterNsfw']) {
      const pt = fx.translations['pt-BR']?.[section]?.[key];
      const en = fx.translations['en-US']?.[section]?.[key];
      assert.equal(typeof pt, 'string', `Missing pt-BR.${section}.${key}`);
      assert.equal(typeof en, 'string', `Missing en-US.${section}.${key}`);
      assert.ok(pt.trim().length > 0, `Empty pt-BR.${section}.${key}`);
      assert.ok(en.trim().length > 0, `Empty en-US.${section}.${key}`);
    }
  }

  // Offline views must only block NSFW on explicit 401/403 denial (connection === 'denied'), not on s.enabled
  for (const rel of [
    'src/components/views/GalleryView.tsx',
    'src/components/views/VideosView.tsx',
    'src/components/views/AlbumDetailView.tsx',
    'src/components/views/OfflinePhotoView.tsx',
  ]) {
    const src = fs.readFileSync(path.join(front, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /connection\s*===\s*'denied'\s*\|\|\s*s\.enabled/,
      `${rel} must not hide saved offline NSFW items simply because Safe Mode is enabled`,
    );
    assert.match(src, /connection\s*===\s*'denied'/, `${rel} must still block on explicit denial`);
  }

  // Frosted Glass OfflineSafetySelector exists, uses ModalPortal, and contains zero green/red colors
  const selectorSrc = fs.readFileSync(
    path.join(front, 'src/components/common/OfflineSafetySelector.tsx'),
    'utf8',
  );
  assert.match(selectorSrc, /ModalPortal/);
  assert.match(selectorSrc, /role="listbox"/);
  assert.match(selectorSrc, /backdrop-blur/);
  assert.doesNotMatch(selectorSrc, /\b(?:emerald|green|rose|red)-/);

  // Views wire OfflineSafetySelector, default to sfw when Safe Mode is ON (all when OFF),
  // and gate to offline-only when Safe Mode is ON (normal gallery allowed when Safe Mode is OFF).
  const gallerySrc = fs.readFileSync(path.join(front, 'src/components/views/GalleryView.tsx'), 'utf8');
  assert.match(gallerySrc, /OfflineSafetySelector/);
  assert.match(gallerySrc, /showSafetySelector = !safeModeEnabled \|\| isShowingOfflineList/);
  assert.match(gallerySrc, /safeModeEnabled \? 'sfw' : 'all'/);
  assert.match(gallerySrc, /testId="gallery-safety-filter"/);
  assert.match(gallerySrc, /testId="gallery-safety-filter-mobile"/);

  const videosSrc = fs.readFileSync(path.join(front, 'src/components/views/VideosView.tsx'), 'utf8');
  assert.match(videosSrc, /OfflineSafetySelector/);
  assert.match(videosSrc, /showSafetySelector = !safeModeEnabled \|\| isShowingOfflineVideos/);
  assert.match(videosSrc, /safeModeEnabled \? 'sfw' : 'all'/);
  assert.match(videosSrc, /testId="videos-safety-filter"/);

  const offlinePhotoSrc = fs.readFileSync(path.join(front, 'src/components/views/OfflinePhotoView.tsx'), 'utf8');
  assert.match(offlinePhotoSrc, /OfflineSafetySelector/);
  assert.match(offlinePhotoSrc, /safeModeEnabled \? 'sfw' : 'all'/);
  assert.match(offlinePhotoSrc, /testId="offline-photo-safety-filter"/);
});
