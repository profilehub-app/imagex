/**
 * Comprehensive unit tests for Layer 2 bounded persistent LRU cover cache
 * (`frontend-mobile-preview/src/services/musicPersistentCoverCache.ts`)
 * and its SW isolation (`frontend-mobile-preview/public/sw.js`).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function transpileAndLoad(relPath, mocks = {}) {
  const src = read(relPath);
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const customRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
    }
    throw new Error(`Unmocked require("${spec}") in ${relPath}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, customRequire, mod);
  return mod.exports;
}

function createFakeCacheStorage(opts = {}) {
  const buckets = new Map();
  let deletedBuckets = [];
  let putHook = opts.putHook || null;

  function makeBucket(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const store = buckets.get(name);
    return {
      async match(key) {
        const k = typeof key === 'string' ? key : key.url;
        const stored = store.get(k);
        return stored ? stored.clone() : undefined;
      },
      async put(key, response) {
        const k = typeof key === 'string' ? key : key.url;
        if (putHook) {
          await putHook({ bucketName: name, key: k, response, store });
        }
        store.set(k, response.clone());
      },
      async delete(key) {
        const k = typeof key === 'string' ? key : key.url;
        return store.delete(k);
      },
      async keys() {
        return Array.from(store.keys()).map((url) => ({ url }));
      },
    };
  }

  return {
    buckets,
    deletedBuckets,
    setPutHook(fn) { putHook = fn; },
    api: {
      async open(name) {
        return makeBucket(name);
      },
      async delete(name) {
        deletedBuckets.push(name);
        return buckets.delete(name);
      },
      async keys() {
        return Array.from(buckets.keys());
      },
    },
  };
}

function makeBlob(size, type = 'image/jpeg', fill = 0x41) {
  const bytes = new Uint8Array(size);
  bytes.fill(fill);
  return new Blob([bytes], { type });
}

function makeEventTarget() {
  const listeners = new Map();
  return {
    visibilityState: 'visible',
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) || []) fn();
    },
    count(type) {
      return (listeners.get(type) || []).length;
    },
  };
}

test('1. Graceful fallback when Cache API is unavailable (SSR / Node)', async () => {
  const prevCaches = globalThis.caches;
  delete globalThis.caches;
  try {
    const cleanups = [];
    const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: (fn) => cleanups.push(fn) },
    });
    assert.equal(cleanups.length, 1);
    assert.equal(cache.MUSIC_PERSISTENT_COVER_CACHE_NAME, 'imagex-music-cover-cache-v1');
    assert.equal(cache.PERSISTENT_COVER_MAX_ENTRIES, 250);
    assert.equal(cache.PERSISTENT_COVER_MAX_BYTES, 25 * 1024 * 1024);
    assert.equal(cache.PERSISTENT_COVER_REVALIDATE_TTL_MS, 14 * 24 * 60 * 60 * 1000);
    await cache.hydratePersistentCoverIndex();
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/a'), false);
    assert.equal(await cache.getPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/a'), null);
    assert.equal(await cache.putPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/a', makeBlob(100)), false);
    const stats = await cache.getPersistentCoverCacheStats();
    assert.deepEqual(stats, {
      count: 0,
      totalBytes: 0,
      maxEntries: 250,
      maxBytes: 25 * 1024 * 1024,
    });
    await cache.clearPersistentCoverCache();
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('2. Offline hits (navigator.onLine = false), zero eviction while offline & stale-while-offline (>14d)', async () => {
  const prevCaches = globalThis.caches;
  const prevNav = globalThis.navigator;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevDateNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;

  const fakeStorage = createFakeCacheStorage();
  const fakeDoc = makeEventTarget();
  const fakeWin = makeEventTarget();
  let online = true;
  globalThis.caches = fakeStorage.api;
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return online; } },
  });

  try {
    const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });
    const url = '/api/music/catalog/v1/youtube_music/art/offline-cover';
    await cache.hydratePersistentCoverIndex();
    assert.equal(await cache.putPersistentCoverBlob(url, makeBlob(2048, 'image/jpeg', 0x22)), true);
    assert.equal(cache.hasPersistentCoverHitSync(url), true);

    // Go offline and advance clock beyond 14-day TTL -> MUST still serve with stale: true and NEVER evict
    online = false;
    now += cache.PERSISTENT_COVER_REVALIDATE_TTL_MS + 60_000;
    const hit = await cache.getPersistentCoverBlob(url);
    assert.ok(hit, 'Cached cover must remain readable offline even after > 14 days');
    assert.equal(hit.stale, true, 'Entry older than 14 days must report stale: true');
    assert.equal(hit.blob.size, 2048);
    assert.equal(cache.hasPersistentCoverHitSync(url), true, 'Stale offline read must NOT evict the entry');

    const stats = await cache.getPersistentCoverCacheStats();
    assert.equal(stats.count, 1);
    assert.equal(stats.totalBytes, 2048);

    // Fresh check before 14d
    const freshUrl = '/api/music/catalog/v1/youtube_music/art/fresh-cover';
    await cache.putPersistentCoverBlob(freshUrl, makeBlob(1024));
    const freshHit = await cache.getPersistentCoverBlob(freshUrl);
    assert.ok(freshHit);
    assert.equal(freshHit.stale, false);
  } finally {
    Date.now = prevDateNow;
    globalThis.caches = prevCaches;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
  }
});

test('3. Strict LRU eviction (>250 entries and >25 MB) + read promotion', async () => {
  const prevCaches = globalThis.caches;
  const fakeStorage = createFakeCacheStorage();
  globalThis.caches = fakeStorage.api;

  try {
    const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });

    // Entry cap: insert 250 entries -> zero eviction; touch item 0; insert item 250 -> item 1 evicted, item 0 kept!
    for (let i = 0; i < 250; i += 1) {
      const ok = await cache.putPersistentCoverBlob(`/api/music/catalog/v1/youtube_music/art/k${i}`, makeBlob(128));
      assert.equal(ok, true);
    }
    let stats = await cache.getPersistentCoverCacheStats();
    assert.equal(stats.count, 250);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/k0'), true);

    // Promote k0 to MRU via read
    const readK0 = await cache.getPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/k0');
    assert.ok(readK0);

    // Insert 251st entry -> must evict k1 (oldest), preserving k0
    await cache.putPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/k250', makeBlob(128));
    stats = await cache.getPersistentCoverCacheStats();
    assert.equal(stats.count, 250);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/k0'), true, 'Recently read k0 must survive LRU eviction');
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/k1'), false, 'Oldest k1 must be evicted at 251st entry');
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/k250'), true);

    // Byte cap: clear and insert 6 x 5 MB = 30 MB (> 25 MB cap) -> must cap at <= 25 MB
    await cache.clearPersistentCoverCache();
    const fiveMb = 5 * 1024 * 1024;
    for (let i = 0; i < 6; i += 1) {
      await cache.putPersistentCoverBlob(`/api/music/catalog/v1/youtube_music/art/big${i}`, makeBlob(fiveMb));
    }
    stats = await cache.getPersistentCoverCacheStats();
    assert.ok(stats.totalBytes <= 25 * 1024 * 1024, `Total bytes ${stats.totalBytes} must stay <= 25 MB`);
    assert.equal(stats.count, 5);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/big0'), false, 'Oldest 5MB entry must be evicted');
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/big5'), true);
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('4. QuotaExceededError evicts oldest 25% and retries once without breaking reads or touching Layer 1', async () => {
  const prevCaches = globalThis.caches;
  const fakeStorage = createFakeCacheStorage();
  globalThis.caches = fakeStorage.api;

  try {
    const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });

    for (let i = 0; i < 8; i += 1) {
      await cache.putPersistentCoverBlob(`/api/music/catalog/v1/youtube_music/art/q${i}`, makeBlob(1024));
    }

    let failedOnce = false;
    fakeStorage.setPutHook(({ key }) => {
      if (key.includes('/q-new') && !failedOnce) {
        failedOnce = true;
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    });

    const ok = await cache.putPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/q-new', makeBlob(1024));
    assert.equal(ok, true, 'Retry after 25% oldest eviction must succeed');
    assert.equal(failedOnce, true);

    // 25% of 8 = 2 oldest (q0, q1) evicted; q2..q7 + q-new remain (7 total)
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/q0'), false);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/q1'), false);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/q2'), true);
    assert.equal(cache.hasPersistentCoverHitSync('/api/music/catalog/v1/youtube_music/art/q-new'), true);
    const readSurviving = await cache.getPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/q2');
    assert.ok(readSurviving && readSurviving.blob.size === 1024);

    // If retry also throws QuotaExceededError, must return false gracefully without breaking surviving entries
    fakeStorage.setPutHook(({ key }) => {
      if (key.includes('/q-fail')) {
        const err = new Error('Still full');
        err.name = 'QuotaExceededError';
        throw err;
      }
    });
    const failedOk = await cache.putPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/q-fail', makeBlob(1024));
    assert.equal(failedOk, false);
    assert.ok(await cache.getPersistentCoverBlob('/api/music/catalog/v1/youtube_music/art/q-new'));
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('5. Safe Mode synchronous cleanup increments cacheEpoch, clears RAM, rejects stale writes & deletes only Layer 2', async () => {
  const prevCaches = globalThis.caches;
  const fakeStorage = createFakeCacheStorage();
  globalThis.caches = fakeStorage.api;

  try {
    const cleanups = [];
    const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: (fn) => cleanups.push(fn) },
    });
    assert.equal(cleanups.length, 1);

    const url = '/api/music/catalog/v1/youtube_music/art/safe-item';
    const epochBefore = cache.getPersistentCoverCacheEpoch();
    assert.equal(await cache.putPersistentCoverBlob(url, makeBlob(512), epochBefore), true);
    assert.equal(cache.hasPersistentCoverHitSync(url), true);

    // Trigger synchronous Safe Mode cleanup
    cleanups[0]();
    assert.equal(cache.getPersistentCoverCacheEpoch(), epochBefore + 1, 'cacheEpoch must advance synchronously');
    assert.equal(cache.hasPersistentCoverHitSync(url), false, 'RAM index must clear synchronously');

    // Stale expectedEpoch write must be rejected
    assert.equal(await cache.putPersistentCoverBlob(url, makeBlob(512), epochBefore), false);
    assert.equal(cache.hasPersistentCoverHitSync(url), false);

    // Wait microtask for caches.delete
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(fakeStorage.deletedBuckets, ['imagex-music-cover-cache-v1']);
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('6. Debounced flush on visibilitychange/pagehide, cold reload hydration, index rebuild & listener dedup', async () => {
  const prevCaches = globalThis.caches;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const fakeStorage = createFakeCacheStorage();
  const fakeDoc = makeEventTarget();
  const fakeWin = makeEventTarget();
  globalThis.caches = fakeStorage.api;
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;

  try {
    const cache1 = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });
    await cache1.hydratePersistentCoverIndex();
    await cache1.hydratePersistentCoverIndex();
    assert.equal(fakeDoc.count('visibilitychange'), 1, 'Must not attach duplicate visibilitychange listeners');
    assert.equal(fakeWin.count('pagehide'), 1, 'Must not attach duplicate pagehide listeners');

    const url = '/api/music/metadata/covers/' + 'a'.repeat(64) + '.jpg';
    await cache1.putPersistentCoverBlob(url, makeBlob(777, 'image/jpeg', 0x55));

    // Flush via visibilitychange hidden
    fakeDoc.visibilityState = 'hidden';
    fakeDoc.dispatch('visibilitychange');
    await new Promise((r) => setTimeout(r, 20));

    // Cold reload: fresh module instance over same CacheStorage
    const cache2 = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });
    await cache2.hydratePersistentCoverIndex();
    assert.equal(cache2.hasPersistentCoverHitSync(url), true, 'Cold reload must restore index from Cache API');
    const hit2 = await cache2.getPersistentCoverBlob(url);
    assert.ok(hit2 && hit2.blob.size === 777);

    // Simulate missing/corrupt index -> rebuild from Cache API headers
    const bucket = fakeStorage.buckets.get('imagex-music-cover-cache-v1');
    bucket.delete('/__imagex_persistent_cover_index_v1__');
    const cache3 = transpileAndLoad('frontend-mobile-preview/src/services/musicPersistentCoverCache.ts', {
      './musicSafetyCleanup': { registerMusicSafetyCleanup: () => {} },
    });
    await cache3.hydratePersistentCoverIndex();
    assert.equal(cache3.hasPersistentCoverHitSync(url), true, 'Must rebuild index from headers if index entry is missing');
  } finally {
    globalThis.caches = prevCaches;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('7. sw.js bumped to v63, precaches /app-icon.png, preserves imagex-music-cover-cache-v1 & useMusicStore hydrates index at boot', () => {
  const swSrc = read('frontend-mobile-preview/public/sw.js');
  assert.ok(swSrc.includes("const APP_SHELL_CACHE = 'imagex-app-shell-v63'"), 'sw.js must bump APP_SHELL_CACHE to v63');
  assert.ok(swSrc.includes("'/app-icon.png'"), 'sw.js AUXILIARY_PRECACHE must include /app-icon.png');
  assert.ok(
    swSrc.includes("key.startsWith('imagex-app-shell-')"),
    'sw.js activate handler must only purge imagex-app-shell-* keys, preserving imagex-music-cover-cache-v1',
  );
  assert.ok(
    !swSrc.includes("caches.delete('imagex-music-cover-cache-v1')") &&
    !swSrc.includes('caches.delete(MUSIC_PERSISTENT_COVER_CACHE_NAME)'),
    'sw.js must never delete Layer 2 cover cache',
  );
  const storeSrc = read('frontend-mobile-preview/src/store/useMusicStore.ts');
  assert.ok(storeSrc.includes('hydratePersistentCoverIndex()'), 'useMusicStore must invoke hydratePersistentCoverIndex() during hydrateOfflineLibrary');
});
