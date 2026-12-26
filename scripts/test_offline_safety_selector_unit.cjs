const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const front = path.join(root, 'frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules', 'esbuild'));

function createFakeIndexedDb() {
  const dbs = new Map();

  function makeReq(executor) {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      try {
        executor(req);
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') req.onerror({ target: req });
      }
    });
    return req;
  }

  function makeStoreApi(storeMap, keyPath) {
    return {
      get(key) {
        return makeReq((req) => {
          req.result = storeMap.has(key) ? structuredClone(storeMap.get(key)) : undefined;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      getAll() {
        return makeReq((req) => {
          req.result = Array.from(storeMap.values()).map((v) => structuredClone(v));
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      put(value, explicitKey) {
        const key = keyPath ? value[keyPath] : explicitKey;
        storeMap.set(key, structuredClone(value));
        return makeReq((req) => {
          req.result = key;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      delete(key) {
        storeMap.delete(key);
        return makeReq((req) => {
          req.result = undefined;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
    };
  }

  function ensureDb(name) {
    if (!dbs.has(name)) {
      dbs.set(name, { stores: new Map(), keyPaths: new Map() });
    }
    return dbs.get(name);
  }

  return {
    _dbs: dbs,
    open(name) {
      return makeReq((req) => {
        const isNew = !dbs.has(name);
        const entry = ensureDb(name);
        const dbApi = {
          objectStoreNames: {
            contains: (storeName) => entry.stores.has(storeName),
          },
          createObjectStore(storeName, opts = {}) {
            if (!entry.stores.has(storeName)) {
              entry.stores.set(storeName, new Map());
              entry.keyPaths.set(storeName, opts.keyPath || null);
            }
            return makeStoreApi(entry.stores.get(storeName), opts.keyPath || null);
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
              },
              objectStore(storeName) {
                if (!names.includes(storeName)) {
                  throw new Error(`Store ${storeName} not in transaction [${names.join(', ')}]`);
                }
                if (!entry.stores.has(storeName)) {
                  entry.stores.set(storeName, new Map());
                }
                return makeStoreApi(entry.stores.get(storeName), entry.keyPaths.get(storeName));
              },
            };
            setTimeout(() => {
              if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx });
            }, 0);
            return tx;
          },
          close() {},
        };
        req.result = dbApi;
        if (isNew && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') {
          req.onsuccess({ target: req });
        }
      });
    },
  };
}

function setupRuntime() {
  const lsMap = new Map();
  const ssMap = new Map();
  const events = [];
  global.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
    clear: () => lsMap.clear(),
  };
  global.sessionStorage = {
    getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: (k) => ssMap.delete(k),
    clear: () => ssMap.clear(),
  };
  global.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  global.window = global;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.dispatchEvent = (ev) => {
    events.push(ev?.type || String(ev));
    return true;
  };
  global.window.location = {
    hostname: 'localhost',
    port: '5173',
    origin: 'http://localhost:5173',
    href: 'http://localhost:5173/',
  };
  global.window.history = { replaceState: () => {}, pushState: () => {} };
  global.document = {
    body: { classList: { add: () => {}, remove: () => {}, contains: () => false } },
    title: '',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, setAttribute: () => {} }),
  };
  global.navigator = { mediaSession: null, userAgent: 'node-test' };
  global.BroadcastChannel = class MockBroadcastChannel {
    postMessage() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  };
  const fakeIdb = createFakeIndexedDb();
  global.indexedDB = fakeIdb;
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
  return { events, fakeIdb };
}

function loadBundle() {
  const runtime = setupRuntime();
  const entry = `
    export {
      resolveEffectiveIsNsfw,
      reconcileOfflineSafetyFromCatalog,
      useContentSafetyStore,
    } from './src/store/useContentSafetyStore.ts';
    export { useAppStore } from './src/store/useAppStore.ts';
    export { backendApi } from './src/services/realApi.ts';
    export {
      OFFLINE_PHOTOS_CHANGED_EVENT,
      listOfflinePhotoAlbums,
      updateOfflinePhotoAlbumSafety,
      reconcileOfflinePhotoAlbumSafety,
    } from './src/services/photoOfflineDb.ts';
    export {
      VIDEO_OFFLINE_CHANGED_EVENT,
      updateOfflineVideoSafety,
      reconcileOfflineVideoSafety,
    } from './src/services/videoOfflineDb.ts';
  `;
  const built = esbuild.buildSync({
    stdin: { contents: entry, resolveDir: front, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const mod = new Module('offline-safety-selector-test');
  mod.paths = Module._nodeModulePaths(front);
  mod._compile(built.outputFiles[0].text, path.join(front, 'offline-safety-selector-test.cjs'));
  return { exports: mod.exports, ...runtime };
}

async function seedPhotoAlbum(fakeIdb, record, originalsEntry) {
  const db = await new Promise((resolve, reject) => {
    const req = fakeIdb.open('imagex-offline-photos', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('albums', { keyPath: 'id' });
      req.result.createObjectStore('originals');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve) => {
    const tx = db.transaction(['albums', 'originals'], 'readwrite');
    tx.objectStore('albums').put(record);
    if (originalsEntry !== undefined) {
      tx.objectStore('originals').put(originalsEntry, record.id);
    }
    tx.oncomplete = resolve;
  });
}

async function seedVideoRecord(fakeIdb, record) {
  const db = await new Promise((resolve, reject) => {
    const req = fakeIdb.open('imagex-offline-videos', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('videos', { keyPath: 'id' });
      req.result.createObjectStore('blobs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve) => {
    const tx = db.transaction(['videos'], 'readwrite');
    tx.objectStore('videos').put(record);
    tx.oncomplete = resolve;
  });
}

function readRawVideoRecord(fakeIdb, id) {
  return fakeIdb._dbs.get('imagex-offline-videos')?.stores.get('videos')?.get(id);
}

test('resolveEffectiveIsNsfw honors store overrides over stale offline manifest flags', () => {
  const { exports } = loadBundle();
  const { resolveEffectiveIsNsfw } = exports;

  assert.equal(
    resolveEffectiveIsNsfw(
      'albums',
      'album-1',
      { isNsfw: false, override: 'auto' },
      { albums: { 'album-1': 'nsfw' } },
      false,
    ),
    true,
  );
  assert.equal(
    resolveEffectiveIsNsfw(
      'albums',
      'album-2',
      { isNsfw: true, override: 'auto' },
      { albums: { 'album-2': 'sfw' } },
      true,
    ),
    false,
  );
  // Domain/folder-level online NSFW without direct override -> resolves true via safetyMeta
  assert.equal(
    resolveEffectiveIsNsfw('albums', 'album-3', { isNsfw: true, override: 'auto' }, { albums: {} }, false),
    true,
  );
  assert.equal(
    resolveEffectiveIsNsfw('albums', 'album-4', undefined, { albums: {} }, true),
    true,
  );
  assert.equal(
    resolveEffectiveIsNsfw('albums', 'album-5', undefined, { albums: {} }, false),
    false,
  );
});

test('updateOfflinePhotoAlbumSafety updates manifest while keeping originals store strictly invariant', async () => {
  const { exports, events, fakeIdb } = loadBundle();
  const {
    OFFLINE_PHOTOS_CHANGED_EVENT,
    listOfflinePhotoAlbums,
    updateOfflinePhotoAlbumSafety,
    reconcileOfflinePhotoAlbumSafety,
  } = exports;

  const coverBytes = new Uint8Array([1, 2, 3, 4]).buffer;
  const originalsPayload = [{ bytes: new Uint8Array([5, 6, 7]).buffer, type: 'image/jpeg' }];
  await seedPhotoAlbum(
    fakeIdb,
    {
      id: 'alb-payton',
      title: 'Payton Preslee',
      revision: 'rev-1',
      coverIndex: 0,
      isNsfw: false,
      totalBytes: 752700000,
      cover: { bytes: coverBytes, type: 'image/jpeg' },
      photos: [{ id: 'p1', title: '1' }],
    },
    originalsPayload,
  );

  const originalsBefore = Array.from(
    fakeIdb._dbs.get('imagex-offline-photos').stores.get('originals').entries(),
  );

  assert.equal(await updateOfflinePhotoAlbumSafety('non-existent', true), false);
  assert.equal(events.length, 0);
  assert.equal(await updateOfflinePhotoAlbumSafety('alb-payton', false), false);
  assert.equal(events.length, 0);

  // Whitespace-padded ID should still match trimmed primary key
  assert.equal(await updateOfflinePhotoAlbumSafety('  alb-payton  ', true), true);
  assert.deepEqual(events, [OFFLINE_PHOTOS_CHANGED_EVENT]);

  const albumsAfter = await listOfflinePhotoAlbums();
  assert.equal(albumsAfter.length, 1);
  assert.equal(albumsAfter[0].isNsfw, true);
  assert.equal(albumsAfter[0].totalBytes, 752700000);

  const changed = await reconcileOfflinePhotoAlbumSafety((id) => (id === 'alb-payton' ? false : undefined));
  assert.equal(changed, 1);
  assert.equal(events.length, 2);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, false);

  // Strictly verify originals store keys & values were never touched
  const originalsAfter = Array.from(
    fakeIdb._dbs.get('imagex-offline-photos').stores.get('originals').entries(),
  );
  assert.deepEqual(originalsAfter, originalsBefore);
});

test('setEntityOverride syncs albums and videos across nsfw -> sfw -> auto (both true and false) and rejects cleanly on API error', async () => {
  const { exports, events, fakeIdb } = loadBundle();
  const {
    useContentSafetyStore,
    useAppStore,
    backendApi,
    listOfflinePhotoAlbums,
    VIDEO_OFFLINE_CHANGED_EVENT,
  } = exports;

  await seedPhotoAlbum(fakeIdb, {
    id: 'alb-toggle',
    title: 'Toggle Album',
    revision: 'r1',
    coverIndex: 0,
    isNsfw: false,
    cover: { bytes: new Uint8Array([9]).buffer, type: 'image/jpeg' },
    photos: [],
  });
  await seedVideoRecord(fakeIdb, {
    id: 'vid-toggle',
    title: 'Toggle Video',
    isNsfw: false,
    totalBytes: 12345,
  });

  const serverOverrides = { albums: {}, videos: {} };
  let failNextApi = false;
  backendApi.setContentSafetyOverride = async (type, id, state) => {
    if (failNextApi) {
      failNextApi = false;
      throw new Error('network_down');
    }
    if (state === 'auto') delete serverOverrides[type][id];
    else serverOverrides[type][id] = state;
    return { revision: 2 };
  };
  backendApi.fetchContentSafetyOverrides = async () => ({
    overrides: structuredClone(serverOverrides),
    learnedDomains: {},
  });

  useAppStore.setState({
    albums: [
      { id: 'alb-toggle', title: 'Toggle Album', contentSafety: { isNsfw: true, override: 'auto', reason: 'domain' } },
    ],
    videos: [
      { id: 'vid-toggle', title: 'Toggle Video', contentSafety: { isNsfw: false, override: 'auto', reason: 'clean' } },
    ],
    syncBackendData: async () => {},
  });
  useContentSafetyStore.setState({ enabled: false, hydrated: true });

  // Album: nsfw -> sfw -> auto (auto resolves to online isNsfw: true)
  assert.equal((await useContentSafetyStore.getState().setEntityOverride('albums', 'alb-toggle', 'nsfw')).ok, true);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, true);

  assert.equal((await useContentSafetyStore.getState().setEntityOverride('albums', 'alb-toggle', 'sfw')).ok, true);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, false);

  assert.equal((await useContentSafetyStore.getState().setEntityOverride('albums', 'alb-toggle', 'auto')).ok, true);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, true);

  // Video: nsfw -> auto (auto resolves to online isNsfw: false)
  assert.equal((await useContentSafetyStore.getState().setEntityOverride('videos', 'vid-toggle', 'nsfw')).ok, true);
  assert.equal(readRawVideoRecord(fakeIdb, 'vid-toggle').isNsfw, true);
  assert.ok(events.includes(VIDEO_OFFLINE_CHANGED_EVENT));

  assert.equal((await useContentSafetyStore.getState().setEntityOverride('videos', 'vid-toggle', 'auto')).ok, true);
  assert.equal(readRawVideoRecord(fakeIdb, 'vid-toggle').isNsfw, false);

  // API rejection must NOT mutate IndexedDB (zero optimistic drift)
  failNextApi = true;
  const failed = await useContentSafetyStore.getState().setEntityOverride('videos', 'vid-toggle', 'nsfw');
  assert.equal(failed.ok, false);
  assert.equal(readRawVideoRecord(fakeIdb, 'vid-toggle').isNsfw, false);
});

test('loadOverrides() and reconcileOfflineSafetyFromCatalog() heal stale offline albums & videos on boot without setEntityOverride', async () => {
  const { exports, fakeIdb } = loadBundle();
  const {
    useContentSafetyStore,
    useAppStore,
    backendApi,
    listOfflinePhotoAlbums,
    reconcileOfflineSafetyFromCatalog,
  } = exports;

  await seedPhotoAlbum(fakeIdb, {
    id: 'alb-stale',
    title: 'Stale Album',
    revision: 'r1',
    coverIndex: 0,
    isNsfw: false,
    cover: { bytes: new Uint8Array([1]).buffer, type: 'image/jpeg' },
    photos: [],
  });
  await seedPhotoAlbum(fakeIdb, {
    id: 'alb-domain-nsfw',
    title: 'Domain Rule Album',
    revision: 'r1',
    coverIndex: 0,
    isNsfw: false,
    cover: { bytes: new Uint8Array([2]).buffer, type: 'image/jpeg' },
    photos: [],
  });
  await seedVideoRecord(fakeIdb, {
    id: 'vid-stale',
    title: 'Stale Video',
    isNsfw: false,
    totalBytes: 100,
  });

  backendApi.fetchContentSafetyOverrides = async () => ({
    overrides: {
      albums: { 'alb-stale': 'nsfw' },
      videos: { 'vid-stale': 'nsfw' },
    },
    learnedDomains: {},
  });

  // Boot case 1: loadOverrides runs BEFORE syncAlbums populates catalog
  useAppStore.setState({ albums: [], videos: [] });
  useContentSafetyStore.setState({ enabled: false, hydrated: true });
  await useContentSafetyStore.getState().loadOverrides();
  // Allow background fire-and-forget reconcile to settle
  await new Promise((r) => setTimeout(r, 25));

  const afterLoad = await listOfflinePhotoAlbums();
  assert.equal(afterLoad.find((a) => a.id === 'alb-stale').isNsfw, true);
  assert.equal(readRawVideoRecord(fakeIdb, 'vid-stale').isNsfw, true);
  // Domain-rule album had no direct override and catalog was empty -> untouched so far
  assert.equal(afterLoad.find((a) => a.id === 'alb-domain-nsfw').isNsfw, false);

  // Boot case 2: syncAlbums finishes later and reconcileOfflineSafetyFromCatalog runs
  useAppStore.setState({
    albums: [
      { id: 'alb-domain-nsfw', title: 'Domain Rule Album', contentSafety: { isNsfw: true, override: 'auto', reason: 'domain' } },
    ],
  });
  await reconcileOfflineSafetyFromCatalog(useContentSafetyStore.getState().overrides);
  const afterCatalogSync = await listOfflinePhotoAlbums();
  assert.equal(afterCatalogSync.find((a) => a.id === 'alb-domain-nsfw').isNsfw, true);
});

test('Safe Mode ON: setEntityOverride updates offline IDB for nsfw and fails closed on auto', async () => {
  const { exports, fakeIdb } = loadBundle();
  const { useContentSafetyStore, backendApi, listOfflinePhotoAlbums } = exports;

  await seedPhotoAlbum(fakeIdb, {
    id: 'alb-locked',
    title: 'Locked Album',
    revision: 'r1',
    coverIndex: 0,
    isNsfw: false,
    cover: { bytes: new Uint8Array([3]).buffer, type: 'image/jpeg' },
    photos: [],
  });

  backendApi.setContentSafetyOverride = async () => ({ revision: 9 });
  useContentSafetyStore.setState({ enabled: true, hydrated: true });

  assert.equal((await useContentSafetyStore.getState().setEntityOverride('albums', 'alb-locked', 'nsfw')).ok, true);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, true);

  // Flip to false manually, then verify locked + 'auto' fails closed to true
  await exports.updateOfflinePhotoAlbumSafety('alb-locked', false);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, false);

  assert.equal((await useContentSafetyStore.getState().setEntityOverride('albums', 'alb-locked', 'auto')).ok, true);
  assert.equal((await listOfflinePhotoAlbums())[0].isNsfw, true);
});

test('GalleryView, OfflinePhotoView, and VideosView wire resolveEffectiveIsNsfw and badge/selector parity', () => {
  const gallerySrc = fs.readFileSync(path.join(front, 'src/components/views/GalleryView.tsx'), 'utf8');
  const offlinePhotoSrc = fs.readFileSync(path.join(front, 'src/components/views/OfflinePhotoView.tsx'), 'utf8');
  const videosSrc = fs.readFileSync(path.join(front, 'src/components/views/VideosView.tsx'), 'utf8');

  assert.match(gallerySrc, /resolveEffectiveIsNsfw\(/);
  assert.match(gallerySrc, /reconcileOfflineSafetyFromCatalog\(/);
  assert.match(gallerySrc, /if \(isAlbumEffectiveNsfw\(a\)\) nsfw\+\+;/);
  assert.match(gallerySrc, /const effectiveNsfw = isAlbumEffectiveNsfw\(album\);/);
  assert.match(gallerySrc, /safetyMeta=\{onlineAlbumById\.get\(album\.id\)\?\.contentSafety \?\? album\.contentSafety\}/);

  assert.match(offlinePhotoSrc, /resolveEffectiveIsNsfw\(/);
  assert.match(offlinePhotoSrc, /OFFLINE_PHOTOS_CHANGED_EVENT/);
  assert.match(offlinePhotoSrc, /if \(safetyFilter === 'sfw'\) return !effectiveNsfw;/);

  assert.match(videosSrc, /resolveEffectiveIsNsfw\(/);
  assert.match(videosSrc, /reconcileOfflineSafetyFromCatalog\(/);
  assert.match(videosSrc, /displayVideos\.filter\(v => isVideoEffectiveNsfw\(v\)\)\.length/);
  assert.match(videosSrc, /const effectiveNsfw = isVideoEffectiveNsfw\(v\);/);
  assert.match(videosSrc, /safetyMeta=\{onlineVideoById\.get\(video\.id\)\?\.contentSafety \?\? \(video as any\)\.contentSafety\}/);
});
