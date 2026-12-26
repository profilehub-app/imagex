/**
 * Regression tests for offline album download concurrency vs Music Hub reconnect URLs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
}

function loadResilience() {
  const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
  const code = ts.transpileModule(readSrc('services/musicPlaybackResilience.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', code)(mod.exports, (id) => {
    if (id === './musicCatalogApi') return {};
    return require(id);
  }, mod);
  return mod.exports;
}

test('appendCacheBustParam distinguishes soft refresh=1 from manual hard=1 and clears stale hard', () => {
  const { appendCacheBustParam } = loadResilience();

  const softAuto = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 2, 1797797657822, true, false);
  assert.equal(softAuto, '/api/music/stream/lhg9bYNLvOg?_r=1797797657822_2&refresh=1');

  const defaultSoft = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 2, 1797797657822, true);
  assert.equal(defaultSoft, '/api/music/stream/lhg9bYNLvOg?_r=1797797657822_2&refresh=1');

  const manualHard = appendCacheBustParam('/api/music/stream/lhg9bYNLvOg', 1, 1797797657999, true, true);
  assert.equal(manualHard, '/api/music/stream/lhg9bYNLvOg?_r=1797797657999_1&refresh=1&hard=1');

  const clearedHard = appendCacheBustParam(manualHard, 1, 1797797658000, false, false);
  assert.equal(clearedHard, '/api/music/stream/lhg9bYNLvOg?_r=1797797658000_1');
});

test('photoOfflineDb reserves HTTP/1.1 connection headroom for audio streaming and SSE', () => {
  const src = readSrc('services/photoOfflineDb.ts');
  const m = src.match(/const OFFLINE_DOWNLOAD_CONCURRENCY\s*=\s*(\d+);/);
  assert.ok(m, 'OFFLINE_DOWNLOAD_CONCURRENCY constant must be defined');
  const concurrency = Number(m[1]);
  assert.ok(concurrency >= 1 && concurrency <= 2, `Expected concurrency 1..2, got ${concurrency}`);
});

test('MusicAudioEngine only sends hard=1 on manual retries', () => {
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  assert.ok(
    src.includes("appendCacheBustParam(freshPath, attempt, Date.now(), forceRefresh, reason === 'manual')"),
    'executeRemoteReconnectRef must pass reason === manual as hardRefresh flag',
  );
});

test('fetchAlbumDetails aborts on timeout while preserving ContentSafetyApiError rethrow', () => {
  const src = readSrc('services/realApi.ts');
  const start = src.indexOf('async fetchAlbumDetails(');
  assert.ok(start >= 0, 'fetchAlbumDetails must exist in realApi.ts');
  const body = src.slice(start, start + 1000);
  assert.ok(body.includes('new AbortController()'), 'fetchAlbumDetails must create an AbortController');
  assert.ok(body.includes('signal: controller.signal'), 'fetchAlbumDetails must pass AbortController signal to fetch');
  assert.ok(body.includes('clearTimeout(timer)'), 'fetchAlbumDetails must clear timeout in finally');
  assert.ok(
    body.includes('if (err instanceof ContentSafetyApiError) throw err;'),
    'fetchAlbumDetails must still rethrow ContentSafetyApiError',
  );
});

test('AlbumDetailView prefers offlineFallbackAlbum over empty serverAlbum summary', () => {
  const src = readSrc('components/views/AlbumDetailView.tsx');
  assert.ok(
    src.includes('const hasServerAlbumImages = Boolean(serverAlbum && serverAlbum.images && serverAlbum.images.length > 0);'),
    'AlbumDetailView must check serverAlbum.images.length before shadowing offlineFallbackAlbum',
  );
  assert.ok(
    /const album =\s*\(hasServerAlbumImages \? serverAlbum : null\)\s*\|\|\s*offlineFallbackAlbum\s*\|\|\s*serverAlbum/.test(src),
    'AlbumDetailView must fall back to offlineFallbackAlbum when serverAlbum has no images',
  );
});

test('photoOfflineDb yields sockets during critical remote audio and caps to 1 worker while streaming', async () => {
  const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
  const gateCode = ts.transpileModule(readSrc('services/networkPriorityGate.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const gateMod = { exports: {} };
  new Function('exports', 'require', 'module', gateCode)(gateMod.exports, require, gateMod);

  const code = ts.transpileModule(readSrc('services/photoOfflineDb.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', code)(mod.exports, (id) => {
    if (id === './apiBase') return { isAndroidEmbeddedApp: () => false, isIosWebKit: () => false, resolveApiUrl: (p) => p };
    if (id === './screenWakeLock') return { hold: () => {}, release: () => {}, reacquireIfHeld: async () => {} };
    if (id === './networkPriorityGate') return gateMod.exports;
    if (id === './backgroundActivityStore') return {
      emitBackgroundNotification: () => {},
      getActivityLanguage: () => 'pt-BR',
      removeBackgroundActivity: () => {},
      upsertBackgroundActivity: () => {},
    };
    if (id === './safeModeRuntime') return { isSafeModeLocked: () => false };
    if (id === 'react') return { useSyncExternalStore: () => null };
    return require(id);
  }, mod);

  const src = readSrc('services/photoOfflineDb.ts');
  assert.ok(src.includes('await waitForOfflinePhotoTurn(workerIndex, internalController.signal, {'));
  assert.ok(src.includes('await waitForOfflinePhotoTurn(workerIndex, controller.signal, {'));
  assert.ok(src.includes('shouldContinue: hasRemainingWork'));
  assert.equal(mod.exports.getOfflinePhotoAudioPriority().remoteActive, false);
  mod.exports.setOfflinePhotoAudioPriority({ remoteActive: false, remoteCritical: true });
  assert.deepEqual(mod.exports.getOfflinePhotoAudioPriority(), { remoteActive: true, remoteCritical: true });
  mod.exports.setOfflinePhotoAudioPriority({ remoteActive: false, remoteCritical: false });

  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  assert.ok(engineSrc.includes('setOfflinePhotoAudioPriority({ remoteActive, remoteCritical });'));
  assert.ok(engineSrc.includes('setOfflinePhotoAudioPriority({ remoteActive: false, remoteCritical: false });'));
  assert.ok(
    engineSrc.includes('armStallWatchdog(snapGen, RESOLVING_WATCHDOG_MS);'),
    'Reconnect reload must arm RESOLVING_WATCHDOG_MS instead of the shorter STALL_WATCHDOG_MS',
  );

  const albumDetailSrc = readSrc('components/views/AlbumDetailView.tsx');
  assert.ok(albumDetailSrc.includes('const [shouldLoadAnim, setShouldLoadAnim] = useState(idx < 6);'));
  assert.ok(albumDetailSrc.includes('src={shouldLoadAnim ? animVideoUrl : undefined}'));
  assert.ok(albumDetailSrc.includes("preload={shouldLoadAnim ? 'metadata' : 'none'}"));
});

test('updateFavoriteMetadata skips phantom PUTs for equal portalInfo and safe URLs', async () => {
  const Module = require('node:module');
  const front = path.join(ROOT, 'frontend-mobile-preview');
  const esbuild = require(path.join(front, 'node_modules', 'esbuild'));
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'ts',
      contents: `
        export { useProfileDirectoryLibraryStore, shortcutKey } from './src/store/useProfileDirectoryLibraryStore';
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });

  const putCalls = [];
  const origWindow = global.window;
  const origLocalStorage = global.localStorage;
  const origFetch = global.fetch;
  const storeMap = new Map();
  global.localStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: (k) => { storeMap.delete(k); },
  };
  global.window = { setTimeout, clearTimeout, addEventListener: () => {}, removeEventListener: () => {} };
  global.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'PUT' && String(url).includes('/api/profile-hub/favorites')) {
      putCalls.push(JSON.parse(init.body || '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ favorites: [] }) };
  };

  try {
    storeMap.set('imagex_profile_favorites_sync_v1', JSON.stringify({ version: 1, initialized: true, pending: {} }));
    const runner = new Module('fav-meta-fixture');
    runner._compile(bundle.outputFiles[0].text, path.join(front, 'fav-meta-fixture.cjs'));
    const { useProfileDirectoryLibraryStore, shortcutKey } = runner.exports;
    const url = 'https://example.com/creator/alice';
    const existing = {
      key: shortcutKey('profile', url),
      kind: 'profile',
      url,
      name: 'Alice',
      imageUrl: 'https://cdn.example.com/avatar.jpg',
      bannerUrl: 'https://cdn.example.com/banner.jpg',
      entityKind: 'creator',
      source: 'portal',
      verified: true,
      portalInfo: { tier: 'gold', tags: ['a', 'b'], meta: { count: 10, region: 'BR' } },
      visitedAt: 1000,
    };
    useProfileDirectoryLibraryStore.setState({ favorites: [existing], favoritesHydrated: true });

    // Equivalent portalInfo (different object reference + key order) and same URLs -> 0 PUTs
    useProfileDirectoryLibraryStore.getState().updateFavoriteMetadata({
      kind: 'profile',
      url,
      name: 'Alice',
      imageUrl: 'https://cdn.example.com/avatar.jpg',
      bannerUrl: 'https://cdn.example.com/banner.jpg',
      entityKind: 'creator',
      source: 'portal',
      verified: true,
      portalInfo: { meta: { region: 'BR', count: 10 }, tags: ['a', 'b'], tier: 'gold', extra: undefined },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(putCalls.length, 0, `Expected 0 phantom PUTs, got ${putCalls.length}`);

    // Real metadata change -> exactly 1 PUT
    useProfileDirectoryLibraryStore.getState().updateFavoriteMetadata({
      kind: 'profile',
      url,
      name: 'Alice Updated',
      imageUrl: 'https://cdn.example.com/avatar.jpg',
      portalInfo: { tier: 'gold', tags: ['a', 'b'], meta: { count: 10, region: 'BR' } },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(putCalls.length, 1, `Expected 1 PUT for real change, got ${putCalls.length}`);
    assert.equal(putCalls[0].name, 'Alice Updated');
  } finally {
    global.window = origWindow;
    global.localStorage = origLocalStorage;
    global.fetch = origFetch;
  }
});

test('TIMELINE_REFRESH_CONCURRENCY is capped <= 2 and suspendRequests aborts active refreshTimeline loop', async () => {
  const Module = require('node:module');
  const front = path.join(ROOT, 'frontend-mobile-preview');
  const esbuild = require(path.join(front, 'node_modules', 'esbuild'));
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'ts',
      contents: `
        export { TIMELINE_REFRESH_CONCURRENCY } from './src/services/timelineLoadingOrchestrator';
        export { useProfileTimelineStore } from './src/store/useProfileTimelineStore';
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

  const runner = new Module('timeline-abort-fixture');
  runner._compile(bundle.outputFiles[0].text, path.join(front, 'timeline-abort-fixture.cjs'));
  const { TIMELINE_REFRESH_CONCURRENCY, useProfileTimelineStore } = runner.exports;
  assert.ok(TIMELINE_REFRESH_CONCURRENCY >= 1 && TIMELINE_REFRESH_CONCURRENCY <= 2);

  const startedCreators = [];
  const abortedCreators = [];
  const creators = Array.from({ length: 10 }, (_, i) => ({
    id: `c_${i}`,
    name: `Creator ${i}`,
    handle: `@c${i}`,
    avatar: '',
    site: 'portal.example',
    profileUrl: `https://portal.example/u/${i}`,
  }));

  useProfileTimelineStore.setState({
    creators,
    freshBootState: 'ready',
    creatorRefreshedAt: {},
    loadTimelineData: async () => {},
    discoverCreatorCatalog: async (creatorId, signal) => {
      startedCreators.push(creatorId);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 100);
        signal?.addEventListener('abort', () => {
          abortedCreators.push(creatorId);
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    },
  });

  // Start refreshTimeline WITHOUT an external signal, just like rehydrateTimeline does.
  const refreshPromise = useProfileTimelineStore.getState().refreshTimeline(undefined, { force: true, flushImmediately: true });
  await new Promise((r) => setTimeout(r, 20));
  useProfileTimelineStore.getState().suspendRequests();
  await refreshPromise;

  assert.ok(startedCreators.length <= TIMELINE_REFRESH_CONCURRENCY, `Expected <= ${TIMELINE_REFRESH_CONCURRENCY} started before suspend, got ${startedCreators.length}`);
  assert.ok(abortedCreators.length >= 1, 'suspendRequests must abort in-flight queue controller');
});

test('networkPriorityGate + runPrioritizedRefreshQueue completes all items with zero deadlock while remoteActive stays true', async () => {
  const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
  const gateCode = ts.transpileModule(readSrc('services/networkPriorityGate.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const gateMod = { exports: {} };
  new Function('exports', 'require', 'module', gateCode)(gateMod.exports, require, gateMod);

  const orchCode = ts.transpileModule(readSrc('services/timelineLoadingOrchestrator.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const orchMod = { exports: {} };
  new Function('exports', 'require', 'module', orchCode)(orchMod.exports, (id) => {
    if (id.includes('timelineModel')) {
      return {
        sortTimelinePostsByPublication: (arr) => arr,
        timelinePostSourceKey: (u) => u,
      };
    }
    return require(id);
  }, orchMod);

  const { setBackgroundAudioPriority, waitForBackgroundNetworkTurn, wakeBackgroundNetworkWaiters } = gateMod.exports;
  const { runPrioritizedRefreshQueue } = orchMod.exports;

  setBackgroundAudioPriority({ remoteActive: true, remoteCritical: false });
  try {
    const items = Array.from({ length: 8 }, (_, i) => ({ id: i }));
    const runPromise = runPrioritizedRefreshQueue({
      items,
      concurrency: 2,
      force: true,
      beforeItem: (w, s, shouldContinue) =>
        waitForBackgroundNetworkTurn(w, s, { shouldContinue, activePacingMs: 5 }),
      onDrain: wakeBackgroundNetworkWaiters,
      worker: async () => {
        await new Promise((r) => setTimeout(r, 15));
      },
    });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Deadlock detected: queue did not finish within 2000ms while remoteActive=true')), 2000),
    );
    const result = await Promise.race([runPromise, timeoutPromise]);
    assert.equal(result.completedCount, 8);
    assert.equal(result.maxObservedConcurrency, 1);
  } finally {
    setBackgroundAudioPriority({ remoteActive: false, remoteCritical: false });
  }
});
