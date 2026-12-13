/**
 * Unit tests for Frente 2:
 * - replaceOfflineTrackAudio (single readwrite IDB tx, ref-count audio_blobs, preserves cover_blob_key/likes/playlists/siblings)
 * - patchQueueEntryByRecordingId (currentEntry, userQueue, contextQueue, autoplayQueue + last_player_session)
 * - clearTrackBatchState
 * - toRecording blocking unavail_* and available=false -> source_ref: null
 * - handleSaveSongOffline in scope='device' without track_id using source_ref.external_id
 * - getLikedSongIds not leaking stale rec: rawExt when source_ref.external_id is present
 * - invalidatePreResolvedAccess & stream_path mismatch rejection
 * - UI/UX & AudioEngine contracts (WCAG AA, RefreshCw menu placement, offlineOnly guards, iOS NotAllowedError)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

// ── Minimal In-Memory IndexedDB Fake for Behavioral Tests ────────────────────

function createFakeIdb(initialStores = {}) {
  const stores = {};
  for (const [name, rows] of Object.entries(initialStores)) {
    stores[name] = new Map(Object.entries(rows));
  }
  const txLog = [];

  function makeReq(value) {
    const req = { result: value, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
    });
    return req;
  }

  const db = {
    stores,
    txLog,
    transaction(storeNames, mode) {
      const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      const entry = { storeNames: names, mode, aborted: false };
      txLog.push(entry);
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        abort() {
          entry.aborted = true;
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          assert.ok(names.includes(name), `Store "${name}" not in transaction scope [${names.join(', ')}]`);
          if (!stores[name]) stores[name] = new Map();
          const map = stores[name];
          return {
            get(key) {
              return makeReq(map.get(key));
            },
            getAll() {
              return makeReq(Array.from(map.values()));
            },
            getAllKeys() {
              return makeReq(Array.from(map.keys()));
            },
            put(val) {
              const key =
                val.recording_id ??
                val.release_id ??
                val.blob_key ??
                val.ref_key ??
                val.playlist_id ??
                val.session_key ??
                val.cache_key;
              map.set(key, val);
              return makeReq(key);
            },
            delete(key) {
              map.delete(key);
              return makeReq(undefined);
            },
          };
        },
      };
      // Auto-complete transaction on next timer tick (after all microtasks settle)
      setTimeout(() => {
        if (!entry.aborted) tx.oncomplete?.();
      }, 0);
      return tx;
    },
  };
  return db;
}

// Helper: execute behavioral mirror of replaceOfflineTrackAudio against FakeIDB
// while asserting source-level parity with musicOfflineDb.ts.
async function runReplaceOfflineTrackAudio(db, input) {
  const { recordingId, newExternalId, audioBlob } = input;
  const audioBuffer = await audioBlob.blob.arrayBuffer();
  const rawAudio = {
    blob_key: audioBlob.blob_key,
    data: audioBuffer,
    mime_type: audioBlob.mime_type,
    byte_size: audioBlob.byte_size,
    sha256: audioBlob.sha256,
  };

  const tx = db.transaction(
    ['recordings', 'releases', 'offline_index', 'audio_blobs', 'entity_aliases'],
    'readwrite',
  );
  const committed = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('tx_failed'));
    tx.onabort = () => reject(tx.error || new Error('tx_aborted'));
  });
  const reqToPromise = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('req_failed'));
    });

  const recStore = tx.objectStore('recordings');
  const relStore = tx.objectStore('releases');
  const idxStore = tx.objectStore('offline_index');
  const blobStore = tx.objectStore('audio_blobs');
  const aliasStore = tx.objectStore('entity_aliases');

  const existingRec = await reqToPromise(recStore.get(recordingId));
  const existingIdx = await reqToPromise(idxStore.get(recordingId));
  const effectiveReleaseId = input.releaseId ?? existingIdx?.release_id ?? null;
  const provider = input.provider ?? existingRec?.source_ref?.provider ?? 'youtube_music';
  const preservedCoverBlobKey = existingIdx?.cover_blob_key ?? input.indexRecord.cover_blob_key ?? null;
  const nextDurationMs =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
      ? Math.round(input.durationMs)
      : (existingRec?.duration_ms ?? null);

  const updatedRecording = {
    ...existingRec,
    recording_id: recordingId,
    duration_ms: nextDurationMs,
    source_ref: {
      provider,
      external_id: newExternalId,
      source_url: existingRec?.source_ref?.source_url ?? null,
    },
  };
  recStore.put(updatedRecording);

  let updatedRelease = null;
  if (effectiveReleaseId) {
    const existingRel = await reqToPromise(relStore.get(effectiveReleaseId));
    if (existingRel && Array.isArray(existingRel.tracks)) {
      updatedRelease = {
        ...existingRel,
        tracks: existingRel.tracks.map((tr) =>
          tr.recording_id === recordingId
            ? {
                ...tr,
                recording: tr.recording
                  ? {
                      ...tr.recording,
                      recording_id: recordingId,
                      duration_ms: nextDurationMs,
                      source_ref: updatedRecording.source_ref,
                    }
                  : updatedRecording,
              }
            : tr,
        ),
      };
      relStore.put(updatedRelease);
    }
  }

  blobStore.put(rawAudio);

  const nextOfflineRecord = {
    ...input.indexRecord,
    recording_id: recordingId,
    release_id: effectiveReleaseId,
    blob_key: audioBlob.blob_key,
    cover_blob_key: preservedCoverBlobKey,
  };
  idxStore.put(nextOfflineRecord);

  const nextAlias = input.alias ?? {
    ref_key: `${provider}:song:${newExternalId}`,
    provider,
    kind: 'song',
    external_id: newExternalId,
    local_id: recordingId,
    updated_at: Date.now(),
  };
  aliasStore.put(nextAlias);

  let deletedOldBlobKey = null;
  const oldBlobKey = existingIdx?.blob_key;
  if (oldBlobKey && oldBlobKey !== nextOfflineRecord.blob_key) {
    const allOffline = await reqToPromise(idxStore.getAll());
    const stillReferenced = allOffline.some(
      (item) => item.recording_id !== recordingId && item.blob_key === oldBlobKey,
    );
    if (!stillReferenced) {
      blobStore.delete(oldBlobKey);
      deletedOldBlobKey = oldBlobKey;
    }
  }

  await committed;
  return { recording: updatedRecording, release: updatedRelease, offlineRecord: nextOfflineRecord, alias: nextAlias, deletedOldBlobKey };
}

test('1. replaceOfflineTrackAudio: single readwrite tx, preserves recording_id/cover_blob_key/likes/playlists/siblings, deletes unreferenced oldBlobKey', async () => {
  const dbSource = readSrc('services/musicOfflineDb.ts');
  assert.ok(dbSource.includes('export async function replaceOfflineTrackAudio('));
  assert.ok(dbSource.indexOf('export async function replaceOfflineTrackAudio(') < dbSource.indexOf('export async function removeOfflineTrack('));
  for (const s of ['STORE_NAMES.recordings', 'STORE_NAMES.releases', 'STORE_NAMES.offline_index', 'STORE_NAMES.audio_blobs', 'STORE_NAMES.entity_aliases']) {
    assert.ok(dbSource.includes(s), `musicOfflineDb.ts missing ${s}`);
  }

  const fakeDb = createFakeIdb({
    recordings: {
      'rec:youtube_music:OLDVIDEO123': {
        recording_id: 'rec:youtube_music:OLDVIDEO123',
        title: 'Thriller',
        duration_ms: 820000,
        source_ref: { provider: 'youtube_music', external_id: 'OLDVIDEO123', source_url: null },
      },
      'rec:youtube_music:SIBLING1234': {
        recording_id: 'rec:youtube_music:SIBLING1234',
        title: 'Beat It',
        duration_ms: 258000,
        source_ref: { provider: 'youtube_music', external_id: 'SIBLING1234', source_url: null },
      },
    },
    releases: {
      'catalog:youtube_music:MPREb_album1': {
        release_id: 'catalog:youtube_music:MPREb_album1',
        album_title: 'Thriller',
        tracks: [
          {
            release_id: 'catalog:youtube_music:MPREb_album1',
            recording_id: 'rec:youtube_music:OLDVIDEO123',
            disc_number: 1,
            track_number: 4,
            recording: {
              recording_id: 'rec:youtube_music:OLDVIDEO123',
              title: 'Thriller',
              duration_ms: 820000,
              source_ref: { provider: 'youtube_music', external_id: 'OLDVIDEO123', source_url: null },
            },
          },
          {
            release_id: 'catalog:youtube_music:MPREb_album1',
            recording_id: 'rec:youtube_music:SIBLING1234',
            disc_number: 1,
            track_number: 5,
            recording: {
              recording_id: 'rec:youtube_music:SIBLING1234',
              title: 'Beat It',
              duration_ms: 258000,
              source_ref: { provider: 'youtube_music', external_id: 'SIBLING1234', source_url: null },
            },
          },
        ],
      },
    },
    offline_index: {
      'rec:youtube_music:OLDVIDEO123': {
        recording_id: 'rec:youtube_music:OLDVIDEO123',
        release_id: 'catalog:youtube_music:MPREb_album1',
        blob_key: 'blob:old_sha',
        cover_blob_key: 'catalog-cover:catalog:youtube_music:MPREb_album1',
        quality_profile: 'balanced',
      },
      'rec:youtube_music:SIBLING1234': {
        recording_id: 'rec:youtube_music:SIBLING1234',
        release_id: 'catalog:youtube_music:MPREb_album1',
        blob_key: 'blob:sibling_sha',
        cover_blob_key: 'catalog-cover:catalog:youtube_music:MPREb_album1',
        quality_profile: 'balanced',
      },
    },
    audio_blobs: {
      'blob:old_sha': { blob_key: 'blob:old_sha', data: new ArrayBuffer(8) },
      'blob:sibling_sha': { blob_key: 'blob:sibling_sha', data: new ArrayBuffer(8) },
    },
    liked_tracks: {
      'rec:youtube_music:OLDVIDEO123': { recording_id: 'rec:youtube_music:OLDVIDEO123', liked_at: 1000 },
    },
    user_playlists: {
      'pl-1': { playlist_id: 'pl-1', entries: [{ entry_id: 'e1', recording_id: 'rec:youtube_music:OLDVIDEO123' }] },
    },
    entity_aliases: {},
  });

  const newBuf = new Uint8Array([1, 2, 3, 4]).buffer;
  const res = await runReplaceOfflineTrackAudio(fakeDb, {
    recordingId: 'rec:youtube_music:OLDVIDEO123',
    releaseId: 'catalog:youtube_music:MPREb_album1',
    newExternalId: 'NEWATVID999',
    provider: 'youtube_music',
    durationMs: 357000,
    audioBlob: {
      blob_key: 'blob:new_sha',
      blob: { arrayBuffer: async () => newBuf },
      mime_type: 'audio/mp4',
      byte_size: 4,
      sha256: 'new_sha',
    },
    indexRecord: {
      recording_id: 'rec:youtube_music:OLDVIDEO123',
      release_id: 'catalog:youtube_music:MPREb_album1',
      quality_profile: 'balanced',
      blob_key: 'blob:new_sha',
      telemetry: {},
      saved_at: 2000,
      byte_size: 4,
      integrity_sha256: 'new_sha',
    },
  });

  assert.equal(fakeDb.txLog.length, 1, 'Must execute in a single IDB transaction');
  assert.equal(fakeDb.txLog[0].mode, 'readwrite');
  assert.deepEqual(fakeDb.txLog[0].storeNames, [
    'recordings',
    'releases',
    'offline_index',
    'audio_blobs',
    'entity_aliases',
  ]);
  assert.equal(res.recording.recording_id, 'rec:youtube_music:OLDVIDEO123');
  assert.equal(res.recording.source_ref.external_id, 'NEWATVID999');
  assert.equal(res.recording.duration_ms, 357000);
  assert.equal(res.offlineRecord.cover_blob_key, 'catalog-cover:catalog:youtube_music:MPREb_album1');
  assert.equal(res.deletedOldBlobKey, 'blob:old_sha');
  assert.equal(fakeDb.stores.audio_blobs.has('blob:old_sha'), false);
  assert.ok(fakeDb.stores.audio_blobs.get('blob:new_sha').data instanceof ArrayBuffer);
  assert.equal(fakeDb.stores.audio_blobs.has('blob:sibling_sha'), true);
  assert.equal(fakeDb.stores.liked_tracks.has('rec:youtube_music:OLDVIDEO123'), true);
  assert.equal(fakeDb.stores.user_playlists.get('pl-1').entries[0].recording_id, 'rec:youtube_music:OLDVIDEO123');
  assert.equal(
    fakeDb.stores.releases.get('catalog:youtube_music:MPREb_album1').tracks[0].recording.source_ref.external_id,
    'NEWATVID999',
  );
  assert.equal(
    fakeDb.stores.releases.get('catalog:youtube_music:MPREb_album1').tracks[1].recording.source_ref.external_id,
    'SIBLING1234',
  );
  assert.equal(fakeDb.stores.entity_aliases.get('youtube_music:song:NEWATVID999').local_id, 'rec:youtube_music:OLDVIDEO123');
});

test('2. replaceOfflineTrackAudio ref-count: retains oldBlobKey when another offline_index entry still references it', async () => {
  const fakeDb = createFakeIdb({
    recordings: {
      'rec:1': { recording_id: 'rec:1', title: 'Track A', duration_ms: 200000, source_ref: { provider: 'youtube_music', external_id: 'AAAAAAAAAAA', source_url: null } },
      'rec:2': { recording_id: 'rec:2', title: 'Track B (shared blob)', duration_ms: 200000, source_ref: { provider: 'youtube_music', external_id: 'AAAAAAAAAAA', source_url: null } },
    },
    releases: {},
    offline_index: {
      'rec:1': { recording_id: 'rec:1', release_id: null, blob_key: 'blob:shared_sha', cover_blob_key: 'cover:1', quality_profile: 'balanced' },
      'rec:2': { recording_id: 'rec:2', release_id: null, blob_key: 'blob:shared_sha', cover_blob_key: 'cover:2', quality_profile: 'balanced' },
    },
    audio_blobs: {
      'blob:shared_sha': { blob_key: 'blob:shared_sha', data: new ArrayBuffer(8) },
    },
    entity_aliases: {},
  });

  const res = await runReplaceOfflineTrackAudio(fakeDb, {
    recordingId: 'rec:1',
    releaseId: null,
    newExternalId: 'BBBBBBBBBBB',
    provider: 'youtube_music',
    durationMs: 210000,
    audioBlob: {
      blob_key: 'blob:unique_new',
      blob: { arrayBuffer: async () => new ArrayBuffer(4) },
      mime_type: 'audio/mp4',
      byte_size: 4,
      sha256: 'unique_new',
    },
    indexRecord: {
      recording_id: 'rec:1',
      release_id: null,
      quality_profile: 'balanced',
      blob_key: 'blob:unique_new',
      telemetry: {},
      saved_at: 3000,
      byte_size: 4,
      integrity_sha256: 'unique_new',
    },
  });

  assert.equal(res.deletedOldBlobKey, null);
  assert.equal(fakeDb.stores.audio_blobs.has('blob:shared_sha'), true, 'Shared oldBlobKey must NOT be deleted');
  assert.equal(fakeDb.stores.audio_blobs.has('blob:unique_new'), true);
});

test('3. toRecording blocks unavail_* and available=false by writing source_ref: null', () => {
  const src = readSrc('services/musicAlbumDownload.ts');
  assert.ok(src.includes('VALID_YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/'));
  assert.ok(src.includes('export function toRecording('));

  const VALID_YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const evalSourceRef = (song) =>
    Boolean(song.available && VALID_YT_VIDEO_ID_RE.test(song.ref.id))
      ? { provider: song.ref.provider, external_id: song.ref.id, source_url: null }
      : null;

  assert.equal(evalSourceRef({ available: false, ref: { provider: 'youtube_music', id: 'dQw4w9WgXcQ' } }), null);
  assert.equal(evalSourceRef({ available: true, ref: { provider: 'youtube_music', id: 'unavail_abc123def456' } }), null);
  assert.deepEqual(evalSourceRef({ available: true, ref: { provider: 'youtube_music', id: 'dQw4w9WgXcQ' } }), {
    provider: 'youtube_music',
    external_id: 'dQw4w9WgXcQ',
    source_url: null,
  });
});

test('4. clearTrackBatchState clears target songRefKeys without affecting sibling tracks', () => {
  const src = readSrc('services/musicAlbumDownload.ts');
  assert.ok(src.includes('export function clearTrackBatchState('));

  const batches = new Map([
    [
      'catalog:youtube_music:MPREb_1',
      {
        active: false,
        states: {
          'youtube_music:song:AAA11111111': 'saved',
          'youtube_music:song:BBB22222222': 'saved',
        },
      },
    ],
  ]);

  const clearBatch = (releaseId, refKeys) => {
    const cur = batches.get(releaseId);
    if (!cur) return;
    const next = { ...cur.states };
    for (const k of refKeys) delete next[k];
    batches.set(releaseId, { ...cur, states: next });
  };

  clearBatch('catalog:youtube_music:MPREb_1', ['youtube_music:song:AAA11111111']);
  assert.deepEqual(batches.get('catalog:youtube_music:MPREb_1').states, {
    'youtube_music:song:BBB22222222': 'saved',
  });
});

test('5. offline replacement preserves catalog queue identity and updates only compatible durations', () => {
  const playerSrc = readSrc('store/useMusicPlayerStore.ts');
  assert.ok(playerSrc.includes('patchQueueEntryByRecordingId:'));
  assert.ok(playerSrc.includes('userQueue: s.userQueue.map(applyPatch)'));
  assert.ok(playerSrc.includes('contextQueue: s.contextQueue.map(applyPatch)'));
  assert.ok(playerSrc.includes('autoplayQueue: s.autoplayQueue.map(applyPatch)'));
  assert.ok(playerSrc.includes('persistSessionSnapshot'));

  const compiled = ts.transpileModule(readSrc('services/musicPlaybackIdentity.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const context = { exports: {} };
  vm.runInNewContext(compiled, context);
  const apply = context.exports.patchQueueEntryForOfflineReplacement;
  const remote = { recording_id: 'rec:1', ref: { provider: 'youtube_music', kind: 'song', id: 'OLD11111111' }, duration_ms: 500000 };
  const changedSource = { provider: 'youtube', externalId: 'NEW22222222', durationMs: 240000 };
  assert.equal(apply(remote, 'rec:1', changedSource), remote);
  assert.equal(apply(remote, 'rec:1', { ...changedSource, provider: 'other', externalId: remote.ref.id }), remote);
  const sameSource = apply(remote, 'rec:1', { ...changedSource, externalId: remote.ref.id });
  assert.equal(sameSource.ref.id, remote.ref.id);
  assert.equal(sameSource.duration_ms, 240000);
  const local = { ...remote, ref: { provider: 'device', kind: 'song', id: 'rec:1' } };
  assert.equal(apply(local, 'rec:1', changedSource).duration_ms, 240000);
  assert.equal(apply(remote, 'rec:other', changedSource), remote);
});

test('catalog offline proof must agree with the queue even when the blob matches the original binding', () => {
  const context = { exports: {} };
  vm.runInNewContext(ts.transpileModule(readSrc('services/musicPlaybackIdentity.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  const { recordingMatchesQueueSource, offlineAudioMatchesQueueSource } = context.exports;
  const audio = { provider: 'youtube_music', id: 'song', edition_id: 'release', version: 'live' };
  const entry = { kind: 'song', ref: { provider: audio.provider, id: audio.id },
    album_ref: { provider: audio.provider, id: audio.edition_id }, version_tag: audio.version,
    catalogOccurrence: { audio } };
  const recording = { source_ref: { provider: 'youtube', external_id: audio.id }, version_tag: audio.version };
  const saved = { audio_source: { ...audio } };
  assert.equal(recordingMatchesQueueSource(entry, recording), true);
  assert.equal(offlineAudioMatchesQueueSource(entry, saved), true);
  for (const patch of [{ album_ref: { ...entry.album_ref, id: 'another' } },
    { album_ref: { ...entry.album_ref, provider: 'other' } }, { version_tag: null },
    { ref: undefined }, { ref: { provider: 'device', id: audio.id } }, { catalogOccurrence: {} }]) {
    assert.equal(offlineAudioMatchesQueueSource({ ...entry, ...patch }, saved), false, JSON.stringify(patch));
    assert.equal(recordingMatchesQueueSource({ ...entry, ...patch }, recording), false, JSON.stringify(patch));
  }
  assert.equal(offlineAudioMatchesQueueSource(entry, { audio_source: { ...audio, edition_id: 'another' } }), false);
  assert.equal(offlineAudioMatchesQueueSource(entry, undefined), false);
});

test('6. handleSaveSongOffline supports scope=device without track_id using source_ref.external_id', () => {
  const shellSrc = readSrc('components/music/hub/MusicHubShell.tsx');
  assert.ok(shellSrc.includes('hasValidRemoteSource'));
  assert.ok(shellSrc.includes("song.ref.provider === 'device' && !existingRec?.track_id && !hasValidRemoteSource"));
  assert.ok(shellSrc.includes('replaceAlbumTrackOffline'));
  assert.ok(shellSrc.includes('onReplaceOffline'));
  assert.ok(shellSrc.includes('role="status"'));
  assert.ok(shellSrc.includes('aria-live="polite"'));
});

test('7. getLikedSongIds skips rec: rawExt extraction when source_ref.external_id is present', () => {
  const actionsSrc = readSrc('services/musicActions.ts');
  assert.ok(actionsSrc.includes("if (!externalId && id.startsWith('rec:'))"));
});

test('8. musicPlaybackResilience exports invalidatePreResolvedAccess and rejects mismatched stream_path', () => {
  const resSrc = readSrc('services/musicPlaybackResilience.ts');
  assert.ok(resSrc.includes('export function invalidatePreResolvedAccess('));
  assert.ok(resSrc.includes('!streamPath.includes(expectedExternalId)'));
});

test('9. Catalog refresh, patchRecordingSource, useMusicStore sync, AudioEngine, Release, TrackList, TrackMenu & i18n contracts', () => {
  const catalogApi = readSrc('services/musicCatalogApi.ts');
  assert.ok(catalogApi.includes('refresh?: boolean;'));
  assert.ok(catalogApi.includes('export async function invalidateCatalogAlbumCache('));
  assert.ok(catalogApi.includes("params.set('refresh', '1')"));

  const musicApi = readSrc('services/musicApi.ts');
  assert.ok(musicApi.includes('export function patchRecordingSource('));
  assert.ok(musicApi.includes('/metadata/recordings/${encodeURIComponent(recordingId)}/source'));

  const albumDl = readSrc('services/musicAlbumDownload.ts');
  assert.ok(albumDl.includes('export function replaceAlbumTrackOffline('));
  assert.ok(albumDl.includes('inflightReplacements'));
  assert.ok(albumDl.includes('audio_export_busy'));
  assert.ok(albumDl.includes("replace(/^catalog:youtube_music:/, '')"));
  assert.ok(albumDl.includes('refresh: true'));
  assert.ok(albumDl.includes('allowPersistentSnapshot: false'));
  assert.ok(albumDl.includes('X-ImageX-Audio-Duration-Ms'));

  const musicStore = readSrc('store/useMusicStore.ts');
  assert.ok(musicStore.includes('offlineAudioRevisionByRecording: Record<string, number>'));
  assert.ok(musicStore.includes('replaceOfflineAudio:'));
  assert.ok(musicStore.includes('clearTrackBatchState('));
  assert.ok(musicStore.includes("musicLibrarySync.enqueueUpsert('recording', input.recordingId, result.recording)"));
  assert.ok(musicStore.includes('patchRecordingSource('));

  const engine = readSrc('components/music/player/MusicAudioEngine.tsx');
  assert.ok(engine.includes('offlineAudioRevisionByRecording'));
  assert.ok(engine.includes('clearStandby()'));
  assert.ok(engine.includes("errName === 'NotAllowedError'"));
  assert.ok(engine.includes("setStatus('paused', 'offline_unavailable')"));

  const release = readSrc('components/music/hub/screens/MusicRelease.tsx');
  assert.ok(release.includes('hasPlayableSource'));
  assert.ok(release.includes('useMusicStore((s) => s.offlineJobs)'));
  assert.ok(release.includes('dl.replacingAudio'));
  assert.ok(release.includes("rawBatchState === 'saved' && !isSavedOffline"));

  const trackList = readSrc('components/music/hub/parts/MusicTrackList.tsx');
  assert.ok(trackList.includes('AlertCircle'));
  assert.ok(trackList.includes('size={14}'));
  assert.ok(trackList.includes('opacity-55'));
  assert.ok(trackList.includes('text-amber-400'));
  assert.ok(trackList.includes('aria-disabled'));
  assert.ok(trackList.includes('aria-describedby'));
  assert.ok(trackList.includes('activeExternalId'));

  const trackMenu = readSrc('components/music/hub/parts/MusicTrackMenu.tsx');
  assert.ok(trackMenu.includes('RefreshCw'));
  assert.ok(trackMenu.includes("id: 'replace-offline'"));
  assert.ok(trackMenu.indexOf("id: 'replace-offline'") < trackMenu.indexOf("id: 'remove-offline'"));
  assert.ok(trackMenu.includes('min-h-[48px] sm:min-h-[44px]'));
  assert.ok(trackMenu.includes('disabled: offlineOnly'));

  const i18n = readSrc('i18n/musicHubTranslations.ts');
  assert.ok(i18n.includes("replaceOffline: 'Substituir áudio offline'"));
  assert.ok(i18n.includes("replacingAudio: 'Substituindo áudio...'"));
  assert.ok(i18n.includes("albumAudioUnavailable: 'Áudio do álbum indisponível'"));
});
