const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const front = path.join(root, 'frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules', 'esbuild'));

function setupDomGlobals() {
  const lsMap = new Map();
  global.localStorage = {
    getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: k => lsMap.delete(k),
    clear: () => lsMap.clear(),
  };
  const ssMap = new Map();
  global.sessionStorage = {
    getItem: k => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: k => ssMap.delete(k),
    clear: () => ssMap.clear(),
  };
  const posted = [];
  global.window = global;
  global.window.postedMessages = posted;
  global.window.postMessage = (msg, targetOrigin) => posted.push({ msg, targetOrigin });
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.dispatchEvent = () => {};
  global.window.location = {
    hostname: 'localhost',
    port: '5173',
    origin: 'http://localhost:5173',
    href: 'http://localhost:5173/',
  };
  global.window.history = { replaceState: () => {}, pushState: () => {} };
  global.document = {
    body: {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
    },
    title: '',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, setAttribute: () => {} }),
  };
  global.AudioContext = undefined;
  global.webkitAudioContext = undefined;
  global.navigator = { mediaSession: null, userAgent: 'node-test' };
  global.BroadcastChannel = class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
    }
    postMessage() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  };

  if (!global.__origSetTimeout) global.__origSetTimeout = global.setTimeout;
  if (!global.__origSetInterval) global.__origSetInterval = global.setInterval;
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
  return { posted };
}

function loadReviewFrontendBundle() {
  const dom = setupDomGlobals();
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        export { React, renderToStaticMarkup };
        export { NotificationDrawer, NotificationDrawerPanel } from './src/components/layout/NotificationDrawer';
        export { translations } from './src/i18n/translations';
        export { useContentSafetyStore, normalizeSafetyOverrideKey } from './src/store/useContentSafetyStore';
        export { useAppStore } from './src/store/useAppStore';
        export { runSafeModeTeardown, runSafeModeRehydrate } from './src/services/safeModeTeardown';
        export { setSafeModeLockedRuntime, getSafeModeEpoch } from './src/services/safeModeRuntime';
        export { clearConnectorSessionCache, configureConnectorSessionCache } from './src/services/connectorSessionCache';
        export { resolveSafeDefaultFolder } from './src/utils/safeDefaultFolder';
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
  const mod = new Module('content-safety-review-fixes-frontend');
  mod._compile(bundle.outputFiles[0].text, path.join(front, 'content-safety-review-fixes-frontend.cjs'));
  return { fx: mod.exports, dom };
}

test('Finding 4: translations and store support confirm_config PIN gate when PIN is configured', () => {
  const { fx } = loadReviewFrontendBundle();
  assert.ok(fx.translations['pt-BR'].safeMode.pinModalTitleConfirmConfig, 'pt-BR pinModalTitleConfirmConfig required');
  assert.ok(fx.translations['en-US'].safeMode.pinModalTitleConfirmConfig, 'en-US pinModalTitleConfirmConfig required');
  assert.ok(fx.translations['pt-BR'].safeMode.pinModalDescConfirmConfig, 'pt-BR pinModalDescConfirmConfig required');
  assert.ok(fx.translations['en-US'].safeMode.pinModalDescConfirmConfig, 'en-US pinModalDescConfirmConfig required');

  const store = fx.useContentSafetyStore.getState();
  assert.equal(typeof store.openPinModal, 'function');
  store.openPinModal('confirm_config', undefined, { startLockedOnBoot: true });
  const after = fx.useContentSafetyStore.getState();
  assert.equal(after.pinModalOpen, true);
  assert.equal(after.pinModalPurpose, 'confirm_config');
  assert.deepEqual(after.pendingConfigPatch, { startLockedOnBoot: true });

  const settingsSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'settings', 'SafeModeSettingsSection.tsx'),
    'utf-8',
  );
  assert.match(settingsSrc, /confirm_config/, 'SafeModeSettingsSection must gate sensitive config edits via PIN modal when pinEnabled');
});

test('Finding 5: hydrate() skips resync on initial unlocked boot and fails closed on network error', async () => {
  const { fx } = loadReviewFrontendBundle();
  const calls = [];
  global.fetch = async url => {
    calls.push(String(url));
    if (String(url).includes('/api/content-safety/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          enabled: false,
          revision: 2,
          pinEnabled: false,
          startLockedOnBoot: false,
          policies: {
            allowRemoteAssetsForSafeOverrides: true,
            mixedContainerDeletePolicy: 'preserve_hidden',
            strictUnratedConnectors: false,
            quickLockShortcut: true,
            osFileHidingMode: 'hidden_and_system',
          },
          summary: { blockedEventsSession: 0 },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  // Initial boot: hydrated=false, enabled=false -> must NOT trigger library resync
  fx.useContentSafetyStore.setState({ hydrated: false, enabled: false });
  await fx.useContentSafetyStore.getState().hydrate();
  assert.equal(
    calls.some(u => u.includes('/api/albums') || u.includes('/api/videos')),
    false,
    'initial unlocked boot must not re-fetch /api/albums or /api/videos redundantly',
  );

  // Network error on initial boot -> fail closed!
  global.fetch = async () => {
    throw new Error('network down');
  };
  fx.useContentSafetyStore.setState({ hydrated: false, enabled: false });
  global.__imagexSafeModeLocked = false;
  await fx.useContentSafetyStore.getState().hydrate();
  assert.equal(fx.useContentSafetyStore.getState().enabled, true, 'hydrate failure must fail closed with enabled=true');
  assert.equal(global.__imagexSafeModeLocked, true, 'hydrate failure must fail closed with __imagexSafeModeLocked=true');
});

test('Finding 14: normalized override lookup and complete inline safety badges & batch actions across views', () => {
  const { fx } = loadReviewFrontendBundle();
  assert.equal(fx.normalizeSafetyOverrideKey('videoFolders', '  MyFolder  '), 'myfolder');
  assert.equal(fx.normalizeSafetyOverrideKey('domains', 'https://www.Portal.Example/a'), 'portal.example');
  assert.equal(
    fx.normalizeSafetyOverrideKey('creators', 'https://www.portal.example/u/alice/#posts'),
    'https://portal.example/u/alice',
  );
  const storeSrc = fs.readFileSync(
    path.join(front, 'src', 'store', 'useContentSafetyStore.ts'),
    'utf-8',
  );
  const menuSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'common', 'ContentSafetyMenuItem.tsx'),
    'utf-8',
  );
  assert.match(
    storeSrc + '\n' + menuSrc,
    /normalizeSafetyOverrideKey/,
    'override key lookup must normalize folders/domains/creators consistently with backend',
  );

  const gallerySrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'views', 'GalleryView.tsx'),
    'utf-8',
  );
  const videosSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'views', 'VideosView.tsx'),
    'utf-8',
  );
  const phLibSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'profile-hub', 'library', 'ProfileHubLibraryView.tsx'),
    'utf-8',
  );
  assert.match(gallerySrc, /setEntityOverride(?:sBatch)?\(['"]albums['"]/, 'GalleryView needs batch Mark NSFW/Safe controls');
  assert.match(videosSrc, /setEntityOverride(?:sBatch)?\(['"]videos['"]/, 'VideosView needs batch Mark NSFW/Safe controls');
  assert.match(videosSrc, /ContentSafetyBadge/, 'VideosView needs ContentSafetyBadge on folder tabs/cards');
  assert.match(phLibSrc, /entityType=["']playlists["']/, 'ProfileHubLibraryView header needs inline playlist safety toggle');

  for (const rel of [
    'src/components/profile-hub/timeline/AdaptiveProfileHeader.tsx',
    'src/components/profile-hub/timeline/TimelineSourcesSheet.tsx',
    'src/components/profile-hub/SavedDirectories.tsx',
    'src/components/profile-hub/QuickProfileFavorites.tsx',
  ]) {
    const content = fs.readFileSync(path.join(front, rel), 'utf-8');
    assert.match(content, /safetyMeta=/, `${rel} must forward safetyMeta`);
  }
});

test('Finding 15: navigateToView prevents album-detail flash on SAFE_MODE_BLOCKED and AI chat media restores on unlock', async () => {
  const { fx } = loadReviewFrontendBundle();

  global.fetch = async url => {
    if (String(url).includes('/api/albums')) {
      if (String(url).includes('/api/albums/alb_blocked')) {
        return {
          ok: false,
          status: 403,
          clone() {
            return this;
          },
          json: async () => ({ detail: { code: 'SAFE_MODE_BLOCKED', message: 'Blocked' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        clone() {
          return this;
        },
        json: async () => [],
      };
    }
    return {
      ok: true,
      status: 200,
      clone() {
        return this;
      },
      json: async () => ({ enabled: false, revision: 1, pinEnabled: false, startLockedOnBoot: false, policies: {}, summary: {} }),
    };
  };

  fx.useContentSafetyStore.setState({
    hydrated: true,
    connection: 'ready',
    enabled: true,
  });
  fx.useAppStore.setState({
    currentView: 'gallery',
    activeAlbumId: null,
    openTabs: [{ id: 'tab-gal', title: 'Galeria', viewId: 'gallery', isClosable: false }],
    activeTabId: 'tab-gal',
    albums: [{ id: 'alb_blocked', title: 'Hidden Album', images: [] }],
  });

  await fx.useAppStore.getState().navigateToView('album-detail', 'alb_blocked');
  const st = fx.useAppStore.getState();
  assert.notEqual(st.currentView, 'album-detail', 'must never leave currentView on blocked album-detail');
  assert.equal(
    st.openTabs.some(t => t.viewId === 'album-detail' && t.albumId === 'alb_blocked'),
    false,
    'must not create/keep an album-detail tab for a blocked album',
  );

  // Offline navigation must commit immediately without hanging on fetchAlbumDetails
  const offlineFetchCalls = [];
  const prevFetch = global.fetch;
  global.fetch = async (url, init) => {
    offlineFetchCalls.push(String(url));
    return prevFetch(url, init);
  };
  fx.useContentSafetyStore.setState({
    hydrated: false,
    connection: 'unavailable',
    enabled: false,
  });
  fx.useAppStore.setState({
    currentView: 'gallery',
    activeAlbumId: null,
    openTabs: [{ id: 'tab-gal', title: 'Galeria', viewId: 'gallery', isClosable: false }],
    activeTabId: 'tab-gal',
  });
  await fx.useAppStore.getState().navigateToView('album-detail', 'alb_offline');
  global.fetch = prevFetch;
  const stOffline = fx.useAppStore.getState();
  assert.equal(stOffline.currentView, 'album-detail', 'offline navigation must open album-detail without network');
  assert.equal(stOffline.activeAlbumId, 'alb_offline', 'offline navigation must target requested album');
  assert.equal(
    offlineFetchCalls.some(u => u.includes('/api/albums/alb_offline')),
    false,
    'offline navigation must never call fetchAlbumDetails',
  );

  // AI Chat mediaItems stash & restore across lock -> unlock
  fx.useAppStore.setState({
    aiChatMessages: [
      {
        id: 'm1',
        role: 'assistant',
        text: 'Found results',
        mediaItems: [
          { id: 'alb_sfw', album_id: 'alb_sfw', type: 'image', thumbnail_url: '/sfw.jpg', title: 'Safe' },
        ],
      },
    ],
  });
  fx.useAppStore.getState().applySafeModePrivacyFilter({ preserveSafeView: false });
  assert.equal(fx.useAppStore.getState().aiChatMessages[0].mediaItems.length, 0);

  await fx.runSafeModeRehydrate({ albums: [], videos: [], playlists: [], favorites: [] });
  assert.equal(
    fx.useAppStore.getState().aiChatMessages[0].mediaItems.length,
    1,
    'unlock rehydrate must restore stripped SFW aiChatMessages mediaItems',
  );
});

test('Finding 16: connector cache bridge accepts a local development port and worker.js closes feed tabs', async () => {
  const { fx } = loadReviewFrontendBundle();
  const sent = [];
  global.window.chrome = {
    runtime: {
      sendMessage: (extId, payload, cb) => {
        sent.push({ extId, payload });
        cb?.({ ok: true });
      },
    },
  };
  fx.configureConnectorSessionCache('test-extension');
  await fx.clearConnectorSessionCache();
  assert.ok(
    sent.some(p => p.payload && p.payload.type === 'CLEAR_SAFE_MODE_CACHE'),
    'clearConnectorSessionCache must send CLEAR_SAFE_MODE_CACHE on any localhost port (e.g. 5173)',
  );

  const workerSrc = fs.readFileSync(path.join(root, 'chrome-x-connector', 'worker.js'), 'utf-8');
  assert.match(workerSrc, /CLEAR_SAFE_MODE_CACHE[\s\S]*chrome\.tabs\.remove/, 'CLEAR_SAFE_MODE_CACHE in worker.js must close tracked feed tabs');
});

test('Finding 17: resolveSafeDefaultFolder checks visibleFolders before ALWAYS_VISIBLE_DEFAULT_NAMES', () => {
  const { fx } = loadReviewFrontendBundle();
  assert.equal(
    fx.resolveSafeDefaultFolder({
      configured: 'Geral',
      visibleFolders: ['Extraídos'],
      fallback: 'Extraídos',
      safeModeEnabled: true,
    }),
    'Extraídos',
    'if Geral itself was hidden from visibleFolders, it must fall back rather than bypassing visibleFolders check',
  );
  assert.equal(
    fx.resolveSafeDefaultFolder({
      configured: 'Favoritos',
      visibleFolders: ['Geral', 'Favoritos'],
      fallback: 'Geral',
      safeModeEnabled: true,
    }),
    'Favoritos',
  );
  assert.equal(
    fx.resolveSafeDefaultFolder({
      configured: 'Favoritos',
      visibleFolders: ['Geral'],
      fallback: 'Geral',
      safeModeEnabled: true,
    }),
    'Geral',
  );
  assert.equal(
    fx.resolveSafeDefaultFolder({
      configured: 'Geral',
      visibleFolders: [],
      fallback: 'Extraídos',
      safeModeEnabled: true,
    }),
    'Geral',
  );
});

test('Finding 20: NotificationDrawer remains openable in Safe Mode while filtering restricted notifications', () => {
  const { fx } = loadReviewFrontendBundle();
  fx.useContentSafetyStore.setState({ hydrated: true, enabled: true, revision: 2 });
  fx.setSafeModeLockedRuntime(true);

  fx.useAppStore.setState({
    notificationDrawerOpen: true,
    albums: [
      { id: 'alb_safe', title: 'Safe Album', folder: 'Geral', images: [], contentSafety: { isNsfw: false, state: 'safe' } },
      { id: 'alb_nsfw', title: 'Hidden Album', folder: 'Private', images: [], contentSafety: { isNsfw: true, state: 'nsfw' } },
    ],
    notifications: [
      { id: 'n_safe', type: 'info', title: 'Safe Backup Notice', message: 'System ready', timestamp: '10:00', isRead: false },
      { id: 'n_safe_alb', type: 'success', title: 'Safe Album Done', message: 'Saved OK', timestamp: '10:01', isRead: false, linkViewId: 'album-detail', linkAlbumId: 'alb_safe' },
      { id: 'n_nsfw_alb', type: 'info', title: 'Hidden Album Notice', message: 'Should stay hidden', timestamp: '10:02', isRead: false, linkViewId: 'album-detail', linkAlbumId: 'alb_nsfw' },
      { id: 'n_hub', type: 'info', title: 'Restricted Hub Notice', message: 'Should stay hidden', timestamp: '10:03', isRead: false, linkViewId: 'profile-hub' },
    ],
  });

  const html = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationDrawerPanel, {
      open: true,
      safeModeEnabled: true,
      notifications: fx.useAppStore.getState().notifications,
      albums: fx.useAppStore.getState().albums,
      settings: fx.useAppStore.getState().settings,
      onClose: () => {},
      onMarkAllRead: () => {},
      onNavigate: () => {},
    }),
  );
  assert.match(html, /Safe Backup Notice/);
  assert.match(html, /Safe Album Done/);
  assert.doesNotMatch(html, /Hidden Album Notice/);
  assert.doesNotMatch(html, /Restricted Hub Notice/);
  assert.equal(fx.useAppStore.getState().notificationDrawerOpen, true);

  // Adding runtime notifications while locked ignores restricted items and keeps safe ones
  const beforeLen = fx.useAppStore.getState().notifications.length;
  fx.useAppStore.getState().addNotification({
    type: 'info',
    title: 'Blocked Hub Ping',
    message: 'Sensitive route',
    linkViewId: 'profile-hub',
    silent: true,
  });
  fx.useAppStore.getState().addNotification({
    type: 'info',
    title: 'Blocked NSFW Album Ping',
    message: 'Hidden album',
    linkViewId: 'album-detail',
    linkAlbumId: 'alb_nsfw',
    silent: true,
  });
  assert.equal(fx.useAppStore.getState().notifications.length, beforeLen);

  fx.useAppStore.getState().addNotification({
    type: 'warning',
    title: 'Safe Runtime Notice',
    message: 'Action completed',
    silent: true,
  });
  assert.equal(fx.useAppStore.getState().notifications.length, beforeLen + 1);
  assert.equal(fx.useAppStore.getState().notifications[0].title, 'Safe Runtime Notice');

  const drawerSrc = fs.readFileSync(
    path.join(front, 'src', 'components', 'layout', 'NotificationDrawer.tsx'),
    'utf-8',
  );
  assert.doesNotMatch(
    drawerSrc,
    /safeModeEnabled\s*&&\s*notificationDrawerOpen[\s\S]*setNotificationDrawerOpen\s*\(\s*false\s*\)/,
    'NotificationDrawer must not force itself closed whenever the user opens it in Safe Mode',
  );
});

test('Finding 21: SFW creator alerts stay visible in Safe Mode, NSFW storage purges on lock, and new server alerts toast', async () => {
  const { fx } = loadReviewFrontendBundle();
  fx.useContentSafetyStore.setState({ hydrated: true, enabled: true, revision: 3 });
  fx.setSafeModeLockedRuntime(true);

  const sfwCreatorNotif = {
    id: 'creator-sfw-1',
    type: 'info',
    category: 'creator',
    title: 'SFW Creator',
    message: 'Posted 1 new item.',
    timestamp: '11:00',
    isRead: false,
    linkViewId: 'profile-hub',
    creatorUrl: 'https://sfw.example/creator',
    isNsfw: false,
    serverManaged: true,
  };
  const nsfwCreatorNotif = {
    id: 'creator-nsfw-1',
    type: 'info',
    category: 'creator',
    title: 'NSFW Creator',
    message: 'Posted 1 new item.',
    timestamp: '11:01',
    isRead: false,
    linkViewId: 'profile-hub',
    creatorUrl: 'https://nsfw.example/creator',
    isNsfw: true,
    serverManaged: true,
  };

  const html = fx.renderToStaticMarkup(
    fx.React.createElement(fx.NotificationDrawerPanel, {
      open: true,
      safeModeEnabled: true,
      notifications: [sfwCreatorNotif, nsfwCreatorNotif],
      albums: [],
      settings: fx.useAppStore.getState().settings,
      onClose: () => {},
      onMarkAllRead: () => {},
      onNavigate: () => {},
    }),
  );
  assert.match(html, /SFW Creator/);
  assert.doesNotMatch(html, /NSFW Creator/);

  // Locking Safe Mode purges NSFW/sensitive notifications from localStorage
  global.localStorage.setItem('imagex_notifications', JSON.stringify([sfwCreatorNotif, nsfwCreatorNotif]));
  fx.useAppStore.setState({ notifications: [sfwCreatorNotif, nsfwCreatorNotif], activeToasts: [] });
  fx.useAppStore.getState().applySafeModePrivacyFilter({ preserveSafeView: false });
  const savedAfterLock = JSON.parse(global.localStorage.getItem('imagex_notifications') || '[]');
  assert.equal(savedAfterLock.some(n => n.id === 'creator-nsfw-1'), false, 'NSFW notifications must be purged from localStorage on Safe Mode lock');

  // Server-synced unread notifications arriving after initial sync trigger activeToasts
  const okJson = (payload) => ({ ok: true, status: 200, clone() { return this; }, json: async () => payload });
  let feedCalls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/notifications/feed')) {
      feedCalls += 1;
      if (feedCalls === 1) return okJson({ notifications: [sfwCreatorNotif] });
      return okJson({
        notifications: [
          {
            id: 'ann-live-1',
            type: 'info',
            category: 'announcement',
            title: 'Live Announcement',
            message: 'Hello!',
            timestamp: '11:05',
            isRead: false,
            isNsfw: false,
          },
          sfwCreatorNotif,
        ],
      });
    }
    if (u.includes('/api/notifications/config')) {
      return okJson({ language: fx.useAppStore.getState().settings.language });
    }
    return okJson({});
  };

  await fx.useAppStore.getState().syncServerNotifications();
  await fx.useAppStore.getState().syncServerNotifications();
  assert.ok(
    fx.useAppStore.getState().activeToasts.some(t => t.id === 'ann-live-1'),
    'newly arrived unread server alerts must enqueue into activeToasts',
  );
});

test('Finding 22: offline-saved NSFW albums open in Safe Mode while online without 403 block, and stay isolated from main gallery', async () => {
  const { fx } = loadReviewFrontendBundle();

  // Minimal IndexedDB mock storing one offline-saved NSFW album ('alb_offline_nsfw')
  const storedAlbums = new Map([
    [
      'alb_offline_nsfw',
      {
        id: 'alb_offline_nsfw',
        title: 'Offline Private Set',
        revision: 'rev-1',
        coverIndex: 0,
        isNsfw: true,
        photos: [{ id: 'p1', title: 'Photo 1', type: 'image/jpeg', size: 1200 }],
        savedAt: Date.now(),
        totalBytes: 1200,
      },
    ],
  ]);
  const prevIndexedDB = global.indexedDB;
  global.indexedDB = {
    open() {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = {
        objectStoreNames: { contains: () => true },
        close() {},
        transaction() {
          const store = {
            getAll() {
              const r = { result: undefined, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                r.result = Array.from(storedAlbums.values());
                if (typeof r.onsuccess === 'function') r.onsuccess();
              });
              return r;
            },
            get(key) {
              const r = { result: undefined, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                r.result = storedAlbums.get(key);
                if (typeof r.onsuccess === 'function') r.onsuccess();
              });
              return r;
            },
          };
          return { objectStore: () => store };
        },
      };
      queueMicrotask(() => {
        req.result = db;
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    },
  };

  const fetchCalls = [];
  const prevFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    fetchCalls.push(u);
    if (u.includes('/api/albums/')) {
      return {
        ok: false,
        status: 403,
        clone() { return this; },
        json: async () => ({ detail: { code: 'SAFE_MODE_BLOCKED', message: 'Blocked' } }),
      };
    }
    return { ok: true, status: 200, clone() { return this; }, json: async () => [] };
  };

  try {
    fx.useContentSafetyStore.setState({
      hydrated: true,
      connection: 'ready',
      enabled: true,
    });
    fx.useAppStore.setState({
      currentView: 'gallery',
      activeAlbumId: null,
      openTabs: [{ id: 'tab-gal', title: 'Galeria', viewId: 'gallery', isClosable: false }],
      activeTabId: 'tab-gal',
      albums: [],
    });

    // 1. Offline-saved NSFW album MUST open cleanly without hitting GET /api/albums/{id}
    await fx.useAppStore.getState().navigateToView('album-detail', 'alb_offline_nsfw');
    let st = fx.useAppStore.getState();
    assert.equal(st.currentView, 'album-detail', 'offline-saved NSFW album must open in album-detail even when Safe Mode is ON');
    assert.equal(st.activeAlbumId, 'alb_offline_nsfw', 'activeAlbumId must point to the offline-saved album');
    assert.equal(
      fetchCalls.some(u => u.includes('/api/albums/alb_offline_nsfw')),
      false,
      'must not hit GET /api/albums/{id} (403) for an offline-saved album when Safe Mode is ON',
    );

    // 2. Non-offline NSFW album MUST still be blocked by Safe Mode
    fx.useAppStore.setState({
      currentView: 'gallery',
      activeAlbumId: null,
      openTabs: [{ id: 'tab-gal', title: 'Galeria', viewId: 'gallery', isClosable: false }],
      activeTabId: 'tab-gal',
    });
    await fx.useAppStore.getState().navigateToView('album-detail', 'alb_online_only_nsfw');
    st = fx.useAppStore.getState();
    assert.notEqual(st.currentView, 'album-detail', 'online-only NSFW album must remain blocked in Safe Mode');
    assert.equal(
      fetchCalls.some(u => u.includes('/api/albums/alb_online_only_nsfw')),
      true,
      'non-offline album must still verify against the server',
    );
  } finally {
    global.indexedDB = prevIndexedDB;
    global.fetch = prevFetch;
  }

  // 3. Static contracts: main gallery/videos stay isolated when online+canSyncRemote, and AlbumDetailView prioritizes offline copy in Safe Mode
  const gallerySrc = fs.readFileSync(path.join(front, 'src/components/views/GalleryView.tsx'), 'utf8');
  assert.match(gallerySrc, /!canSyncRemote && albums\.length === 0/);
  const videosSrc = fs.readFileSync(path.join(front, 'src/components/views/VideosView.tsx'), 'utf8');
  const videosPolicySrc = fs.readFileSync(path.join(front, 'src/services/videosViewOfflinePolicy.ts'), 'utf8');
  assert.match(videosSrc, /shouldShowOfflineVideos\(/);
  assert.match(videosPolicySrc, /!input\.canSyncRemote && input\.videosLength === 0/);
  const detailSrc = fs.readFileSync(path.join(front, 'src/components/views/AlbumDetailView.tsx'), 'utf8');
  assert.match(detailSrc, /safeModeEnabled && offlineFallbackAlbum/);
  assert.match(detailSrc, /if \(safeModeEnabled && isCurrentAlbumSavedOffline\) return;/);
});
