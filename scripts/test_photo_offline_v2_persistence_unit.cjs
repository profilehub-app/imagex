/**
 * Unit tests for IndexedDB v2 incremental photo offline saves (INV-025):
 * 1. Incremental per-photo commit into photo_items + pending_tasks (no RAM array accumulation)
 * 2. Simulated crash/reload -> hydratePendingOfflinePhotoSaves restores paused X/Y -> resume downloads only missing
 * 3. Revision reconciliation retains valid SHA-256 photo_items, deletes obsolete keys, fetches only new ones
 * 4. verifyImageBytesHeader accepts JPEG/PNG/GIF/WebP/BMP/TIFF/AVIF/HEIC and rejects <16B/HTML/JSON/corrupt (zero Image.decode)
 * 5. saveEpochs anti-resurrection on cancel/remove + sweepOrphanPhotoItems GC
 * 6. Single active queue (1 running, 2nd queued, auto-promotion)
 * 7. Non-destructive QuotaExceededError pause preserving saved photos + cancel cleanup
 * 8. v1 backwards compatibility (originals store read/summary/remove)
 * 9. Safe Mode suspendNsfwOfflinePhotoSaves + NotificationBellButton amber paused badge contract
 *
 * Run with: node --test scripts/test_photo_offline_v2_persistence_unit.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(repoRoot, 'frontend-mobile-preview');

function loadEsbuild() {
  return require(path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js'));
}

function makeFakeIdbKeyRange() {
  return {
    bound(lower, upper) {
      return { _kind: 'bound', lower, upper };
    },
  };
}

function createFakeIndexedDbV2(options = {}) {
  const dbs = new Map();
  let quotaErrorOnNextItemPut = false;
  let quotaErrorPredicate = null;

  function matchesRange(key, range) {
    if (!range) return true;
    if (range._kind === 'bound' && typeof key === 'string') {
      return key >= range.lower && key <= range.upper;
    }
    return key === range;
  }

  function cloneValue(val) {
    if (val === undefined || val === null) return val;
    if (val instanceof ArrayBuffer) return val.slice(0);
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength));
    }
    if (Array.isArray(val)) return val.map(cloneValue);
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = cloneValue(v);
      }
      return out;
    }
    return val;
  }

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

  function makeStoreApi(entry, storeName, tx) {
    const storeMap = entry.stores.get(storeName);
    const keyPath = entry.keyPaths.get(storeName);
    return {
      get(key) {
        return makeReq((req) => {
          req.result = storeMap.has(key) ? cloneValue(storeMap.get(key)) : undefined;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      getAll() {
        return makeReq((req) => {
          req.result = Array.from(storeMap.values()).map(cloneValue);
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      getAllKeys(range) {
        return makeReq((req) => {
          const keys = [];
          for (const k of storeMap.keys()) {
            if (matchesRange(k, range)) keys.push(k);
          }
          req.result = keys;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      put(value, explicitKey) {
        const key = keyPath ? value[keyPath] : explicitKey;
        return makeReq((req) => {
          if (tx._aborted) return;
          if (
            storeName === 'photo_items' &&
            (quotaErrorOnNextItemPut || (quotaErrorPredicate && quotaErrorPredicate(key)))
          ) {
            quotaErrorOnNextItemPut = false;
            const err = new DOMException('Quota exceeded', 'QuotaExceededError');
            tx.error = err;
            tx._aborted = true;
            req.error = err;
            if (typeof req.onerror === 'function') req.onerror({ target: req });
            if (typeof tx.onerror === 'function') tx.onerror({ target: tx });
            return;
          }
          storeMap.set(key, cloneValue(value));
          tx._pendingWrites.push({ storeName, key });
          req.result = key;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
      delete(keyOrRange) {
        return makeReq((req) => {
          if (tx._aborted) return;
          if (keyOrRange && typeof keyOrRange === 'object' && keyOrRange._kind === 'bound') {
            for (const k of Array.from(storeMap.keys())) {
              if (matchesRange(k, keyOrRange)) storeMap.delete(k);
            }
          } else {
            storeMap.delete(keyOrRange);
          }
          req.result = undefined;
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
      },
    };
  }

  function ensureDb(name) {
    if (!dbs.has(name)) {
      dbs.set(name, { version: 0, stores: new Map(), keyPaths: new Map() });
    }
    return dbs.get(name);
  }

  return {
    _dbs: dbs,
    _failNextPhotoPutWithQuota() {
      quotaErrorOnNextItemPut = true;
    },
    _setQuotaPredicate(fn) {
      quotaErrorPredicate = fn;
    },
    _seedV1Album(name, albumRecord, originalsArray) {
      const entry = ensureDb(name);
      if (!entry.stores.has('albums')) {
        entry.stores.set('albums', new Map());
        entry.keyPaths.set('albums', 'id');
      }
      if (!entry.stores.has('originals')) {
        entry.stores.set('originals', new Map());
        entry.keyPaths.set('originals', null);
      }
      entry.version = 1;
      entry.stores.get('albums').set(albumRecord.id, cloneValue(albumRecord));
      entry.stores.get('originals').set(albumRecord.id, cloneValue(originalsArray));
    },
    _dumpStore(name, storeName) {
      const entry = dbs.get(name);
      if (!entry || !entry.stores.has(storeName)) return new Map();
      return entry.stores.get(storeName);
    },
    open(name, version = 1) {
      return makeReq((req) => {
        const entry = ensureDb(name);
        const needsUpgrade = version > entry.version;
        const dbApi = {
          objectStoreNames: {
            contains: (storeName) => entry.stores.has(storeName),
          },
          createObjectStore(storeName, opts = {}) {
            if (!entry.stores.has(storeName)) {
              entry.stores.set(storeName, new Map());
              entry.keyPaths.set(storeName, opts.keyPath || null);
            }
            return makeStoreApi(entry, storeName, { _aborted: false, _pendingWrites: [] });
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const snapshots = new Map();
            for (const n of names) {
              if (entry.stores.has(n)) {
                snapshots.set(n, new Map(entry.stores.get(n)));
              }
            }
            const tx = {
              error: null,
              _aborted: false,
              _pendingWrites: [],
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (tx._aborted) return;
                tx._aborted = true;
                for (const [n, snap] of snapshots.entries()) {
                  entry.stores.set(n, snap);
                }
                if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
              },
              objectStore(storeName) {
                if (!names.includes(storeName)) {
                  throw new Error(`Store ${storeName} not in transaction [${names.join(', ')}]`);
                }
                return makeStoreApi(entry, storeName, tx);
              },
            };
            setTimeout(() => {
              if (!tx._aborted && typeof tx.oncomplete === 'function') {
                tx.oncomplete({ target: tx });
              }
            }, 5);
            return tx;
          },
          close() {},
        };
        req.result = dbApi;
        if (needsUpgrade && !options.skipUpgrade && typeof req.onupgradeneeded === 'function') {
          entry.version = version;
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') {
          req.onsuccess({ target: req });
        }
      });
    },
  };
}

function makeHex(char) {
  return char.repeat(64);
}

function makePng(extraByte = 1) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, extraByte, 0x00, 0x00, 0x00, 0x01,
  ]).buffer;
}

function makeJpeg() {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00,
  ]).buffer;
}

function makeGif(ver = '9') {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, ver.charCodeAt(0), 0x61,
    0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00,
    0x00, 0x00, 0xff, 0xff, 0xff, 0x2c,
  ]).buffer;
}

function makeWebp() {
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    0x0c, 0x00, 0x00, 0x00,
  ]).buffer;
}

function makeBmp() {
  return new Uint8Array([
    0x42, 0x4d, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x36, 0x00, 0x00, 0x00, 0x28, 0x00,
    0x00, 0x00, 0x01, 0x00,
  ]).buffer;
}

function makeTiff(littleEndian = true) {
  const hdr = littleEndian ? [0x49, 0x49, 0x2a, 0x00] : [0x4d, 0x4d, 0x00, 0x2a];
  return new Uint8Array([
    ...hdr, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]).buffer;
}

function makeIsoBmff(brand = 'avif') {
  const b = brand.split('').map((c) => c.charCodeAt(0));
  return new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    ...b, 0x00, 0x00, 0x00, 0x00,
    ...b, 0x6d, 0x69, 0x66, 0x31,
  ]).buffer;
}

async function bundleFreshPhotoModule(tag) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `imagex-photo-v2-${tag}-`));
  const outfile = path.join(tmpDir, 'photoOfflineDb.mjs');
  const esbuild = loadEsbuild();
  await esbuild.build({
    entryPoints: [path.join(frontendRoot, 'src', 'services', 'photoOfflineDb.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    outfile,
  });
  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}_${Math.random()}`);
  return { mod, tmpDir };
}

async function withEnv(fakeIdb, fn) {
  const origWindow = globalThis.window;
  const origIdb = globalThis.indexedDB;
  const origRange = globalThis.IDBKeyRange;
  const origFetch = globalThis.fetch;
  const origImage = globalThis.Image;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  let imageDecodeCalls = 0;
  const listeners = new Map();
  globalThis.indexedDB = fakeIdb;
  globalThis.IDBKeyRange = makeFakeIdbKeyRange();
  globalThis.window = {
    setTimeout: (cb, ms, ...args) => setTimeout(cb, Math.min(ms || 0, 5), ...args),
    clearTimeout,
    dispatchEvent() {},
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
    isSecureContext: false,
  };
  globalThis.Image = class ForbiddenImage {
    constructor() {
      imageDecodeCalls += 1;
    }
    decode() {
      imageDecodeCalls += 1;
      return Promise.reject(new Error('Image.decode() must NOT be called'));
    }
  };
  URL.createObjectURL = () => `blob:mock/${Math.random()}`;
  URL.revokeObjectURL = () => {};

  try {
    await fn({ getImageDecodeCalls: () => imageDecodeCalls });
  } finally {
    globalThis.window = origWindow;
    globalThis.indexedDB = origIdb;
    globalThis.IDBKeyRange = origRange;
    globalThis.fetch = origFetch;
    globalThis.Image = origImage;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
}

async function waitUntil(pred, timeoutMs = 4000, msg = 'condition timed out') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(msg);
}

test('verifyImageBytesHeader validates magic bytes for all formats and rejects invalid payloads without Image.decode', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('magic');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async ({ getImageDecodeCalls }) => {
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeJpeg(), 'image/jpeg'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makePng(), 'image/png'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeGif('7'), 'image/gif'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeGif('9'), 'image/gif'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeWebp(), 'image/webp'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeBmp(), 'image/bmp'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeTiff(true), 'image/tiff'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeTiff(false), 'image/tiff'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeIsoBmff('avif'), 'image/avif'));
      assert.doesNotThrow(() => mod.verifyImageBytesHeader(makeIsoBmff('heic'), 'image/heic'));

      assert.throws(() => mod.verifyImageBytesHeader(new Uint8Array(10).buffer, 'image/png'), /photo_incomplete/);
      const htmlBuf = new TextEncoder().encode('<!DOCTYPE html><html><body>blocked</body></html>').buffer;
      assert.throws(() => mod.verifyImageBytesHeader(htmlBuf, 'image/jpeg'), /invalid_image_type/);
      const jsonBuf = new TextEncoder().encode('  {"error":"rate_limited_payload"}').buffer;
      assert.throws(() => mod.verifyImageBytesHeader(jsonBuf, 'image/jpeg'), /invalid_image_type/);
      const garbage = new Uint8Array(32).fill(0xaa).buffer;
      assert.throws(() => mod.verifyImageBytesHeader(garbage, 'image/jpeg'), /decode_failed/);

      assert.equal(getImageDecodeCalls(), 0, 'verifyImageBytesHeader must never instantiate Image or call decode()');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('incremental v2 save, simulated crash/reload hydration, and resume downloads only missing photos', async () => {
  const fakeIdb = createFakeIndexedDbV2();
  const albumId = 'alb-crash';
  const rev = makeHex('1');
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(makeHex);
  const manifest = {
    id: albumId,
    title: 'Crash Test Album',
    revision: rev,
    coverIndex: 0,
    isNsfw: false,
    photos: ids.map((id, i) => ({ id, title: `p${i}` })),
  };

  // Session 1: download 3 photos then simulate crash/pause on 4th
  const s1 = await bundleFreshPhotoModule('crash1');
  try {
    await withEnv(fakeIdb, async () => {
      let count = 0;
      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify(manifest), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const pid = ids.find((x) => s.includes(x));
        const idx = ids.indexOf(pid);
        if (idx >= 3) {
          return new Response(JSON.stringify({ detail: 'offline_photo_origin_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        count += 1;
        return new Response(makePng(idx + 1), { status: 200, headers: { 'Content-Type': 'image/png' } });
      };

      s1.mod.startOfflinePhotoSave(albumId, { title: manifest.title, photoCount: 6 });
      await waitUntil(() => {
        const snap = s1.mod.getOfflinePhotoSaveTask(albumId);
        return snap && snap.status === 'paused';
      }, 4000, 'Session 1 did not pause');

      assert.equal(count, 3);
      const itemsStore = fakeIdb._dumpStore('imagex-offline-photos', 'photo_items');
      assert.equal(itemsStore.size, 3, 'First 3 photos must already be committed in photo_items');
      const pendingStore = fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks');
      assert.ok(pendingStore.has(albumId), 'pending_tasks checkpoint must exist');
      s1.mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(s1.tmpDir, { recursive: true, force: true });
  }

  // Session 2: fresh module (simulates full PWA reload wiping all JS RAM)
  const s2 = await bundleFreshPhotoModule('crash2');
  try {
    await withEnv(fakeIdb, async () => {
      const hydrated = await s2.mod.hydratePendingOfflinePhotoSaves();
      assert.equal(hydrated, 1);
      const snapAfterReload = s2.mod.getOfflinePhotoSaveTask(albumId);
      assert.equal(snapAfterReload.status, 'paused', 'Reload hydration MUST stay strictly paused');
      assert.equal(snapAfterReload.saved, 3);
      assert.equal(snapAfterReload.total, 6);
      assert.match(snapAfterReload.errorMessage || '', /3\/6/);

      const fetchedIds = [];
      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify(manifest), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const pid = ids.find((x) => s.includes(x));
        fetchedIds.push(pid);
        return new Response(makePng(ids.indexOf(pid) + 1), { status: 200, headers: { 'Content-Type': 'image/png' } });
      };

      s2.mod.resumeOfflinePhotoSave(albumId);
      await waitUntil(() => {
        const snap = s2.mod.getOfflinePhotoSaveTask(albumId);
        return snap && snap.status === 'completed';
      }, 4000, 'Session 2 did not complete');

      assert.deepEqual(fetchedIds.sort(), ids.slice(3).sort(), 'Resume must fetch ONLY the 3 missing photos');
      const albumsStore = fakeIdb._dumpStore('imagex-offline-photos', 'albums');
      assert.equal(albumsStore.get(albumId).storageFormat, 'v2_items');
      const pendingStore = fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks');
      assert.equal(pendingStore.size, 0, 'Completed album must clear pending_tasks');
      const summary = await s2.mod.getOfflinePhotoAlbumSummary(albumId);
      assert.equal(summary.photoCount, 6);
      assert.equal(summary.totalBytes, 6 * 24);
      const photo2 = await s2.mod.readOfflinePhoto(albumId, 2);
      assert.equal(new Uint8Array(photo2.bytes)[19], 3);
      s2.mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(s2.tmpDir, { recursive: true, force: true });
  }
});

test('revision reconciliation keeps still-valid SHA-256 photo_items, deletes obsolete, and fetches only new', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('rev');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const albumId = 'alb-rev';
      const idA = makeHex('a');
      const idB = makeHex('b');
      const idC = makeHex('c');
      const rev1 = makeHex('1');
      const rev2 = makeHex('2');
      let manifestCalls = 0;
      const fetchedIds = [];

      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          manifestCalls += 1;
          // Call 1 returns rev1 [A, B]; call 2 returns rev2 [A, C]; call 3+ confirms rev2
          const m = manifestCalls === 1
            ? { id: albumId, title: 'Rev Album', revision: rev1, coverIndex: 0, photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }] }
            : { id: albumId, title: 'Rev Album', revision: rev2, coverIndex: 0, photos: [{ id: idA, title: 'A' }, { id: idC, title: 'C' }] };
          return new Response(JSON.stringify(m), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const pid = [idA, idB, idC].find((x) => s.includes(x));
        fetchedIds.push(pid);
        return new Response(makePng(pid === idA ? 1 : pid === idB ? 2 : 3), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      };

      mod.startOfflinePhotoSave(albumId, { title: 'Rev Album', photoCount: 2 });
      await waitUntil(() => mod.getOfflinePhotoSaveTask(albumId)?.status === 'completed', 4000, 'rev save failed');

      assert.equal(fetchedIds.filter((x) => x === idA).length, 1, 'Valid photo A must be reused without re-download');
      assert.equal(fetchedIds.filter((x) => x === idC).length, 1, 'New photo C must be fetched');
      const itemsStore = fakeIdb._dumpStore('imagex-offline-photos', 'photo_items');
      assert.ok(itemsStore.has(`${albumId}::${idA}`));
      assert.ok(itemsStore.has(`${albumId}::${idC}`));
      assert.ok(!itemsStore.has(`${albumId}::${idB}`), 'Obsolete photo B must be deleted');
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('saveEpochs prevents late commit resurrection on cancel and sweepOrphanPhotoItems removes orphans', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('epoch');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const albumId = 'alb-cancel';
      const idA = makeHex('a');
      const idB = makeHex('b');
      const rev = makeHex('3');

      let releaseFetch;
      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify({
            id: albumId,
            title: 'Cancel Album',
            revision: rev,
            coverIndex: 0,
            photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Promise((resolve) => {
          releaseFetch = () => resolve(new Response(makePng(9), { status: 200, headers: { 'Content-Type': 'image/png' } }));
          init?.signal?.addEventListener('abort', () => {
            // Deliberately ignore abort briefly to simulate late in-flight response
          }, { once: true });
        });
      };

      mod.startOfflinePhotoSave(albumId, { title: 'Cancel Album', photoCount: 2 });
      await waitUntil(() => typeof releaseFetch === 'function', 3000, 'fetch did not start');
      mod.cancelOfflinePhotoSave(albumId);
      releaseFetch();
      await new Promise((r) => setTimeout(r, 80));

      const itemsStore = fakeIdb._dumpStore('imagex-offline-photos', 'photo_items');
      const pendingStore = fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks');
      assert.equal(itemsStore.size, 0, 'Late response must NOT resurrect photo_items after cancel');
      assert.equal(pendingStore.size, 0, 'pending_tasks must be cleared on cancel');

      // Seed orphan directly and verify GC removes it
      itemsStore.set(`orphan-album::${idA}`, { bytes: makePng(1), type: 'image/png' });
      const removed = await mod.sweepOrphanPhotoItems();
      assert.equal(removed, 1);
      assert.equal(itemsStore.size, 0);
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('single active queue runs 1 album at a time and promotes queued album automatically', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('queue');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const id1 = makeHex('1');
      const id2 = makeHex('2');
      const rev = makeHex('4');
      let activeOrder = [];
      let releaseAlb1;

      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.includes('/alb-q1/offline') && s.endsWith('/offline')) {
          activeOrder.push('alb-q1');
          return new Response(JSON.stringify({
            id: 'alb-q1', title: 'Q1', revision: rev, coverIndex: 0, photos: [{ id: id1, title: '1' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes('/alb-q2/offline') && s.endsWith('/offline')) {
          activeOrder.push('alb-q2');
          return new Response(JSON.stringify({
            id: 'alb-q2', title: 'Q2', revision: rev, coverIndex: 0, photos: [{ id: id2, title: '2' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes('alb-q1')) {
          return new Promise((resolve) => {
            releaseAlb1 = () => resolve(new Response(makePng(1), { status: 200, headers: { 'Content-Type': 'image/png' } }));
          });
        }
        return new Response(makePng(2), { status: 200, headers: { 'Content-Type': 'image/png' } });
      };

      mod.startOfflinePhotoSave('alb-q1', { title: 'Q1', photoCount: 1 });
      mod.startOfflinePhotoSave('alb-q2', { title: 'Q2', photoCount: 1 });
      await waitUntil(() => typeof releaseAlb1 === 'function', 3000, 'alb-q1 did not start');
      assert.equal(mod.getOfflinePhotoSaveTask('alb-q1').status, 'running');
      assert.equal(mod.getOfflinePhotoSaveTask('alb-q2').status, 'queued');
      assert.deepEqual(activeOrder, ['alb-q1'], 'alb-q2 must NOT start while alb-q1 is running');

      releaseAlb1();
      await waitUntil(
        () =>
          mod.getOfflinePhotoSaveTask('alb-q1')?.status === 'completed' &&
          mod.getOfflinePhotoSaveTask('alb-q2')?.status === 'completed',
        4000,
        'queued album did not auto-promote and complete',
      );
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QuotaExceededError pauses non-destructively preserving saved photos and resumes cleanly', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('quota');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const albumId = 'alb-quota';
      const idA = makeHex('a');
      const idB = makeHex('b');
      const rev = makeHex('5');

      fakeIdb._setQuotaPredicate((key) => key === `${albumId}::${idB}`);
      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify({
            id: albumId,
            title: 'Quota Album',
            revision: rev,
            coverIndex: 0,
            photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(makePng(s.includes(idA) ? 1 : 2), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      };

      mod.startOfflinePhotoSave(albumId, { title: 'Quota Album', photoCount: 2 });
      await waitUntil(() => mod.getOfflinePhotoSaveTask(albumId)?.status === 'paused', 4000, 'quota did not pause');

      const snap = mod.getOfflinePhotoSaveTask(albumId);
      assert.equal(snap.errorCode, 'quota');
      assert.equal(snap.saved, 1);
      assert.equal(fakeIdb._dumpStore('imagex-offline-photos', 'photo_items').size, 1, 'Saved photo A must be kept');

      // Free space and resume
      fakeIdb._setQuotaPredicate(null);
      mod.resumeOfflinePhotoSave(albumId);
      await waitUntil(() => mod.getOfflinePhotoSaveTask(albumId)?.status === 'completed', 4000, 'resume after quota failed');
      assert.equal(fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks').size, 0);
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1 backwards compatibility preserves reading, summary, and removal of originals albums', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('v1compat');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    const idA = makeHex('a');
    const idB = makeHex('b');
    const bufA = makePng(1);
    const bufB = makePng(2);
    fakeIdb._seedV1Album(
      'imagex-offline-photos',
      {
        id: 'alb-v1',
        title: 'Legacy V1',
        revision: makeHex('9'),
        coverIndex: 0,
        isNsfw: false,
        cover: { bytes: bufA, type: 'image/png' },
        photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }],
      },
      [
        { bytes: bufA, type: 'image/png' },
        { bytes: bufB, type: 'image/png' },
      ],
    );

    await withEnv(fakeIdb, async () => {
      const summary = await mod.getOfflinePhotoAlbumSummary('alb-v1');
      assert.equal(summary.photoCount, 2);
      assert.equal(summary.totalBytes, 48);
      const p1 = await mod.readOfflinePhoto('alb-v1', 1);
      assert.equal(new Uint8Array(p1.bytes)[19], 2);
      const all = await mod.readOfflineAlbumPhotos('alb-v1');
      assert.equal(all.length, 2);
      await mod.removeOfflinePhotoAlbum('alb-v1');
      const after = await mod.getOfflinePhotoAlbumSummary('alb-v1');
      assert.equal(after, null);
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('suspendNsfwOfflinePhotoSaves pauses NSFW tasks and NotificationBellButton exposes amber paused badge', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('safemode');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const idA = makeHex('a');
      const rev = makeHex('7');
      let started = false;
      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          started = true;
          return new Response(JSON.stringify({
            id: 'alb-nsfw', title: 'NSFW Album', revision: rev, coverIndex: 0, isNsfw: true, photos: [{ id: idA, title: 'A' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      };

      mod.startOfflinePhotoSave('alb-nsfw', { title: 'NSFW Album', photoCount: 1, isNsfw: true });
      await waitUntil(() => started, 3000, 'nsfw task did not start');
      mod.suspendNsfwOfflinePhotoSaves();
      await waitUntil(() => mod.getOfflinePhotoSaveTask('alb-nsfw')?.status === 'paused', 3000, 'nsfw task did not pause');
      assert.equal(mod.getOfflinePhotoSaveTask('alb-nsfw').errorCode, 'safe_mode_blocked');
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const bellSrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'common', 'NotificationBellButton.tsx'),
    'utf8',
  );
  assert.match(bellSrc, /pausedClientCount/);
  assert.match(bellSrc, /data-testid="notif-bell-paused-count"/);
  assert.match(bellSrc, /bg-amber-500 text-\[#0f172a\]/);
  assert.doesNotMatch(bellSrc, /bg-amber-500 text-slate-950/);
  assert.match(bellSrc, /matched\?\.contentSafety\?\.isNsfw/);

  const activitySrc = fs.readFileSync(
    path.join(frontendRoot, 'src', 'components', 'layout', 'NotificationActivitySection.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /data-testid="activity-paused-message"/);

  const appSrc = fs.readFileSync(path.join(frontendRoot, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /initOfflinePhotoAutoResume\(\)/);

  const teardownSrc = fs.readFileSync(path.join(frontendRoot, 'src', 'services', 'safeModeTeardown.ts'), 'utf8');
  assert.match(teardownSrc, /suspendNsfwOfflinePhotoSaves\(\)/);

  const swSrc = fs.readFileSync(path.join(frontendRoot, 'public', 'sw.js'), 'utf8');
  assert.match(swSrc, /const APP_SHELL_CACHE = 'imagex-app-shell-v54';/);
});

test('restartOfflinePhotoSaveFromScratch while running does not let old loop clobber restarted task', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('restart-race');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const albumId = 'alb-restart';
      const idA = makeHex('a');
      const rev = makeHex('8');
      let fetchCount = 0;

      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify({
            id: albumId,
            title: 'Restart Album',
            revision: rev,
            coverIndex: 0,
            photos: [{ id: idA, title: 'A' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              setTimeout(() => reject(new DOMException('aborted', 'AbortError')), 20);
            }, { once: true });
          });
        }
        return new Response(makePng(4), { status: 200, headers: { 'Content-Type': 'image/png' } });
      };

      mod.startOfflinePhotoSave(albumId, { title: 'Restart Album', photoCount: 1 });
      await waitUntil(() => fetchCount === 1, 3000, 'initial fetch did not start');
      await mod.restartOfflinePhotoSaveFromScratch(albumId);
      await waitUntil(() => mod.getOfflinePhotoSaveTask(albumId)?.status === 'completed', 4000, 'restart did not complete');

      const snap = mod.getOfflinePhotoSaveTask(albumId);
      assert.equal(snap.status, 'completed');
      assert.equal(snap.saved, 1);
      assert.equal(fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks').size, 0);
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rapid pause -> cancel never resurrects pending_tasks and hydration preserves pausedByUser + prunes phantom keys', async () => {
  const { mod, tmpDir } = await bundleFreshPhotoModule('pause-cancel-hydrate');
  try {
    const fakeIdb = createFakeIndexedDbV2();
    await withEnv(fakeIdb, async () => {
      const idA = makeHex('a');
      const idB = makeHex('b');
      const rev = makeHex('6');

      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.endsWith('/offline')) {
          return new Response(JSON.stringify({
            id: 'alb-pc',
            title: 'PC Album',
            revision: rev,
            coverIndex: 0,
            photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      };

      mod.startOfflinePhotoSave('alb-pc', { title: 'PC Album', photoCount: 2 });
      await new Promise((r) => setTimeout(r, 20));
      mod.pauseOfflinePhotoSave('alb-pc');
      mod.cancelOfflinePhotoSave('alb-pc');
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks').has('alb-pc'), false);

      // Seed a user-paused NSFW task with phantom savedPhotoIds + an already-completed task in pending_tasks
      const db = await new Promise((resolve, reject) => {
        const req = fakeIdb.open('imagex-offline-photos', 2);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve) => {
        const tx = db.transaction(['albums', 'photo_items', 'pending_tasks'], 'readwrite');
        tx.objectStore('albums').put({
          id: 'alb-done', title: 'Done', revision: rev, coverIndex: 0, isNsfw: false,
          cover: { bytes: makePng(1), type: 'image/png' }, photos: [{ id: idA, title: 'A' }],
          totalBytes: 24, storageFormat: 'v2_items',
        });
        tx.objectStore('pending_tasks').put({
          id: 'alb-done', title: 'Done', isNsfw: false, savedPhotoIds: [idA],
          total: 1, bytesLoaded: 24, status: 'paused', pausedByUser: false,
          interruptedBySystem: false, updatedAt: Date.now(),
        });
        tx.objectStore('photo_items').put({ bytes: makePng(1), type: 'image/png' }, `alb-user-paused::${idA}`);
        tx.objectStore('pending_tasks').put({
          id: 'alb-user-paused', title: 'User Paused NSFW', isNsfw: true,
          manifest: { id: 'alb-user-paused', title: 'User Paused NSFW', revision: rev, coverIndex: 0, isNsfw: true, photos: [{ id: idA, title: 'A' }, { id: idB, title: 'B' }] },
          savedPhotoIds: [idA, idB], // idB is phantom (not in photo_items)
          total: 2, bytesLoaded: 48, status: 'paused', pausedByUser: true,
          interruptedBySystem: false, errorCode: 'safe_mode_blocked', errorMessage: 'Blocked by Safe Mode.',
          updatedAt: Date.now(),
        });
        tx.oncomplete = resolve;
      });

      const hydrated = await mod.hydratePendingOfflinePhotoSaves();
      assert.equal(hydrated, 1);
      assert.equal(fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks').has('alb-done'), false);
      const snap = mod.getOfflinePhotoSaveTask('alb-user-paused');
      assert.equal(snap.saved, 1, 'Phantom photo idB must be pruned against photo_items');
      assert.equal(snap.bytesLoaded, 24);
      assert.equal(snap.errorMessage, 'Blocked by Safe Mode.');
      const persisted = fakeIdb._dumpStore('imagex-offline-photos', 'pending_tasks').get('alb-user-paused');
      assert.equal(persisted.pausedByUser, true, 'pausedByUser must survive reload hydration');
      assert.equal(persisted.interruptedBySystem, false);
      mod.resetPhotoOfflineDbConnection();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
