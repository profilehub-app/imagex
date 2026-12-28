/**
 * Comprehensive unit & regression test suite for iOS Lockscreen / Control Center Offline Music Covers
 * (INV-030 — Layer 1 pinned + Layer 2 persistent LRU + normalized hidden data: artwork + backfill v3).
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

test('1. musicServerHealth: detects WebKit Load failed / AbortError, ignores 404 & 502/503 proxy upstream, increments recoveryEpoch', async () => {
  const cleanups = [];
  const health = transpileAndLoad('frontend-mobile-preview/src/services/musicServerHealth.ts', {
    './apiBase': { resolveApiUrl: (p) => p },
    './musicSafetyCleanup': { registerMusicSafetyCleanup: (fn) => cleanups.push(fn) },
  });

  health.resetServerHealthForTests();
  assert.equal(cleanups.length, 1, 'abortHealthProbe must register with registerMusicSafetyCleanup');
  assert.equal(health.canAttemptNetwork(), true);

  // HTTP 404 proves server is online -> stays reachable/unknown
  health.reportNetworkFailure(404);
  assert.equal(health.getServerHealthSnapshot().status, 'unknown');
  assert.equal(health.canAttemptNetwork(), true);

  // HTTP 502/503 from /api/music proxy or X-ImageX-Stream-Error must NEVER mark server unreachable
  health.reportNetworkFailure(503, { isProxyEndpoint: true, streamErrorHeader: 'stream_bot_check' });
  health.reportNetworkFailure(502, { isProxyEndpoint: true });
  assert.equal(health.getServerHealthSnapshot().status, 'unknown');
  assert.equal(health.canAttemptNetwork(), true);

  // Explicit caller AbortError must NOT mark server unreachable
  const callerAbort = Object.assign(new Error('Aborted'), { name: 'AbortError' });
  health.reportNetworkFailure(callerAbort, { isCallerAbort: true });
  assert.equal(health.getServerHealthSnapshot().status, 'unknown');

  // WebKit Safari transport failure: TypeError("Load failed") -> unreachable + fast-fail
  health.reportNetworkFailure(new TypeError('Load failed'));
  assert.equal(health.getServerHealthSnapshot().status, 'unreachable');
  assert.equal(health.canAttemptNetwork(), false);

  // Recovery advances recoveryEpoch
  const epochBefore = health.getServerHealthSnapshot().recoveryEpoch;
  health.reportNetworkSuccess();
  assert.equal(health.getServerHealthSnapshot().status, 'reachable');
  assert.equal(health.canAttemptNetwork(), true);
  assert.equal(health.getServerHealthSnapshot().recoveryEpoch, epochBefore + 1);
});

test('2. musicLockscreenArtCache: LRU caps, Safe Mode epoch fencing, crop geometry & hidden <= 440 KB never returns empty dataUrl', async () => {
  const cleanups = [];
  const cache = transpileAndLoad('frontend-mobile-preview/src/services/musicLockscreenArtCache.ts', {
    './musicSafetyCleanup': { registerMusicSafetyCleanup: (fn) => cleanups.push(fn) },
  });

  assert.equal(cleanups.length, 1, 'clearLockscreenArtCache must register with registerMusicSafetyCleanup');
  cache.clearLockscreenArtCache();

  const epoch0 = cache.getLockscreenArtEpoch();
  const ok = cache.setLockscreenArt(
    'catalog-cover:album1',
    { dataUrl: 'data:image/jpeg;base64,AAA', mimeType: 'image/jpg', normalized: true },
    ['track-cover:rec1', '/api/music/metadata/covers/abc.jpg'],
    epoch0,
  );
  assert.equal(ok, true);

  const hit = cache.getLockscreenArtSync(['missing', 'track-cover:rec1']);
  assert.ok(hit);
  assert.equal(hit.dataUrl, 'data:image/jpeg;base64,AAA');
  assert.equal(hit.mimeType, 'image/jpeg');

  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(600_100);
  assert.equal(
    cache.setLockscreenArt('huge-key', { dataUrl: huge, mimeType: 'image/jpeg', normalized: false }, [], epoch0),
    false,
  );
  assert.ok(cache.getLockscreenArtSync(['catalog-cover:album1']), 'Existing LRU entry must survive rejected huge entry');

  for (let i = 0; i < 20; i += 1) {
    cache.setLockscreenArt(`k${i}`, { dataUrl: `data:image/jpeg;base64,VAL${i}`, mimeType: 'image/jpeg', normalized: true });
  }
  assert.ok(cache.getLockscreenArtCacheStats().entries <= 16, 'LRU must cap at 16 entries');

  const staleEpoch = cache.getLockscreenArtEpoch();
  cache.clearLockscreenArtCache();
  assert.equal(cache.getLockscreenArtCacheStats().entries, 0);
  assert.equal(cache.getLockscreenArtEpoch(), staleEpoch + 1);
  assert.equal(
    cache.setLockscreenArt('late-write', { dataUrl: 'data:image/jpeg;base64,LATE', mimeType: 'image/jpeg', normalized: true }, [], staleEpoch),
    false,
    'Stale epoch write after Safe Mode clear must be rejected',
  );

  const crop16x9 = cache.computeLockscreenCropRect(1280, 720, 512);
  assert.equal(crop16x9.mode, 'cover');
  assert.equal(crop16x9.outW, 512);
  assert.equal(crop16x9.outH, 512);
  assert.equal(crop16x9.sw, 720);
  assert.equal(crop16x9.sh, 720);
  assert.equal(crop16x9.sx, 280);

  const small = cache.computeLockscreenCropRect(300, 300, 512);
  assert.equal(small.outW, 300);
  assert.equal(small.outH, 300);

  const wide = cache.computeLockscreenCropRect(1200, 400, 512);
  assert.equal(wide.mode, 'contain');
  assert.equal(wide.outW, 512);
  assert.equal(wide.outH, 512);

  // Boundary checks with document.visibilityState === 'hidden'
  const prevDoc = globalThis.document;
  globalThis.document = { visibilityState: 'hidden' };
  try {
    const fakeWebp = new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'image/webp' });
    const resSmall = await cache.normalizeCoverForLockscreen(
      fakeWebp,
      'image/webp',
      async () => 'data:image/webp;base64,UklGRg==',
    );
    assert.equal(resSmall.dataUrl, 'data:image/webp;base64,UklGRg==');
    assert.equal(resSmall.mimeType, 'image/webp');
    assert.equal(resSmall.normalized, false);

    // Exactly 440 KB while hidden -> MUST return valid dataUrl (never '')
    const atLimit = new Blob([new Uint8Array(440 * 1024)], { type: 'image/jpeg' });
    const resAtLimit = await cache.normalizeCoverForLockscreen(
      atLimit,
      'image/jpeg',
      async () => 'data:image/jpeg;base64,AT_LIMIT',
    );
    assert.equal(resAtLimit.dataUrl, 'data:image/jpeg;base64,AT_LIMIT');

    // 300 KB unnormalized while hidden -> MUST return valid dataUrl (never '')
    const medium = new Blob([new Uint8Array(300 * 1024)], { type: 'image/webp' });
    const resMedium = await cache.normalizeCoverForLockscreen(
      medium,
      'image/webp',
      async () => 'data:image/webp;base64,MEDIUM_OK',
    );
    assert.equal(resMedium.dataUrl, 'data:image/webp;base64,MEDIUM_OK');

    // 440 KB + 1 byte while hidden -> guarded against MediaRemote IPC overflow
    const overLimit = new Blob([new Uint8Array(440 * 1024 + 1)], { type: 'image/jpeg' });
    const resOver = await cache.normalizeCoverForLockscreen(
      overLimit,
      'image/jpeg',
      async () => 'data:image/jpeg;base64,SHOULD_NOT_EMIT',
    );
    assert.equal(resOver.dataUrl, '', 'Legacy unnormalized blobs > 440 KB while hidden must stay guarded');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('3. musicPlaybackSession: data: URL omits sizes and normalizes image/jpg -> image/jpeg (INV-030)', () => {
  const sessionSrc = read('frontend-mobile-preview/src/services/musicPlaybackSession.ts')
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"][^'"]*useMediaSession['"];?/g, 'function useMediaSession() {}')
    .replace(/import\s+type\s+[\s\S]*?;/g, '');
  const sessionJs = ts.transpileModule(sessionSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'module', sessionJs)(mod.exports, mod);

  const dataArt = mod.exports.buildMediaArtworkList('data:image/jpg;base64,AAAA', 'image/png');
  assert.equal(dataArt.length, 1);
  assert.equal(dataArt[0].type, 'image/jpeg');
  assert.equal('sizes' in dataArt[0], false, 'data: URL must omit sizes to avoid Safari 16-26 bug 179523057');

  const webpArt = mod.exports.buildMediaArtworkList('data:image/webp;base64,UklGRg==', 'image/jpeg');
  assert.equal(webpArt[0].type, 'image/webp', 'data: URL header MIME must take precedence');
  assert.equal('sizes' in webpArt[0], false);

  const relativeArt = mod.exports.buildMediaArtworkList('/icon-512.png', 'image/png');
  assert.equal(relativeArt[0].sizes, '512x512');
  assert.equal(relativeArt[0].type, 'image/png');
});

test('4. musicOfflineDb.ts: sniffImageMime, InvalidStateError retry, Uint8Array slicing, GC preserving all 7 stores & getOfflineCoverDiagnostics', async () => {
  const coverArt = transpileAndLoad('frontend-mobile-preview/src/services/musicCoverArt.ts', {
    './musicApi': { getCoverUrl: (id) => `/api/music/metadata/covers/${id}.jpg` },
  });

  const stores = {
    cover_blobs: new Map(),
    audio_blobs: new Map(),
    offline_index: new Map(),
    releases: new Map(),
    user_playlists: new Map(),
    saved_albums: new Map(),
    pinned_items: new Map(),
    podcast_shows: new Map(),
    listening_history: new Map(),
  };
  const keyPaths = {
    cover_blobs: 'cover_key',
    audio_blobs: 'blob_key',
    offline_index: 'recording_id',
    releases: 'release_id',
    user_playlists: 'playlist_id',
    saved_albums: 'album_key',
    pinned_items: 'pin_id',
    podcast_shows: 'podcast_id',
    listening_history: 'history_id',
  };
  let failNextCoverTx = false;
  let openCalls = 0;

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess && req.onsuccess();
      } catch (err) {
        req.error = err;
        req.onerror && req.onerror();
      }
    });
    return req;
  }

  function makeFakeDb() {
    return {
      close() {},
      transaction(names) {
        const nameList = Array.isArray(names) ? names : [names];
        if (failNextCoverTx && nameList.includes('cover_blobs')) {
          failNextCoverTx = false;
          const err = new Error('The database connection is closing');
          err.name = 'InvalidStateError';
          throw err;
        }
        const tx = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore(storeName) {
            const map = stores[storeName];
            const kp = keyPaths[storeName];
            return {
              get(key) { return makeReq(() => map.get(key)); },
              getKey(key) { return makeReq(() => (map.has(key) ? key : undefined)); },
              getAll() { return makeReq(() => Array.from(map.values())); },
              getAllKeys() { return makeReq(() => Array.from(map.keys())); },
              delete(key) { return makeReq(() => { map.delete(key); return undefined; }); },
              put(val) {
                const key = val[kp];
                map.set(key, val);
                return makeReq(() => key);
              },
            };
          },
        };
        setTimeout(() => {
          tx.oncomplete && tx.oncomplete();
        }, 5);
        return tx;
      },
    };
  }

  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = {
    open() {
      openCalls += 1;
      const req = { result: makeFakeDb(), error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => { req.onsuccess && req.onsuccess(); });
      return req;
    },
  };

  try {
    const dbMod = transpileAndLoad('frontend-mobile-preview/src/services/musicOfflineDb.ts', {
      './musicReleaseMerge': { mergeReleaseEdition: (a, b) => b || a, recoverReleaseTracksFromOffline: () => [] },
      './musicPlayerSessionSegments': { joinPlayerSession: () => null, splitPlayerSession: () => [], validatedSegmentKeys: () => [] },
      './musicPlaylistCompletion': { catalogEntry: () => null, compatibleRecording: () => true, planCompletion: () => null, MAX_CATALOG_PLAYLIST_TRACKS: 500, CATALOG_PLAYLIST_LIMIT_ERROR: 'limit' },
      './musicCoverArt': coverArt,
      './musicSha256': { computeSha256Hex: async () => 'sha' },
      './musicQueueRecording': { buildPlaylistEntryFromRef: (r, id, pos, at) => ({ entry_id: id, recording_id: r.recording_id, release_id: r.release_id, playlist_position: pos, added_at: at }), mergeRecordingPreservingLocal: (_a, b) => ({ merged: b, changed: true }), sanitizeCorruptedRecording: (r) => ({ recording: r, repaired: false }) },
    });

    assert.equal(dbMod.sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(dbMod.sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), 'image/png');
    assert.equal(dbMod.sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38])), 'image/gif');
    assert.equal(dbMod.sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp');
    assert.equal(dbMod.sniffImageMime(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])), 'image/avif');

    const backing = new Uint8Array([0x00, 0x00, 0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const subview = backing.subarray(2, 6);
    stores.cover_blobs.set('legacy-subview', {
      cover_key: 'legacy-subview',
      data: subview,
      mime_type: 'application/octet-stream',
      width: 256,
      height: 256,
    });
    failNextCoverTx = true;
    const opensBefore = openCalls;
    const recovered = await dbMod.getCoverBlob('legacy-subview');
    assert.ok(recovered, 'getCoverBlob must recover transparently after InvalidStateError');
    assert.equal(recovered.cover_key, 'legacy-subview');
    assert.equal(recovered.mime_type, 'image/jpeg');
    assert.equal(recovered.blob.size, 4, 'Uint8Array subarray slice must preserve exact 4 bytes');
    assert.ok(openCalls > opensBefore, 'InvalidStateError must trigger resetMusicOfflineDbConnection + reopen');

    stores.offline_index.set('rec-legacy-rel', {
      recording_id: 'rec-legacy-rel',
      release_id: 'MPREb_legacy123',
      blob_key: 'audio-legacy',
      cover_blob_key: null,
    });
    stores.audio_blobs.set('audio-legacy', { blob_key: 'audio-legacy' });
    const jpegBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' });
    const linkedRel = await dbMod.saveCoverAndLinkReleaseOffline('catalog:youtube_music:MPREb_legacy123', {
      cover_key: 'catalog-cover:catalog:youtube_music:MPREb_legacy123',
      blob: jpegBlob,
      mime_type: 'image/jpeg',
      width: 512,
      height: 512,
    });
    assert.equal(linkedRel.length, 1, 'matchesReleaseId must link legacy MPREb_ record to canonical catalog release');
    assert.equal(linkedRel[0].cover_blob_key, 'catalog-cover:catalog:youtube_music:MPREb_legacy123');

    const sibKey = await dbMod.findLocalSiblingCoverKey('MPREb_legacy123');
    assert.equal(sibKey, 'catalog-cover:catalog:youtube_music:MPREb_legacy123');

    stores.offline_index.set('rec-orphan', {
      recording_id: 'rec-orphan',
      release_id: null,
      blob_key: 'audio-orphan',
      cover_blob_key: null,
    });
    stores.audio_blobs.set('audio-orphan', { blob_key: 'audio-orphan' });
    const linkedRec = await dbMod.saveCoverAndLinkRecordingOffline('rec-orphan', {
      cover_key: 'track-cover:rec-orphan',
      blob: jpegBlob,
      mime_type: 'image/jpeg',
      width: 512,
      height: 512,
    });
    assert.equal(linkedRec.length, 1);
    assert.equal(linkedRec[0].cover_blob_key, 'track-cover:rec-orphan');

    // GC test preserving ALL 7 stores + catalog-cover:* + track-cover:*
    const makeCover = (key, size = 16) => stores.cover_blobs.set(key, { cover_key: key, data: new ArrayBuffer(size), mime_type: 'image/jpeg', width: 64, height: 64 });
    makeCover('from-offline-index-explicit');
    makeCover('catalog-cover:rel-from-offline');
    makeCover('catalog-cover:catalog:youtube_music:MPREb_from_offline');
    makeCover('track-cover:rec-keep');
    makeCover('cover:cid-from-release');
    makeCover('catalog-cover:rel-only-in-releases');
    makeCover('from-saved-album');
    makeCover('catalog-cover:rel-saved-album');
    makeCover('from-playlist');
    makeCover('from-pin');
    makeCover('from-podcast-explicit');
    makeCover('podcast-cover:pod-1');
    makeCover('from-history');
    makeCover('orphan-should-be-deleted');
    makeCover('oversized-cover', 441 * 1024);

    stores.audio_blobs.set('audio-keep', { blob_key: 'audio-keep' });
    stores.offline_index.set('rec-keep', {
      recording_id: 'rec-keep',
      release_id: 'MPREb_from_offline',
      blob_key: 'audio-keep',
      cover_blob_key: 'from-offline-index-explicit',
    });
    stores.offline_index.set('rec-keep-2', {
      recording_id: 'rec-keep-2',
      release_id: 'rel-from-offline',
      blob_key: 'audio-keep',
      cover_blob_key: 'oversized-cover',
    });
    stores.offline_index.set('rec-missing-cover', {
      recording_id: 'rec-missing-cover',
      release_id: null,
      blob_key: 'audio-keep',
      cover_blob_key: 'does-not-exist',
    });
    stores.releases.set('rel-only-in-releases', {
      release_id: 'rel-only-in-releases',
      cover_art: { cover_id: 'cid-from-release' },
      tracks: [],
    });
    stores.saved_albums.set('sa-1', {
      album_key: 'sa-1',
      release_id: 'rel-saved-album',
      cover_blob_key: 'from-saved-album',
    });
    stores.user_playlists.set('pl-1', {
      playlist_id: 'pl-1',
      cover_blob_key: 'from-playlist',
      entries: [],
    });
    stores.pinned_items.set('pin-1', {
      pin_id: 'pin-1',
      cover_blob_key: 'from-pin',
    });
    stores.podcast_shows.set('pod-1', {
      podcast_id: 'pod-1',
      cover_blob_key: 'from-podcast-explicit',
    });
    stores.listening_history.set('h-1', {
      history_id: 'h-1',
      cover_blob_key: 'from-history',
    });

    await dbMod.cleanupOrphanedOfflineAssets();

    const mustSurvive = [
      'from-offline-index-explicit',
      'catalog-cover:rel-from-offline',
      'catalog-cover:catalog:youtube_music:MPREb_from_offline',
      'track-cover:rec-keep',
      'cover:cid-from-release',
      'catalog-cover:rel-only-in-releases',
      'from-saved-album',
      'catalog-cover:rel-saved-album',
      'from-playlist',
      'from-pin',
      'from-podcast-explicit',
      'podcast-cover:pod-1',
      'from-history',
      'oversized-cover',
    ];
    for (const k of mustSurvive) {
      assert.equal(stores.cover_blobs.has(k), true, `GC must preserve referenced cover "${k}"`);
    }
    assert.equal(stores.cover_blobs.has('orphan-should-be-deleted'), false, 'GC must delete unreferenced orphan cover');

    const diag = await dbMod.getOfflineCoverDiagnostics();
    assert.equal(diag.totalOfflineTracks, 5);
    assert.equal(diag.withLocalCover, 4);
    assert.equal(diag.missingLocalCover, 1);
    assert.equal(diag.oversizedCovers, 1);
  } finally {
    globalThis.indexedDB = prevIdb;
  }

  const dbSrc = read('frontend-mobile-preview/src/services/musicOfflineDb.ts');
  const relFn = dbSrc.slice(dbSrc.indexOf('export async function saveCoverAndLinkReleaseOffline'));
  assert.ok(relFn.indexOf('await normalized.blob.arrayBuffer()') < relFn.indexOf('db.transaction('));
  const recFn = dbSrc.slice(dbSrc.indexOf('export async function saveCoverAndLinkRecordingOffline'));
  assert.ok(recFn.indexOf('await normalized.blob.arrayBuffer()') < recFn.indexOf('db.transaction('));
});

test('5. useMusicEditionCover, musicCoverBlobCache, musicEditionCover & MusicAudioEngine contracts (v3 + Layer 2)', () => {
  const hookSrc = read('frontend-mobile-preview/src/hooks/useMusicEditionCover.ts');
  assert.ok(hookSrc.includes('canAttemptNetwork()'), 'useMusicEditionCover must gate network on musicServerHealth');
  assert.ok(hookSrc.includes('hasPersistentCoverHitSync('), 'useMusicEditionCover must preserve Layer 2 hits offline');
  assert.ok(hookSrc.includes('!offline.audio_source'), 'useMusicPlayerCover must allow legacy blobs without audio_source');
  assert.ok(hookSrc.includes('`track-cover:${entry.recording_id}`'), 'useMusicPlayerCover must include track-cover fallback');

  const blobCacheSrc = read('frontend-mobile-preview/src/services/musicCoverBlobCache.ts');
  assert.ok(blobCacheSrc.includes('MAX_REMOTE_RAW_BLOB_ENTRIES = 36'), 'must cap raw Blob LRU at 36 entries');
  assert.ok(blobCacheSrc.includes('16 * 1024 * 1024'), 'must cap raw Blob LRU at 16MB');
  assert.ok(blobCacheSrc.includes('export function getCachedRemoteCoverBlob('), 'must export getCachedRemoteCoverBlob');
  assert.ok(blobCacheSrc.includes('remoteRawBlobs.clear()'), 'clearCoverBlobCache must clear raw Blobs on Safe Mode');
  assert.ok(blobCacheSrc.includes('getPersistentCoverBlob('), 'must consult Layer 2 persistent cover cache');

  const editionCoverSrc = read('frontend-mobile-preview/src/services/musicEditionCover.ts');
  assert.ok(editionCoverSrc.includes("HEAL_JOURNAL_KEY = 'imagex_music_cover_heal_v4'"), 'must bump heal journal to v4');
  assert.ok(editionCoverSrc.includes("'imagex_music_cover_heal_v1'"), 'must clean up legacy v1 journal');
  assert.ok(editionCoverSrc.includes("'imagex_music_cover_heal_v2'"), 'must clean up legacy v2 journal');
  assert.ok(editionCoverSrc.includes("'imagex_music_cover_heal_v3'"), 'must clean up legacy v3 journal');
  assert.ok(editionCoverSrc.includes('orphanRecordingIds'), 'backfill must heal legacy tracks with release_id === null');
  assert.ok(editionCoverSrc.includes('findLocalSiblingCoverKey('), 'backfill Step 1 must check sibling covers locally');
  assert.ok(!editionCoverSrc.includes('BACKFILL_MAX_PER_SESSION = 30'), 'must remove permanent 30-item session stop');
  assert.ok(editionCoverSrc.includes('export async function repairOfflineCoversNow('), 'must export repairOfflineCoversNow');
  assert.ok(editionCoverSrc.includes('getCatalogSong('), 'backfill must resolve cover_url: null via getCatalogSong');

  const engineSrc = read('frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx');
  assert.ok(engineSrc.includes('export function blobToDataUrl'), 'must preserve blobToDataUrl for test_music_iphone_fixes_unit.cjs');
  assert.ok(engineSrc.includes('getLockscreenArtSync('), 'MusicAudioEngine must check sync RAM LRU first');
  assert.ok(engineSrc.includes('artworkGraceTimerRef'), 'MusicAudioEngine must use 150ms Grace Window anti-Bug 223731');
  assert.ok(!engineSrc.includes('setLockscreenArtSrc(selectedArtwork)'), 'MusicAudioEngine must NEVER pass raw selectedArtwork (/api/music/...) to MediaMetadata');
  assert.ok(engineSrc.includes('runPrewarm'), 'MusicAudioEngine must pre-warm current -> next -> prev in foreground');
  assert.ok(engineSrc.includes('buildLockscreenLocalKeys'), 'MusicAudioEngine must centralize expanded localKeys for main + pre-warm');
  assert.ok(engineSrc.includes('catalog-cover:catalog:youtube_music:'), 'localKeys must include catalog-cover:catalog:youtube_music:<releaseId>');
  assert.ok(engineSrc.includes('`cover:${coverId}`'), 'localKeys must include cover:<coverId>');
  assert.ok(engineSrc.includes('lookupPersistentCoverBlob('), 'MusicAudioEngine must fall back to Layer 2 persistent cover cache');
  assert.ok(engineSrc.includes('normalizeMusicCoverUrl('), 'MusicAudioEngine must normalize external music CDN URLs for LRU/RAM/Layer 2 lookups');

  const libSrc = read('frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx');
  assert.ok(/<MusicTrackCover\s+song=\{song\}/.test(libSrc), 'MusicLibrary Liked tab must use MusicTrackCover');
  assert.ok(libSrc.includes('normalizeMusicCoverUrl('), 'MusicLibrary offlineSongs must normalize external cover URLs');

  const storeSrc = read('frontend-mobile-preview/src/store/useMusicStore.ts');
  assert.ok(storeSrc.includes('hydratePersistentCoverIndex()'), 'useMusicStore must hydrate persistent cover index at boot');
});

test('6. Inviolable repo contracts: public/sw.js bypasses /api/, precaches /app-icon.png, and preserves Layer 2 at v63+', () => {
  const swSrc = read('frontend-mobile-preview/public/sw.js');
  assert.ok(swSrc.includes("url.pathname.startsWith('/api/')"), 'public/sw.js must continue bypassing /api/');
  assert.ok(/const APP_SHELL_CACHE = 'imagex-app-shell-v(6[3-9]|[7-9]\d|\d{3,})'/.test(swSrc), 'public/sw.js must be at v63 or higher');
  assert.ok(swSrc.includes("'/app-icon.png'"), 'public/sw.js AUXILIARY_PRECACHE must include /app-icon.png');
  assert.ok(swSrc.includes("key.startsWith('imagex-app-shell-')"), 'public/sw.js must preserve imagex-music-cover-cache-v1');
});
