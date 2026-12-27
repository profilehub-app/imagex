/**
 * Offline v5 unit & runtime tests:
 * - Multiplexed OPFS SyncAccessHandle Worker (errorName/errorCode preservation, lock retry, flush->committed,
 *   monotonic generation fencing, suspend without delete, zero fileHandle.move() dependency).
 * - Screen Wake Lock token safety & silent Low Power Mode degradation.
 * - videoOfflineDb.ts: If-Range strong verbatim / no double-quote / no weak W/, 4 MiB -> 2 MiB chunk downgrade,
 *   CACHE_VERSION_MISMATCH, burst coalescing (visibilitychange+focus+pageshow+online), pause settling waiters,
 *   TOCTOU-free sweepOrphanOpfsVideoFiles(), getOfflineVideoThumbnailBlob().
 * - timelinePlaylistOffline.ts: isTransientQueueError terminal codes / 470 / AbortError / OfflineVideoPausedError,
 *   quality preservation in readPendingPlaylistQueueMap, AbortSignal forwarding to cancelOfflineVideoSave,
 *   thumbnail hydration using getOfflineVideoThumbnailBlob, retryFailedPlaylistOffline.
 * - UI/SW/IDB contracts: SW v51, MusicToggleSwitch in OfflineVideoQualityDialog, onRestartFromScratch,
 *   photoOfflineDb onversionchange/onclose, iOS hint & error display.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview/src');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function transpileCjs(code) {
  return ts.transpileModule(code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
}

function createFakeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    _map: map,
  };
}

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// 1. Test videoOfflineOpfsWorker.ts in isolated VM
async function testOpfsWorker() {
  const workerSource = readText('frontend-mobile-preview/src/services/videoOfflineOpfsWorker.ts');
  assert.ok(!stripComments(workerSource).includes('.move('), 'Worker must NOT depend on fileHandle.move()');

  const transpiled = transpileCjs(workerSource);
  const posted = [];
  const callLog = [];
  const removedEntries = [];
  const files = new Map();

  let failOpenAttempts = 0;
  let failWriteError = null;

  function makeHandle(fileName) {
    if (!files.has(fileName)) files.set(fileName, { size: 0, data: [] });
    const state = files.get(fileName);
    return {
      getSize: async () => state.size,
      truncate: async (n) => {
        callLog.push(`truncate:${fileName}:${n}`);
        state.size = n;
        if (n === 0) state.data = [];
      },
      write: async (view, opts) => {
        if (failWriteError) {
          const e = failWriteError;
          failWriteError = null;
          throw e;
        }
        callLog.push(`write:${fileName}:${opts?.at}:${view.byteLength}`);
        state.size = Math.max(state.size, (opts?.at || 0) + view.byteLength);
        return view.byteLength;
      },
      flush: async () => {
        callLog.push(`flush:${fileName}`);
      },
      close: async () => {
        callLog.push(`close:${fileName}`);
      },
    };
  }

  const fakeDir = {
    getFileHandle: async (fileName) => ({
      createSyncAccessHandle: async () => {
        if (failOpenAttempts > 0) {
          failOpenAttempts -= 1;
          const lockErr = new Error('locked');
          lockErr.name = 'NoModificationAllowedError';
          throw lockErr;
        }
        return makeHandle(fileName);
      },
    }),
    removeEntry: async (fileName) => {
      removedEntries.push(fileName);
      files.delete(fileName);
    },
  };

  const selfScope = {
    onmessage: null,
    postMessage: (msg) => posted.push(msg),
  };

  const sandbox = {
    exports: {},
    module: { exports: {} },
    self: selfScope,
    navigator: {
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => fakeDir,
        }),
      },
    },
    Uint8Array,
    ArrayBuffer,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(transpiled, sandbox);

  const sendAndWait = async (msg) => {
    const startLen = posted.length;
    selfScope.onmessage({ data: msg });
    const deadline = Date.now() + 2000;
    while (posted.length === startLen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(posted.length > startLen, `No worker response for ${msg.type}:${msg.id}`);
    return posted[posted.length - 1];
  };

  // 1a. Lock retry on open (1 retry fails, 2nd succeeds)
  failOpenAttempts = 1;
  const openA = await sendAndWait({
    type: 'open',
    id: 1,
    downloadId: 'dl-a',
    generation: 5,
    dirName: 'imagex-offline-videos',
    fileName: 'vid_a_1.bin',
    resumeAt: 0,
  });
  assert.equal(openA.type, 'opened');
  assert.equal(openA.downloadId, 'dl-a');
  assert.equal(openA.generation, 5);

  // 1b. Multiplexed second download open simultaneously
  const openB = await sendAndWait({
    type: 'open',
    id: 2,
    downloadId: 'dl-b',
    generation: 1,
    dirName: 'imagex-offline-videos',
    fileName: 'vid_b_1.bin',
    resumeAt: 0,
  });
  assert.equal(openB.type, 'opened');
  assert.equal(openB.downloadId, 'dl-b');

  // 1c. Chunk flushes BEFORE committed ack
  const bufA = new Uint8Array(16).buffer;
  const chunkA = await sendAndWait({
    type: 'chunk',
    id: 3,
    downloadId: 'dl-a',
    generation: 5,
    buffer: bufA,
  });
  assert.equal(chunkA.type, 'committed');
  assert.equal(chunkA.committedBytes, 16);
  const lastWriteIdx = callLog.lastIndexOf('write:vid_a_1.bin:0:16');
  const lastFlushIdx = callLog.lastIndexOf('flush:vid_a_1.bin');
  assert.ok(lastWriteIdx >= 0 && lastFlushIdx > lastWriteIdx, 'flush() must run after write() before committed');

  // 1d. Stale generation rejected with InvalidStateError / STALE_GENERATION
  const staleRes = await sendAndWait({
    type: 'chunk',
    id: 4,
    downloadId: 'dl-a',
    generation: 4,
    buffer: new Uint8Array(4).buffer,
  });
  assert.equal(staleRes.type, 'error');
  assert.equal(staleRes.errorName, 'InvalidStateError');
  assert.equal(staleRes.errorCode, 'STALE_GENERATION');

  // 1e. Suspend flushes & closes cleanly WITHOUT deleting partial file
  const suspendA = await sendAndWait({
    type: 'suspend',
    id: 5,
    downloadId: 'dl-a',
    generation: 5,
  });
  assert.equal(suspendA.type, 'suspended');
  assert.equal(suspendA.committedBytes, 16);
  assert.ok(!removedEntries.includes('vid_a_1.bin'), 'suspend must NOT remove partial OPFS file');

  // 1f. QuotaExceededError preserved verbatim (errorName)
  const quotaErr = new Error('Quota full');
  quotaErr.name = 'QuotaExceededError';
  failWriteError = quotaErr;
  const errB = await sendAndWait({
    type: 'chunk',
    id: 6,
    downloadId: 'dl-b',
    generation: 1,
    buffer: new Uint8Array(8).buffer,
  });
  assert.equal(errB.type, 'error');
  assert.equal(errB.errorName, 'QuotaExceededError');

  // 1g. InvalidStateError maps to OPFS_LOCKED
  const invErr = new Error('handle closed');
  invErr.name = 'InvalidStateError';
  failWriteError = invErr;
  const openC = await sendAndWait({
    type: 'open',
    id: 7,
    downloadId: 'dl-c',
    generation: 1,
    dirName: 'imagex-offline-videos',
    fileName: 'vid_c_1.bin',
    resumeAt: 0,
  });
  assert.equal(openC.type, 'opened');
  const errC = await sendAndWait({
    type: 'chunk',
    id: 8,
    downloadId: 'dl-c',
    generation: 1,
    buffer: new Uint8Array(8).buffer,
  });
  assert.equal(errC.type, 'error');
  assert.equal(errC.errorName, 'InvalidStateError');
  assert.equal(errC.errorCode, 'OPFS_LOCKED');
}

// 2. Test screenWakeLock.ts
async function testScreenWakeLock() {
  const src = readText('frontend-mobile-preview/src/services/screenWakeLock.ts');
  const code = transpileCjs(src);

  let requestCount = 0;
  let releaseCount = 0;
  let shouldThrow = false;
  let secure = true;

  const sandbox = {
    exports: {},
    module: { exports: {} },
    window: {
      get isSecureContext() {
        return secure;
      },
    },
    document: { visibilityState: 'visible' },
    navigator: {
      wakeLock: {
        request: async () => {
          requestCount += 1;
          if (shouldThrow) {
            const e = new Error('Low Power Mode');
            e.name = 'NotAllowedError';
            throw e;
          }
          const sentinel = {
            released: false,
            addEventListener: () => {},
            release: async () => {
              sentinel.released = true;
              releaseCount += 1;
            },
          };
          return sentinel;
        },
      },
    },
    Set,
    Promise,
  };
  vm.runInNewContext(code, sandbox);
  const wl = sandbox.exports;

  // Duplicate hold('a') should NOT leak refcount
  wl.hold('a');
  wl.hold('a');
  await wl.reacquireIfHeld();
  assert.equal(wl.isScreenWakeLockHeld(), true);
  assert.equal(requestCount, 1);

  // Hold 'b', release 'a' -> still held
  wl.hold('b');
  wl.release('a');
  wl.release('a');
  assert.equal(wl.isScreenWakeLockHeld(), true);
  assert.equal(releaseCount, 0);

  // Release 'b' -> sentinel released
  wl.release('b');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wl.isScreenWakeLockHeld(), false);
  assert.equal(releaseCount, 1);

  // Silent degradation in Low Power Mode
  shouldThrow = true;
  wl.hold('c');
  await wl.reacquireIfHeld();
  assert.equal(wl.isScreenWakeLockHeld(), true);
  wl.release('c');

  // Silent degradation in insecure context
  secure = false;
  const before = requestCount;
  wl.hold('d');
  await wl.reacquireIfHeld();
  assert.equal(requestCount, before);
  wl.release('d');
}

// 3. Test videoOfflineDb.ts helpers, coalescing, pause waiters, TOCTOU sweep, If-Range, chunk downgrade
async function testVideoOfflineDb() {
  const src = readText('frontend-mobile-preview/src/services/videoOfflineDb.ts');
  assert.ok(!stripComments(src).includes('.move('), 'videoOfflineDb.ts must NOT depend on fileHandle.move()');
  assert.ok(!/If-Range['"\]]?\s*[:=]\s*`"\$\{/i.test(stripComments(src)), 'Must never double-quote ETag in If-Range');
  assert.ok(src.includes('getOfflineVideoThumbnailBlob'), 'Must export getOfflineVideoThumbnailBlob');
  assert.ok(src.includes('OfflineVideoPausedError'), 'Must export OfflineVideoPausedError');
  assert.ok(src.includes('restartOfflineVideoFromScratch'), 'Must export restartOfflineVideoFromScratch');
  assert.ok(src.includes('DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024'), 'Default chunk must be 4 MiB');
  assert.ok(src.includes('FALLBACK_CHUNK_BYTES = 2 * 1024 * 1024'), 'Fallback chunk must be 2 MiB');
  assert.ok(src.includes('TIMEOUTS_BEFORE_CHUNK_DOWNGRADE = 2'), 'Must downgrade chunk after 2 timeouts');
  assert.ok(src.includes('MAX_NO_PROGRESS_RETRIES = 3'), 'MAX_NO_PROGRESS_RETRIES must be 3');
  assert.ok(
    src.includes("getActivityLanguage() === 'en-US' ? 'General' : 'Geral'"),
    'Must respect language instead of hardcoded Geral',
  );
  // Worker must be prioritized BEFORE supportsMainThreadOpfsWrite()
  const workerBranchIdx = src.indexOf('if (canUseOpfsWorker())');
  const writableBranchIdx = src.indexOf('} else if (supportsMainThreadOpfsWrite())');
  assert.ok(workerBranchIdx > 0 && writableBranchIdx > workerBranchIdx, 'Must prioritize OPFS Worker over createWritable()');
  // Must NOT fall back to IDB on QuotaExceededError or OPFS_LOCKED
  assert.ok(
    src.includes('if (isQuotaExceededError(err) || isOpfsLockError(err))'),
    'Must not fall back to IDB on QuotaExceededError or OPFS_LOCKED',
  );

  // Load real helper slice from videoOfflineDb.ts (with mocked imports)
  const localStorage = createFakeLocalStorage();
  const docListeners = new Map();
  const winListeners = new Map();
  let fakeRecords = [];
  let onListOfflineVideosHook = null;
  const deletedFiles = [];
  let dirEntries = [];

  const fakeDir = {
    getFileHandle: async () => {
      throw new Error('not_found');
    },
    keys: async function* () {
      for (const name of [...dirEntries]) yield name;
    },
    removeEntry: async (name) => {
      deletedFiles.push(name);
      dirEntries = dirEntries.filter((n) => n !== name);
    },
  };

  const fakeIdb = {
    open: () => {
      const req = {
        result: {
          objectStoreNames: { contains: () => true },
          transaction: () => ({
            objectStore: () => ({
              getAll: () => {
                const gr = { result: fakeRecords, onsuccess: null, onerror: null };
                setTimeout(() => {
                  if (onListOfflineVideosHook) onListOfflineVideosHook();
                  gr.onsuccess?.();
                }, 15);
                return gr;
              },
              get: () => {
                const gr = { result: undefined, onsuccess: null, onerror: null };
                setTimeout(() => gr.onsuccess?.(), 0);
                return gr;
              },
            }),
          }),
          close: () => {},
        },
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    },
  };

  // Transpile full module with stubbed relative requires
  const patchedSrc = src
    .replace("new URL('./videoOfflineOpfsWorker.ts', import.meta.url)", "new URL('http://localhost/worker.js')");
  const code = transpileCjs(patchedSrc);
  const sandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === './apiBase') return { isAndroidEmbeddedApp: () => false, resolveApiUrl: (u) => u };
      if (id === './backgroundActivityStore') {
        return {
          emitBackgroundNotification: () => {},
          getActivityLanguage: () => 'pt-BR',
          removeBackgroundActivity: () => {},
          upsertBackgroundActivity: () => {},
        };
      }
      if (id === './screenWakeLock') {
        return {
          hold: () => {},
          release: () => {},
          reacquireIfHeld: async () => {},
        };
      }
      return {};
    },
    URL,
    URLSearchParams,
    DOMException,
    AbortController,
    Headers,
    Response,
    Blob,
    Uint8Array,
    ArrayBuffer,
    Error,
    TypeError,
    Set,
    Map,
    Promise,
    Object,
    Number,
    Math,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    localStorage,
    indexedDB: fakeIdb,
    document: {
      visibilityState: 'visible',
      addEventListener: (e, fn) => docListeners.set(e, [...(docListeners.get(e) || []), fn]),
      removeEventListener: (e, fn) =>
        docListeners.set(e, (docListeners.get(e) || []).filter((f) => f !== fn)),
    },
    window: {
      location: { origin: 'http://localhost' },
      dispatchEvent: () => {},
      addEventListener: (e, fn) => winListeners.set(e, [...(winListeners.get(e) || []), fn]),
      removeEventListener: (e, fn) =>
        winListeners.set(e, (winListeners.get(e) || []).filter((f) => f !== fn)),
    },
    CustomEvent: class CustomEvent {
      constructor(type) {
        this.type = type;
      }
    },
    navigator: {
      onLine: true,
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => fakeDir,
        }),
      },
    },
    fetch: async () => new Response('ok', { status: 200 }),
  };
  vm.runInNewContext(code, sandbox);
  const mod = sandbox.exports;

  // 3a. buildIfRangeHeader: strong ETag verbatim, never double-quoted, never weak W/
  assert.equal(mod.buildIfRangeHeader('"abc123"', 'Wed, 21 Oct 2026 07:28:00 GMT'), '"abc123"');
  assert.equal(mod.buildIfRangeHeader('  "xyz"  ', null), '"xyz"');
  assert.equal(mod.buildIfRangeHeader('W/"weak"', 'Wed, 21 Oct 2026 07:28:00 GMT'), 'Wed, 21 Oct 2026 07:28:00 GMT');
  assert.equal(mod.buildIfRangeHeader('W/"weak"', null), undefined);
  assert.equal(mod.buildIfRangeHeader('w/"weak2"', null), undefined);

  // 3b. Typed error formatting
  assert.match(mod.formatOfflineVideoError(new mod.OfflineVideoTypedError('NO_PROGRESS_EXHAUSTED'), false), /Reiniciar do zero/i);
  assert.match(mod.formatOfflineVideoError(new mod.OfflineVideoTypedError('OPFS_LOCKED'), true), /locked/i);
  assert.match(mod.formatOfflineVideoError(new mod.OfflineVideoTypedError('CACHE_VERSION_MISMATCH'), true), /changed on the server/i);
  assert.match(mod.formatOfflineVideoError(new mod.OfflineVideoTypedError('URL_EXPIRED'), false), /expirado/i);

  // 3c. fetchChunkWithTimeout throws NETWORK_TRANSIENT on timeout
  sandbox.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  await assert.rejects(
    () => mod.fetchChunkWithTimeout('/api/test', {}, 30),
    (err) => err && err.errorCode === 'NETWORK_TRANSIENT',
  );

  // 3d. TOCTOU-free sweepOrphanOpfsVideoFiles: file created during IDB read is kept, true orphan removed
  dirEntries = ['vid_orphan_1.bin', 'vid_keep_idb.bin'];
  fakeRecords = [{ id: 'keep1', opfsFileName: 'vid_keep_idb.bin' }];
  onListOfflineVideosHook = () => {
    // Simulate a new download persisted AFTER IDB read started!
    dirEntries.push('vid_new_race.bin');
    localStorage.setItem(
      'imagex_paused_opfs_video_tasks_v1',
      JSON.stringify({
        race1: { id: 'race1', video: { id: 'race1' }, opfsFileName: 'vid_new_race.bin', committedBytes: 1024, pausedByUser: false },
      }),
    );
  };
  const removedCount = await mod.sweepOrphanOpfsVideoFiles();
  assert.equal(removedCount, 1);
  assert.deepEqual(deletedFiles, ['vid_orphan_1.bin']);
  assert.ok(dirEntries.includes('vid_new_race.bin'), 'Newly created file must NOT be deleted (TOCTOU)');
  assert.ok(dirEntries.includes('vid_keep_idb.bin'));

  // 3e. Burst coalescing: visibilitychange + focus + pageshow + online collapse into 1 resume sweep
  localStorage.clear();
  let listCalls = 0;
  onListOfflineVideosHook = () => {
    listCalls += 1;
  };
  localStorage.setItem(
    'imagex_paused_opfs_video_tasks_v1',
    JSON.stringify({
      b1: { id: 'b1', video: { id: 'b1' }, opfsFileName: 'vid_b1.bin', committedBytes: 100, pausedByUser: false },
    }),
  );
  const cleanup = mod.initOfflineAutoResume();
  // Fire burst immediately
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  for (const fn of winListeners.get('focus') || []) fn();
  for (const fn of winListeners.get('pageshow') || []) fn();
  for (const fn of winListeners.get('online') || []) fn();
  assert.equal(listCalls, 0, 'Coalescing must debounce immediate burst');
  await new Promise((r) => setTimeout(r, 340));
  assert.equal(listCalls, 1, 'Burst of 4 events must coalesce to exactly 1 resume pass');
  cleanup();

  // 3f. pauseOfflineVideoSave settles waiters with OfflineVideoPausedError (never deadlocks)
  sandbox.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const savePromise = mod.saveVideoOffline({
    id: 'pause-test-1',
    title: 'Pause Test',
    filename: 'p.mp4',
    folder: 'F',
    streamUrl: '/api/videos/pause-test-1/stream',
  });
  await new Promise((r) => setTimeout(r, 20));
  mod.pauseOfflineVideoSave('pause-test-1');
  await assert.rejects(
    () => savePromise,
    (err) => err && err.name === 'OfflineVideoPausedError',
  );
}

// 4. Test timelinePlaylistOffline.ts
async function testTimelinePlaylistOffline() {
  const src = readText('frontend-mobile-preview/src/services/timelinePlaylistOffline.ts');
  assert.ok(src.includes('getOfflineVideoThumbnailBlob'), 'Must use getOfflineVideoThumbnailBlob for thumbnails');
  assert.ok(!src.includes('getOfflineVideoBlobs('), 'Must not call getOfflineVideoBlobs in timelinePlaylistOffline.ts');
  assert.ok(src.includes('cancelOfflineVideoSave(offlineVideoId)'), 'Must forward AbortSignal to cancelOfflineVideoSave');
  assert.ok(src.includes('export function retryFailedPlaylistOffline('), 'Must export retryFailedPlaylistOffline');

  const localStorage = createFakeLocalStorage();
  const cancelledIds = [];

  class FakePausedError extends Error {
    constructor() {
      super('offline_video_paused');
      this.name = 'OfflineVideoPausedError';
    }
  }

  const code = transpileCjs(src);
  const sandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === './apiBase') return { resolveApiUrl: (u) => u };
      if (id === './videoOfflineDb') {
        return {
          cancelOfflineVideoSave: (vid) => cancelledIds.push(vid),
          getOfflineVideoThumbnailBlob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }),
          listOfflineVideoIds: async () => new Set(),
          OfflineVideoPausedError: FakePausedError,
          removeOfflineVideo: async () => {},
          saveVideoOffline: async () => {
            throw new Error('video_download_http_470');
          },
        };
      }
      if (id === './backgroundActivityStore') {
        return { emitBackgroundNotification: () => {}, getActivityLanguage: () => 'pt-BR' };
      }
      if (id === './profileHubWatchApi') return { fetchWatchVideoDetails: async () => null };
      if (id === './profileHubComments') return { fetchProfileHubComments: async () => ({ status: 'empty' }) };
      return {};
    },
    URL: {
      createObjectURL: () => 'blob:http://localhost/thumb',
      revokeObjectURL: () => {},
    },
    Blob,
    Uint8Array,
    DOMException,
    AbortController,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Date,
    Math,
    Number,
    String,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage,
    navigator: { onLine: true },
  };
  vm.runInNewContext(code, sandbox);
  const pl = sandbox.exports;

  // 4a. readPendingPlaylistQueueMap preserves quality
  localStorage.setItem(
    pl.PENDING_PLAYLIST_OFFLINE_QUEUE_KEY,
    JSON.stringify({
      pl1: {
        playlistId: 'pl1',
        name: 'My PL',
        description: '',
        coverUrl: '',
        quality: '720',
        pausedByUser: false,
        items: [
          {
            key: 'k1',
            offlineVideoId: 'tl_k1_00000001',
            status: 'failed',
            error: 'video_download_http_470',
            updatedAt: Date.now(),
            item: { key: 'k1', id: 'v1', kind: 'video', title: 'V1', videoUrl: '/api/proxy-video-stream?url=a' },
          },
        ],
      },
    }),
  );
  const queues = pl.getPendingPlaylistOfflineQueues();
  assert.equal(queues.length, 1);
  assert.equal(queues[0].quality, '720', 'readPendingPlaylistQueueMap must preserve quality');

  // 4b. saveTimelineItemOffline forwards AbortSignal to cancelOfflineVideoSave
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  await assert.rejects(
    () =>
      pl.saveTimelineItemOffline(
        { key: 'k2', id: 'v2', kind: 'video', title: 'V2' },
        undefined,
        undefined,
        { signal: abortCtrl.signal },
      ),
    (err) => err && err.name === 'AbortError',
  );
  assert.equal(cancelledIds.length, 1);
  assert.ok(cancelledIds[0].startsWith('tl_'));

  // 4c. Check isTransientQueueError directly by extracting it from source
  const fnStart = src.indexOf('function isTransientQueueError(');
  const fnEnd = src.indexOf('\nexport async function removeTimelinePlaylistOffline');
  const fnCode = transpileCjs(src.slice(fnStart, fnEnd) + '\nexports.isTransientQueueError = isTransientQueueError;');
  const fnSandbox = {
    exports: {},
    module: { exports: {} },
    OfflineVideoPausedError: FakePausedError,
    navigator: { onLine: true },
    Error,
    String,
  };
  vm.runInNewContext(fnCode, fnSandbox);
  const isTransient = fnSandbox.exports.isTransientQueueError;

  const makeCoded = (codeVal) => {
    const e = new Error('msg');
    e.errorCode = codeVal;
    return e;
  };
  assert.equal(isTransient(makeCoded('NO_PROGRESS_EXHAUSTED')), false);
  assert.equal(isTransient(makeCoded('OPFS_LOCKED')), false);
  assert.equal(isTransient(makeCoded('OPFS_CAPABILITY')), false);
  assert.equal(isTransient(makeCoded('CACHE_VERSION_MISMATCH')), false);
  assert.equal(isTransient(makeCoded('URL_EXPIRED')), false);
  assert.equal(isTransient(new Error('video_download_http_470')), false);
  assert.equal(isTransient(new DOMException('aborted', 'AbortError')), false);
  assert.equal(isTransient(new FakePausedError()), false);
  assert.equal(isTransient(new Error('something offline wording')), false);
  assert.equal(isTransient(new Error('Failed to fetch')), true);
  assert.equal(isTransient(new Error('video_chunk_timeout')), true);
}

// 5. Static contract checks across UI, store, photo DB, and SW
function testContracts() {
  const sw = readText('frontend-mobile-preview/public/sw.js');
  assert.ok(/const APP_SHELL_CACHE = 'imagex-app-shell-v(?:5[2-9]|[6-9]\d|\d{3,})';/.test(sw), 'sw.js must be >= v52');

  const store = readText('frontend-mobile-preview/src/services/backgroundActivityStore.ts');
  assert.ok(store.includes('onRestartFromScratch?: () => void;'), 'backgroundActivityStore must expose onRestartFromScratch');

  const photo = readText('frontend-mobile-preview/src/services/photoOfflineDb.ts');
  assert.ok(photo.includes('db.onversionchange') && photo.includes('db.onclose'), 'photoOfflineDb must wire onversionchange and onclose');

  const dialog = readText('frontend-mobile-preview/src/components/common/OfflineVideoQualityDialog.tsx');
  assert.ok(dialog.includes('MusicToggleSwitch'), 'OfflineVideoQualityDialog must use MusicToggleSwitch');
  assert.ok(!dialog.includes('type="checkbox"'), 'OfflineVideoQualityDialog must NOT use native checkbox');

  const activity = readText('frontend-mobile-preview/src/components/layout/NotificationActivitySection.tsx');
  assert.ok(activity.includes('activityRestartFromScratch'), 'NotificationActivitySection must render restart button');
  assert.ok(activity.includes('activityIosKeepOpenHint'), 'NotificationActivitySection must show iOS keep-open hint');
  assert.ok(activity.includes('data-testid="activity-error-message"'), 'NotificationActivitySection must render full error message');

  const library = readText('frontend-mobile-preview/src/components/profile-hub/library/ProfileHubLibraryView.tsx');
  assert.ok(library.includes('data-playlist-retry-failed'), 'ProfileHubLibraryView must render Retry failed button');
  assert.ok(library.includes('retryFailedPlaylistOffline'), 'ProfileHubLibraryView must call retryFailedPlaylistOffline');
}

async function main() {
  await testOpfsWorker();
  await testScreenWakeLock();
  await testVideoOfflineDb();
  await testTimelinePlaylistOffline();
  testContracts();
  console.log('PASS: test_offline_v5_chunked_opfs_unit.cjs (all v5 offline checks)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
