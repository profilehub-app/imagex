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
        export { translations } from './src/i18n/translations';
        export { useContentSafetyStore, normalizeSafetyOverrideKey } from './src/store/useContentSafetyStore';
        export { useAppStore } from './src/store/useAppStore';
        export { runSafeModeTeardown, runSafeModeRehydrate } from './src/services/safeModeTeardown';
        export { clearXConnectorSessionCache } from './src/services/liveXConnector';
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
  assert.match(gallerySrc, /setEntityOverride\(['"]albums['"]/, 'GalleryView needs batch Mark NSFW/Safe controls');
  assert.match(videosSrc, /setEntityOverride\(['"]videos['"]/, 'VideosView needs batch Mark NSFW/Safe controls');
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

test('Finding 16: liveXConnector clears cache on non-8100 port and worker.js closes feed tabs', async () => {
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
  await fx.clearXConnectorSessionCache();
  assert.ok(
    sent.some(p => p.payload && p.payload.type === 'CLEAR_SAFE_MODE_CACHE'),
    'clearXConnectorSessionCache must send CLEAR_SAFE_MODE_CACHE on any localhost port (e.g. 5173)',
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
