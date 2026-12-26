/**
 * Unit & Contract Tests for Lune Review Fixes, Playlist Completion,
 * Playlist Own Cover vs Mosaic, Batch Offline Removal (Restricted vs All),
 * Vertical Mouse-Wheel Preservation on All Carousels, and Home Regional Trending.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, deps) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', compiled)(mod.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    if (id === './musicSha256') return loadTsModule('frontend-mobile-preview/src/services/musicSha256.ts', {});
    throw new Error(`Unexpected dependency ${id} from ${relPath}`);
  });
  return mod.exports;
}

test('HTTP LAN without SubtleCrypto produces the same persistent occurrence IDs as HTTPS', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/services/musicSha256.ts'), 'utf8');
  const code = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const fallback = {};
  new Function('exports', 'crypto', code)(fallback, {});
  const native = loadTsModule('frontend-mobile-preview/src/services/musicSha256.ts', {});
  for (const s of ['', 'edição 🎵', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(257)]) {
    const bytes = new TextEncoder().encode(s);
    const expected = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    assert.equal(await fallback.computeSha256Hex(bytes.buffer), expected);
    assert.equal(await native.computeSha256Hex(bytes.buffer), expected);
  }
});

test('catalog persistence rejects overflow including manual items without truncation', async () => {
  const completion = loadTsModule('frontend-mobile-preview/src/services/musicPlaylistCompletion.ts', {});
  const api = loadTsModule('frontend-mobile-preview/src/services/musicApi.ts', {
    './apiBase': { isAndroidEmbeddedApp: () => false, resolveApiUrl: (p) => p },
    './musicPlaylistCompletion': completion,
  });
  const id = 'catalog-playlist:provider:test';
  const tracks = Array.from({ length: 2001 }, (_, i) => ({ recording: { recording_id: String(i) } }));
  const remote = { playlist_id: id, tracks };
  const baseline = { ...remote, tracks: tracks.slice(0, 1) };
  const local = { playlist_id: id, entries: [{ entry_id: id + ':1', recording_id: '0' }] };
  const ids = tracks.map((_, i) => 'new:' + i);
  const plan = () => completion.planCompletion(baseline, local, remote, [], 1, ids);
  assert.equal(plan().reason, 'catalog_playlist_too_large');
  await assert.rejects(api.saveCatalogPlaylist(remote), /catalog_playlist_too_large/);
  remote.tracks.pop();
  assert.equal(plan().entries.length, 2000);
  local.entries.push({ entry_id: 'manual', recording_id: 'local' });
  assert.equal(plan().reason, 'catalog_playlist_too_large');
  assert.equal(local.entries.length, 2);
});

test('collection playback identity stays stable as pages arrive and changes with the selected view', () => {
  const { collectionSelectionKey } = loadTsModule('frontend-mobile-preview/src/services/musicQueueSelection.ts', {});
  const selection = { kind: 'playlist', scope: 'remote', provider: 'youtube_music', id: 'collection',
    locale: 'pt-BR', market: 'BR', offlineOnly: false, filterText: '  TRACK ', onlyDownloaded: false,
    sortMode: 'custom' };
  const original = collectionSelectionKey(selection);
  assert.equal(original, collectionSelectionKey({ ...selection, filterText: 'track', items: ['new page'] }));
  for (const changed of [
    { id: 'other' }, { provider: 'other' }, { kind: 'album' }, { market: 'US' },
    { locale: 'en-US' }, { offlineOnly: true }, { filterText: 'other' },
    { onlyDownloaded: true }, { sortMode: 'artist' },
  ]) assert.notEqual(original, collectionSelectionKey({ ...selection, ...changed }));
});

function makeFakeIndexedDB() {
  const stores = {
    user_playlists: new Map(),
    recordings: new Map(),
    last_player_session: new Map(),
  };

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        if (req.onsuccess) req.onsuccess({ target: req });
      } catch (err) {
        req.error = err;
        if (req.onerror) req.onerror({ target: req });
      }
    });
    return req;
  }

  function makeStoreApi(name, map) {
    return {
      get: (key) => makeReq(() => {
        const val = map.get(key);
        return val ? structuredClone(val) : undefined;
      }),
      getKey: (key) => makeReq(() => (map.has(key) ? key : undefined)),
      add: (val) => {
        const key = name === 'user_playlists' ? val.playlist_id : val.recording_id;
        if (map.has(key)) throw new Error(`ConstraintError: duplicate key ${key}`);
        map.set(key, structuredClone(val));
        return makeReq(() => key);
      },
      put: (val) => {
        const key = name === 'user_playlists' ? val.playlist_id : name === 'last_player_session' ? val.session_key : val.recording_id;
        map.set(key, structuredClone(val));
        return makeReq(() => key);
      },
      delete: (key) => { map.delete(key); return makeReq(() => undefined); },
    };
  }

  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction: (names, mode) => {
      // Simulate atomic writes. Native IndexedDB rollback still needs device QA.
      const staged = new Map();
      let aborted = false;
      const tx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name) => {
          if (mode !== 'readwrite') return makeStoreApi(name, stores[name]);
          if (!staged.has(name)) staged.set(name, new Map(stores[name]));
          return makeStoreApi(name, staged.get(name));
        },
        abort: () => {
          aborted = true;
          if (tx.onabort) tx.onabort();
        },
      };
      setTimeout(() => {
        if (aborted) return;
        for (const [name, rows] of staged) {
          stores[name].clear();
          for (const [key, value] of rows) stores[name].set(key, value);
        }
        if (tx.oncomplete) tx.oncomplete();
      }, 5);
      return tx;
    },
  };

  return {
    stores,
    indexedDB: {
      open: () => {
        const req = { result: fakeDb, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      },
    },
  };
}

function makeRecording(id, title, ytId = id) {
  return {
    recording_id: id,
    track_id: null,
    title,
    version_tag: null,
    recording_type: 'unknown',
    track_artists: ['Artist'],
    featuring_artists: [],
    duration_ms: 200000,
    recording_year: null,
    isrc: null,
    source_ref: ytId ? { provider: 'youtube', external_id: ytId, source_url: null } : null,
    manual_override_fields: [],
  };
}

test('session segment boundaries, generation mismatch and corrupt keys', () => {
  const { splitPlayerSession, joinPlayerSession, PLAYER_QUEUE_SEGMENT_SIZE: size } =
    loadTsModule('frontend-mobile-preview/src/services/musicPlayerSessionSegments.ts', {});
  for (const n of [0, 1, size - 1, size, size + 1, 4 * size + 3]) {
    const contextQueue = Array.from({ length: n }, (_, i) => ({ entry_id: String(i) }));
    const snapshot = { session_key: 'active', userQueue: contextQueue.slice(3), contextQueue,
      contextBaseOrder: contextQueue.slice(1) };
    const { header, segments } = splitPlayerSession(snapshot);
    assert.deepEqual(joinPlayerSession(header, segments), snapshot);
    if (!n) continue;
    const broken = structuredClone(segments);
    broken.at(-1).contextQueue.pop();
    assert.throws(() => joinPlayerSession(header, broken), /player_session_segment/);
    assert.throws(() => joinPlayerSession(header, splitPlayerSession(snapshot).segments), /player_session_segment/);
    const bad = structuredClone(header);
    bad.segment_keys[0] = 'active';
    assert.throws(() => joinPlayerSession(bad, segments), /player_session_segment/);
  }
});

test('segmented player session round-trips large queues, shuffle order and old snapshots', async () => {
  const fake = makeFakeIndexedDB();
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = fake.indexedDB;
  try {
    const segments = loadTsModule('frontend-mobile-preview/src/services/musicPlayerSessionSegments.ts', {});
    const db = loadTsModule('frontend-mobile-preview/src/services/musicOfflineDb.ts', {
      './musicPlaylistCompletion': loadTsModule('frontend-mobile-preview/src/services/musicPlaylistCompletion.ts', {}),
      './musicReleaseMerge': {}, './musicPlayerSessionSegments': segments,
    });
    const entry = i => ({ entry_id: `e${i}`, kind: 'song', title: `Track ${i}`, art: { path: `/art/${i}` } });
    const base = Array.from({ length: 333 }, (_, i) => entry(i));
    const shuffled = [...base].reverse();
    const snapshot = { session_key: 'active', contextSource: null, currentEntry: entry('current'), positionSec: 27,
      userQueue: base.slice(0, 260), contextQueue: shuffled, contextBaseOrder: base, contextIncomplete: true,
      shuffle: true, repeat: 'off', updated_at: 1 };
    await db.saveLastPlayerSession(snapshot);
    assert.equal(fake.stores.last_player_session.size, 4);
    const rows = fake.stores.last_player_session;
    const original = rows.get('queue_segment:0');
    await db.saveLastPlayerSession({ ...snapshot, positionSec: 46 });
    assert.equal(rows.get('queue_segment:0'), original);
    assert.equal((await db.getLastPlayerSession()).positionSec, 46);
    const invalid = [...base];
    invalid[0] = entry('should-be-rolled-back');
    invalid[original.contextQueue.length] = { ...entry('cannot-clone'), fn() {} };
    await assert.rejects(db.saveLastPlayerSession({ ...snapshot, contextQueue: invalid }), { name: 'DataCloneError' });
    const restored = await db.getLastPlayerSession();
    assert.equal(restored.positionSec, 46);
    assert.deepEqual(restored.contextQueue, shuffled);
    assert.deepEqual(restored.contextBaseOrder, base);
    assert.deepEqual(restored.userQueue, snapshot.userQueue);
    assert.equal(restored.contextIncomplete, true);
    assert.equal(restored.contextQueue[0].art.path, '/art/332');
    await db.saveLastPlayerSession({ ...snapshot, userQueue: [], contextQueue: base.slice(0, 2), contextBaseOrder: base.slice(0, 2) });
    assert.equal(fake.stores.last_player_session.size, 2);
    assert.equal((await db.getLastPlayerSession()).contextQueue.length, 2);
    await db.saveLastPlayerSession({ ...snapshot, userQueue: [], contextQueue: [], contextBaseOrder: [] });
    assert.equal(rows.size, 1);
    assert.deepEqual((await db.getLastPlayerSession()).contextQueue, []);
    await db.saveLastPlayerSession(snapshot);
    fake.stores.last_player_session.delete('queue_segment:0');
    await assert.rejects(db.getLastPlayerSession(), /player_session_segment_missing/);
    fake.stores.last_player_session.set('active', { ...snapshot, contextBaseOrder: undefined });
    assert.equal((await db.getLastPlayerSession()).contextQueue.length, 333);
    await db.clearLastPlayerSession();
    assert.equal(fake.stores.last_player_session.has('active'), false);
  } finally { globalThis.indexedDB = prevIdb; }
});

test('1. adoptCatalogPlaylist completes 20 -> 47 with catalog_source_id mismatch while preserving all edits and removals', async () => {
  const fake = makeFakeIndexedDB();
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = fake.indexedDB;
  try {
    const offlineDb = loadTsModule('frontend-mobile-preview/src/services/musicOfflineDb.ts', {
      './musicPlaylistCompletion': loadTsModule('frontend-mobile-preview/src/services/musicPlaylistCompletion.ts', {}),
      './musicReleaseMerge': { mergeReleaseEdition: (a, b) => ({ ...a, ...b }), recoverReleaseTracksFromOffline: (r) => r },
      './musicPlayerSessionSegments': loadTsModule('frontend-mobile-preview/src/services/musicPlayerSessionSegments.ts', {}),
      './musicApi': {},
      '../types/musicLab': {},
      '../types/musicHub': {},
      './musicCoverBlobCache': { notifyCoverBlobChanged: () => {} },
    });

    const playlistId = 'catalog-playlist:youtube_music:RDCLAK5uy_n1i-4KsL0HZ9pwtz4ANf8UgZerROiCH5Q';
    // Server baseline snapshot saved earlier with 20 origin IDs (OMV/origin vid IDs)
    const baselineTracks = Array.from({ length: 20 }, (_, i) => ({
      release_id: null,
      art_path: `/api/music/catalog/v1/youtube_music/art/ea_${i + 1}`,
      recording: makeRecording(`rec:youtube_music:orig_${i + 1}`, `Synth Track ${i + 1}`, `orig_${i + 1}`),
    }));
    const baseline = {
      playlist_id: playlistId,
      name: '80s Synth Pop',
      description: 'Original desc',
      cover_url: '/api/music/catalog/art/orig-cover.jpg',
      tracks: baselineTracks,
    };

    // Adopt initial 20 tracks
    await offlineDb.adoptCatalogPlaylist(baseline);
    const beforeOverflow = structuredClone(fake.stores);
    const oversized = { ...baseline, tracks: Array(2001).fill(baseline.tracks[0]) };
    await assert.rejects(offlineDb.adoptCatalogPlaylist(oversized, baseline), /catalog_playlist_too_large/);
    assert.deepEqual(fake.stores, beforeOverflow);

    // Simulate user local edits: rename, custom cover, reorder first two, add custom track, delete track #5
    const stored = fake.stores.user_playlists.get(playlistId);
    assert.equal(stored.entries[0].art_path, '/api/music/catalog/v1/youtube_music/art/ea_1');
    const customEntry = {
      entry_id: 'custom_entry_99',
      recording_id: 'rec:youtube_music:user_custom_song',
      release_id: null,
      playlist_position: 20,
      added_at: Date.now(),
    };
    const editedEntries = stored.entries.filter((e) => e.entry_id !== `${playlistId}:5`);
    [editedEntries[0], editedEntries[1]] = [editedEntries[1], editedEntries[0]];
    editedEntries.push(customEntry);
    fake.stores.user_playlists.set(playlistId, {
      ...stored,
      name: 'My 80s Synth Pop (Edited)',
      cover_url: '/api/music/custom/my-cover.jpg',
      entries: editedEntries.map((e, idx) => ({ ...e, playlist_position: idx + 1 })),
      removed_entry_ids: [`${playlistId}:5`],
    });

    // Fresh origin fetch returns 47 tracks where verified ATV IDs differ from origin IDs
    const originTracks = Array.from({ length: 47 }, (_, i) => ({
      release_id: null,
      recording: makeRecording(`rec:youtube_music:atv_${i + 1}`, `Synth Track ${i + 1}`, `atv_${i + 1}`),
    }));
    // A repeated recording in a different catalog position is another occurrence.
    originTracks[25] = { ...originTracks[2] };
    const sourceRecordingIds = Array.from({ length: 47 }, (_, i) => `rec:youtube_music:orig_${i + 1}`);
    const fullSnapshot = {
      playlist_id: playlistId,
      name: '80s Synth Pop',
      description: 'Origin refreshed desc',
      cover_url: '/api/music/catalog/art/orig-cover.jpg',
      tracks: originTracks,
    };

    const res = await offlineDb.adoptCatalogPlaylist(fullSnapshot, baseline, sourceRecordingIds);
    assert.equal(res.addedCount, 27, 'Must append only the 27 missing tracks');
    assert.equal(res.playlist.name, 'My 80s Synth Pop (Edited)', 'User rename must be preserved');
    assert.equal(res.playlist.cover_url, '/api/music/custom/my-cover.jpg', 'User custom cover must be preserved');
    assert.equal(res.playlist.entries[0].recording_id, 'rec:youtube_music:orig_2', 'User reorder must be preserved');
    assert.equal(res.playlist.entries[1].recording_id, 'rec:youtube_music:orig_1', 'User reorder must be preserved');
    assert.equal(res.playlist.entries[1].art_path, '/api/music/catalog/v1/youtube_music/art/ea_1');
    assert.ok(
      res.playlist.entries.some((e) => e.entry_id === 'custom_entry_99'),
      'User manually added track must be preserved',
    );
    assert.ok(
      !res.playlist.entries.some((e) => e.entry_id === `${playlistId}:5`),
      'User-removed track #5 must NOT be resurrected',
    );
    // 19 remaining original + 1 custom + 27 appended = 47
    assert.equal(res.playlist.entries.length, 47);
    assert.ok(res.playlist.entries.some((e) => e.entry_id === `${playlistId}:26`));

    // Re-running completion is idempotent and respects newly removed appended track (#25)
    const afterFirst = fake.stores.user_playlists.get(playlistId);
    fake.stores.user_playlists.set(playlistId, {
      ...afterFirst,
      entries: afterFirst.entries.filter((e) => e.entry_id !== `${playlistId}:25`),
      removed_entry_ids: [...(afterFirst.removed_entry_ids || []), `${playlistId}:25`],
    });
    const res2 = await offlineDb.adoptCatalogPlaylist(fullSnapshot, baseline, sourceRecordingIds);
    assert.equal(res2.addedCount, 0, 'Second completion pass must not resurrect removed track #25');
    assert.equal(res2.completionCommitted, false);
    assert.ok(!res2.playlist.entries.some((e) => e.entry_id === `${playlistId}:25`));

    const proofSnapshot = structuredClone(fullSnapshot);
    proofSnapshot.tracks[0].catalogOccurrence = {
      entry_id: 'first', position: 1, source_id: 'orig_1', collection_id: playlistId,
      kind: 'playlist', market: 'US', locale: 'en-US',
      audio: { id: 'atv_1', provider: 'youtube_music', version: null, edition_id: null },
    };
    const verified = await offlineDb.adoptCatalogPlaylist(proofSnapshot, baseline, sourceRecordingIds);
    assert.equal(verified.addedCount, 0);
    assert.equal(verified.completionCommitted, true);
    assert.ok(Object.values(verified.playlist.sourceMap).some(p => p.verified?.catalogOccurrence?.audio.id === 'atv_1'));
    const repeated = await offlineDb.adoptCatalogPlaylist(proofSnapshot, baseline, sourceRecordingIds);
    assert.equal(repeated.completionCommitted, false);
    assert.equal(repeated.playlist.completionPending.mutationId, verified.playlist.completionPending.mutationId);
    const stableSnapshot = structuredClone(proofSnapshot);
    const stableId = playlistId + '-stable';
    stableSnapshot.playlist_id = stableId;
    const stableBase = { ...baseline, playlist_id: stableId };
    stableSnapshot.tracks.forEach((track, i) => { track.source_occurrence_id = 'orig-slot-' + i; });
    await offlineDb.adoptCatalogPlaylist(stableBase);
    const withIds = await offlineDb.adoptCatalogPlaylist(stableSnapshot, stableBase, sourceRecordingIds);
    const digest = require('node:crypto').createHash('sha256')
      .update(JSON.stringify([stableId, 'orig-slot-20'])).digest('hex');
    assert.equal(withIds.playlist.entries[20].entry_id, 'occ:' + digest);
    assert.equal(withIds.playlist.entries.length, 47);
    assert.equal(new Set(withIds.playlist.entries.map(e => e.entry_id)).size, 47);
    await offlineDb.removeUserPlaylistEntry(stableId, 'occ:' + digest);
    const afterRemoval = await offlineDb.adoptCatalogPlaylist(stableSnapshot, stableBase, sourceRecordingIds);
    assert.equal(afterRemoval.playlist.entries.length, 46);
    assert.equal(afterRemoval.completionCommitted, false);

    const beforeConflict = structuredClone(fake.stores.user_playlists.get(playlistId));
    const conflictingSnapshot = {
      ...fullSnapshot,
      tracks: [...fullSnapshot.tracks, {
        release_id: null,
        recording: makeRecording('rec:youtube_music:user_custom_song', 'Custom', 'user_custom_song'),
      }],
    };
    await assert.rejects(
      offlineDb.adoptCatalogPlaylist(conflictingSnapshot, baseline, sourceRecordingIds),
      /catalog_playlist_ambiguous_occurrence/,
    );
    assert.deepEqual(fake.stores.user_playlists.get(playlistId), beforeConflict);
    const manyRemovals = Array.from({ length: 650 }, (_, i) => `removed_${i}`);
    const updated = await offlineDb.updateUserPlaylist(playlistId, { removed_entry_ids: manyRemovals });
    assert.equal(updated.removed_entry_ids.length, 650);
    assert.equal(updated.removed_entry_ids[0], 'removed_0');
    // The caller's in-memory copy may be stale after another tab adds an entry.
    const fromOtherTab = { ...customEntry, entry_id: 'other_tab_entry', playlist_position: updated.entries.length + 1 };
    fake.stores.user_playlists.set(playlistId, { ...updated, entries: [...updated.entries, fromOtherTab] });
    const removed = await offlineDb.removeUserPlaylistEntry(playlistId, updated.entries[0].entry_id);
    assert.ok(removed.entries.some(entry => entry.entry_id === 'other_tab_entry'));
    assert.ok(removed.removed_entry_ids.includes(updated.entries[0].entry_id));
    assert.equal(removed.removed_entry_ids.length, 651);
    assert.equal(await offlineDb.removeUserPlaylistEntry(playlistId, updated.entries[0].entry_id), null);
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('2. Playlist own cover occupies full square via primaryCoverCount and only falls back to track art if absent/failed', () => {
  const coverArt = loadTsModule('frontend-mobile-preview/src/services/musicCoverArt.ts', {
    './musicApi': { getCoverUrl: (id) => `/api/music/metadata/covers/${id}` },
  });

  const recordings = {};
  const entries = [];
  for (let i = 1; i <= 5; i += 1) {
    const rid = `rec:yt:t${i}`;
    recordings[rid] = makeRecording(rid, `Track ${i}`, `t${i}`);
    entries.push({ entry_id: `e${i}`, recording_id: rid, release_id: `rel_${i}`, playlist_position: i, added_at: i });
  }
  const releases = {};
  for (let i = 1; i <= 5; i += 1) {
    releases[`rel_${i}`] = {
      release_id: `rel_${i}`,
      album_title: `Alb ${i}`,
      edition_label: null,
      album_artist: 'Artist',
      release_year: 1985,
      release_date: null,
      total_tracks: 1,
      total_discs: 1,
      cover_art: { cover_id: `cov_${i}`, width: 500, height: 500 },
      match_confidence: 1,
      verification_status: 'verified',
      manual_override_fields: [],
      tracks: [{ release_id: `rel_${i}`, recording_id: `rec:yt:t${i}`, disc_number: 1, track_number: 1 }],
    };
  }

  const withOwnCover = {
    playlist_id: 'catalog-playlist:youtube_music:PL1',
    name: '80s Synth Pop',
    description: '',
    cover_url: '/api/music/catalog/art/playlist-cover.jpg',
    cover_blob_key: null,
    entries,
    created_at: 1,
    updated_at: 1,
  };
  const dispOwn = coverArt.resolvePlaylistCoverDisplay(withOwnCover, { recordings, releases });
  assert.equal(dispOwn.covers[0], '/api/music/catalog/art/playlist-cover.jpg');
  assert.equal(dispOwn.covers[1], 'idb-cover:catalog-cover:catalog-playlist:youtube_music:PL1');
  assert.equal(dispOwn.primaryCoverCount, 2, 'Own cover + cached catalog-cover must be primary');
  assert.ok(dispOwn.covers.length >= 6, 'Track covers remain available as fallback if own cover fails');

  const withoutOwnCover = { ...withOwnCover, cover_url: null, cover_blob_key: null };
  const dispNoOwn = coverArt.resolvePlaylistCoverDisplay(withoutOwnCover, { recordings, releases });
  assert.equal(dispNoOwn.primaryCoverCount, 0, 'Without own cover, mosaic uses track covers');
  assert.ok(dispNoOwn.covers.length >= 4);

  // Verify MusicCoverMosaic & consumers wire primaryCoverCount cleanly
  const mosaicSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicCoverMosaic.tsx'), 'utf8');
  assert.ok(mosaicSrc.includes('const mosaic = !singleCover && !hasAvailablePrimary && available.length >= 4;'));
  for (const rel of [
    'frontend-mobile-preview/src/components/music/hub/parts/MusicHero.tsx',
    'frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx',
    'frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx',
    'frontend-mobile-preview/src/components/music/hub/MusicLibraryRail.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.includes('primaryCoverCount'), `${rel} must pass primaryCoverCount`);
  }
});

test('3. React #310 hook-order check across MusicPlaylist, MusicRelease, MusicArtist, and MusicSong', () => {
  const hookRe = /\b(useState|useEffect|useMemo|useCallback|useRef|useLayoutEffect|useReducer|useContext|useSyncExternalStore|useMusicStore|useMusicPlayerStore|useMusicPreferencesStore)\s*\(/;
  const files = [
    'frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx',
    'frontend-mobile-preview/src/components/music/hub/screens/MusicRelease.tsx',
    'frontend-mobile-preview/src/components/music/hub/screens/MusicArtist.tsx',
    'frontend-mobile-preview/src/components/music/hub/screens/MusicSong.tsx',
  ];
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
    let inComp = false;
    let sawEarlyReturn = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^export const Music\w+/.test(line)) {
        inComp = true;
        continue;
      }
      if (!inComp) continue;
      if (/^  return\s*\(/.test(line)) break;
      if (/^  if\s*\(/.test(line) && lines.slice(i, i + 4).join('\n').includes('return')) {
        sawEarlyReturn = true;
      }
      if (sawEarlyReturn && /^  (?:const |let |var )?[^/]*$/.test(line) && hookRe.test(line)) {
        assert.fail(`Hook called after conditional return in ${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
});

test('4. Batch offline removal supports restricted batch-only and explicit remove-all without deleting library items', async () => {
  const removedCalls = [];
  const state = {
    recordings: {
      'rec:youtube_music:exclusive1': makeRecording('rec:youtube_music:exclusive1', 'Excl 1', 'exclusive1'),
      'rec:youtube_music:shared1': makeRecording('rec:youtube_music:shared1', 'Shared 1', 'shared1'),
      'rec:youtube_music:foreign1': makeRecording('rec:youtube_music:foreign1', 'Foreign 1', 'foreign1'),
    },
    entityAliases: {},
    offlineIndex: {
      'rec:youtube_music:exclusive1': { recording_id: 'rec:youtube_music:exclusive1', blob_key: 'b1' },
      'rec:youtube_music:shared1': { recording_id: 'rec:youtube_music:shared1', blob_key: 'b2' },
      'rec:youtube_music:foreign1': { recording_id: 'rec:youtube_music:foreign1', blob_key: 'b3' },
    },
    playlists: [
      {
        playlist_id: 'pl_a',
        entries: [
          { entry_id: 'e1', recording_id: 'rec:youtube_music:exclusive1', release_id: null, playlist_position: 1, added_at: 1 },
          { entry_id: 'e2', recording_id: 'rec:youtube_music:shared1', release_id: null, playlist_position: 2, added_at: 2 },
        ],
      },
      {
        playlist_id: 'pl_b',
        entries: [
          { entry_id: 'e3', recording_id: 'rec:youtube_music:shared1', release_id: null, playlist_position: 1, added_at: 1 },
        ],
      },
    ],
    savedAlbums: {},
    removeOffline: async (recId) => {
      removedCalls.push(recId);
      delete state.offlineIndex[recId];
    },
    refreshStorageQuota: async () => {},
  };

  const prevStorage = globalThis.localStorage;
  const storageMap = new Map();
  storageMap.set('imagex_music_download_v1:pl_a', JSON.stringify({
    albumId: 'pl_a',
    active: false,
    states: {
      'youtube_music:song:exclusive1': 'saved',
      'youtube_music:song:shared1': 'saved',
    },
    createdByBatchRecordingIds: ['rec:youtube_music:exclusive1'],
    preexistingRecordingIds: ['rec:youtube_music:shared1'],
  }));
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    key: (i) => Array.from(storageMap.keys())[i] ?? null,
    get length() { return storageMap.size; },
  };

  try {
    const albumDl = loadTsModule('frontend-mobile-preview/src/services/musicAlbumDownload.ts', {
      react: { useSyncExternalStore: () => null },
      '../types/musicCatalog': { refKey: (r) => `${r.provider}:${r.kind}:${r.id}` },
      '../types/musicLab': {},
      '../types/musicHub': {},
      '../store/useMusicStore': { useMusicStore: { getState: () => state } },
      '../store/useContentSafetyStore': {
        selectIsMusicLockedBySafeMode: () => false,
        useContentSafetyStore: { getState: () => ({}) },
      },
      './musicActions': {
        computeSha256Hex: async () => '0'.repeat(64),
        findLocalRecordingIdForSong: (song) => `rec:${song.ref.provider}:${song.ref.id}`,
        saveDiscoveredSongOffline: async () => {},
      },
      './musicApi': { saveSharedAlbum: async () => {} },
      './musicCatalogApi': {},
      './musicCoverBlobCache': { cacheRemoteCoverBlob: async () => {} },
      './musicOfflineDb': { getCoverBlob: async () => null },
      './musicSafetySession': { registerMusicSafetyCleanup: () => () => {} },
      './backgroundActivityStore': {
        emitBackgroundNotification: () => {},
        getActivityLanguage: () => 'pt-BR',
        removeBackgroundActivity: () => {},
        upsertBackgroundActivity: () => {},
      },
    });

    const songs = [
      { ref: { provider: 'youtube_music', kind: 'song', id: 'exclusive1' }, title: 'Excl 1', artists: [], featuring: [], available: true, can_stream: true },
      { ref: { provider: 'youtube_music', kind: 'song', id: 'shared1' }, title: 'Shared 1', artists: [], featuring: [], available: true, can_stream: true },
    ];

    // Restricted removal removes only exclusive1 and keeps shared1
    const restricted = await albumDl.removeCollectionDownloads({ collectionId: 'pl_a', songs });
    assert.equal(restricted.removedCount, 1);
    assert.equal(restricted.keptSharedCount, 1);
    assert.deepEqual(removedCalls, ['rec:youtube_music:exclusive1']);
    assert.ok(state.offlineIndex['rec:youtube_music:shared1'], 'Shared copy must remain offline');

    // Explicit remove-all removes remaining shared1, ignores foreign1, preserves library items
    removedCalls.length = 0;
    const removeAll = await albumDl.removeCollectionDownloads({
      collectionId: 'pl_a',
      songs,
      confirmedAllRecordingIds: ['rec:youtube_music:shared1', 'rec:youtube_music:foreign1'],
    });
    assert.equal(removeAll.removedCount, 1);
    assert.equal(removeAll.keptSharedCount, 0);
    assert.deepEqual(removedCalls, ['rec:youtube_music:shared1']);
    assert.ok(state.offlineIndex['rec:youtube_music:foreign1'], 'Foreign recording outside collection must NEVER be removed');
    assert.equal(Object.keys(state.recordings).length, 3, 'Library recordings must never be deleted');
    assert.equal(state.playlists.length, 2, 'Library playlists must never be deleted');
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test('offline recording must match the selected remote recording', () => {
  const { recordingMatchesQueueSource, offlineAudioMatchesQueueSource } = loadTsModule('frontend-mobile-preview/src/services/musicPlaybackIdentity.ts', {});
  const entry = { kind: 'song', ref: { provider: 'youtube_music', id: 'selected' }, version_tag: 'Live' };
  const rec = { source_ref: { provider: 'youtube', external_id: 'selected' }, version_tag: 'Live' };
  assert.equal(recordingMatchesQueueSource(entry, rec), true);
  assert.equal(recordingMatchesQueueSource(entry, { ...rec, source_ref: { provider: 'youtube', external_id: 'other' } }), false);
  assert.equal(recordingMatchesQueueSource(entry, { ...rec, version_tag: 'Studio' }), false);
  assert.equal(recordingMatchesQueueSource(entry, undefined), false);
  assert.equal(recordingMatchesQueueSource({ ...entry, ref: { provider: 'device', id: 'local' } }, undefined), true);
  assert.equal(offlineAudioMatchesQueueSource(entry, { audio_source: { provider: 'youtube_music', id: 'selected' } }), true);
  assert.equal(offlineAudioMatchesQueueSource(entry, { audio_source: { provider: 'youtube_music', id: 'other' } }), false);
  assert.equal(offlineAudioMatchesQueueSource(entry, {}), false);
  assert.equal(offlineAudioMatchesQueueSource({ ...entry, ref: { provider: 'device', id: 'local' } }, {}), true);
});

test('playlist page merge updates an occurrence and rejects conflicting positions', () => {
  const selection = loadTsModule('frontend-mobile-preview/src/services/musicQueueSelection.ts', {});
  const { mergeRemotePlaylistEntries } = loadTsModule('frontend-mobile-preview/src/components/music/hub/screens/remotePlaylistState.ts', {
    '../../../../services/musicQueueSelection': selection,
  });
  const entry = (id, position, songId) => ({ entry_id: id, position, song: { ref: { id: songId } } });
  const original = [entry('a', 1, 'pending'), entry('b', 2, 'same')];
  const merged = mergeRemotePlaylistEntries(original, [entry('a', 1, 'resolved'), entry('c', 3, 'same')]);
  assert.deepEqual(merged.map(item => item.entry_id), ['a', 'b', 'c']);
  assert.equal(merged[0].song.ref.id, 'resolved');
  assert.equal(original[0].song.ref.id, 'pending');
  assert.throws(() => mergeRemotePlaylistEntries(original, [entry('a', 3, 'resolved')]), /playlist_manifest_changed/);
  assert.throws(() => mergeRemotePlaylistEntries(original, [entry('new', 2, 'same')]), /playlist_manifest_changed/);
});

test('playlist reader shares requests, retries failures and ignores responses after cancellation', async () => {
  const selection = loadTsModule('frontend-mobile-preview/src/services/musicQueueSelection.ts', {});
  const { RemotePlaylistReader } = loadTsModule('frontend-mobile-preview/src/components/music/hub/screens/remotePlaylistState.ts', {
    '../../../../services/musicQueueSelection': selection,
  });
  const item = (id, position) => ({ entry_id: id, position, song: { ref: { id } } });
  const detail = (items, cursor) => ({ playlist: { ref: { provider: 'youtube_music', id: 'list' } },
    entries: { items, next_cursor: cursor } });
  const initial = { detail: detail([item('a', 1)], 'one'), partial: false, issues: [] };
  const calls = [];
  const updates = [];
  let release;
  const reader = new RemotePlaylistReader(initial, (cursor) => {
    calls.push(cursor);
    if (cursor === 'one') return new Promise(resolve => { release = resolve; });
    return Promise.resolve({ data: detail([item('c', 3)], null), issues: [], partial: false });
  }, snapshot => updates.push(snapshot));
  const first = reader.readNext();
  const all = reader.readAll();
  assert.deepEqual(calls, ['one']);
  release({ data: detail([item('b', 2)], 'two'), issues: [], partial: false });
  await first;
  const final = await all;
  assert.deepEqual(calls, ['one', 'two']);
  assert.deepEqual(final.detail.entries.items.map(entry => entry.entry_id), ['a', 'b', 'c']);
  assert.equal(updates.length, 2);

  let attempts = 0;
  const retry = new RemotePlaylistReader(initial, async () => {
    if (++attempts === 1) throw new Error('network');
    return { data: detail([item('b', 2)], null), issues: [], partial: false };
  }, () => {});
  await assert.rejects(retry.readNext(), /network/);
  assert.equal((await retry.readNext()).detail.entries.items.length, 2);
  assert.equal(attempts, 2);

  let complete;
  let published = false;
  const closed = new RemotePlaylistReader(initial, () => new Promise(resolve => { complete = resolve; }), () => { published = true; });
  const pending = closed.readNext();
  closed.close();
  complete({ data: detail([item('b', 2)], null), issues: [], partial: false });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(published, false);
  assert.equal(closed.current().detail.entries.items.length, 1);

  let finishRetained;
  let retainedUpdates = 0;
  const retained = new RemotePlaylistReader(initial, () => new Promise(resolve => { finishRetained = resolve; }), () => {});
  const releasePlayer = retained.retain();
  retained.subscribe(() => { retainedUpdates++; });
  const afterNavigation = retained.readNext();
  retained.close();
  finishRetained({ data: detail([item('b', 2)], null), issues: [], partial: false });
  assert.equal((await afterNavigation).detail.entries.items.length, 2);
  assert.equal(retainedUpdates, 1);
  releasePlayer();
  releasePlayer();
  await assert.rejects(retained.readNext(), { name: 'AbortError' });
});

test('queue selection retains the selected repeated occurrence after filtering', () => {
  const { selectPlayableQueue } = loadTsModule('frontend-mobile-preview/src/services/musicQueueSelection.ts', {});
  const song = (id, available = true, provider = 'youtube_music') => ({ ref: { id, provider }, available });
  const first = song('same');
  const last = song('same');
  const queue = [first, song('unavailable', false), song('other'), last];
  assert.equal(selectPlayableQueue(first, queue, 0).startIndex, 0);
  assert.equal(selectPlayableQueue(last, queue, 3).startIndex, 2);
  assert.equal(selectPlayableQueue(last, queue).startIndex, 2);
  assert.equal(selectPlayableQueue(song('same', true, 'other'), queue).songs.length, 4);
});

test('progressive player queue preserves removals and waits for more context before repeat', () => {
  const { useMusicPlayerStore: player } = loadTsModule('frontend-mobile-preview/src/store/useMusicPlayerStore.ts', {
    zustand: { create: initializer => {
      let state = {};
      const set = update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; };
      const get = () => state;
      state = initializer(set, get);
      return { getState: get, setState: set };
    } },
    '../services/musicOfflineDb': { clearLastPlayerSession: async () => {}, getLastPlayerSession: async () => null, saveLastPlayerSession: async () => {} },
    './useMusicPreferencesStore': { useMusicPreferencesStore: { getState: () => ({ openContextOnPlay: false, autoplayEnabled: true, isPrivateSessionActive: () => false }) } },
    './useContentSafetyStore': { useContentSafetyStore: { getState: () => ({}) }, selectIsMusicLockedForAudio: () => false },
    '../services/musicPlaybackIdentity': { patchQueueEntryForOfflineReplacement: entry => entry },
    '../services/musicPlaybackResilience': { MAX_RECONNECT_ATTEMPTS: 4 },
  });
  const entry = id => ({ entry_id: id, kind: 'song', recording_id: id, title: id });
  player.getState().playEntries([entry('a'), entry('b'), entry('c')]);
  const id = player.getState().beginProgressiveContext(['a', 'b', 'c']);
  player.getState().removeQueueEntry('context', 'b');
  player.getState().appendProgressiveContext(id, [
    { occurrenceId: 'b', entry: entry('b') }, { occurrenceId: 'd', entry: entry('d') },
    { occurrenceId: 'd', entry: entry('d') }, { occurrenceId: 'e', entry: entry('e') },
  ]);
  assert.deepEqual(player.getState().contextQueue.map(item => item.title), ['c', 'd', 'e']);
  player.setState({ repeat: 'all' });
  assert.equal(player.getState().nextTrack(true).title, 'c');
  assert.equal(player.getState().nextTrack(true).title, 'd');
  assert.equal(player.getState().nextTrack(true).title, 'e');
  assert.equal(player.getState().nextTrack(true), null);
  assert.equal(player.getState().status, 'buffering');
  assert.equal(player.getState().progressiveContext.waiting, true);
  player.getState().appendProgressiveContext(id, [{ occurrenceId: 'f', entry: entry('f') }]);
  assert.equal(player.getState().currentEntry.title, 'f');
  assert.equal(player.getState().progressiveContext.waiting, false);
  player.getState().nextTrack(true);
  player.getState().setPlaying(false);
  player.getState().finishProgressiveContext(id);
  assert.equal(player.getState().status, 'paused');
  player.getState().setPlaying(true);
  assert.equal(player.getState().currentEntry.title, 'a');
  player.getState().playEntries([entry('replacement')]);
  player.getState().appendProgressiveContext(id, [{ occurrenceId: 'late', entry: entry('late') }]);
  assert.equal(player.getState().contextQueue.length, 0);
  player.getState().playEntries([entry('start'), entry('one'), entry('two')]);
  const shuffleId = player.getState().beginProgressiveContext(['start', 'one', 'two']);
  player.getState().toggleShuffle();
  const before = player.getState().contextQueue.map(item => item.title);
  player.getState().appendProgressiveContext(shuffleId, [
    { occurrenceId: 'three', entry: entry('three') }, { occurrenceId: 'four', entry: entry('four') },
  ]);
  assert.deepEqual(player.getState().contextQueue.filter(item => before.includes(item.title)).map(item => item.title), before);
  assert.deepEqual(player.getState().contextBaseOrder.map(item => item.title), ['one', 'two', 'three', 'four']);

  player.getState().toggleShuffle();
  player.getState().playEntries([entry('active')]);
  const sorted = player.getState().beginProgressiveContext(['active']);
  const queue = () => player.getState().contextQueue;
  const titles = () => queue().map(item => item.title);
  const generation = player.getState().generation;
  const append = names => player.getState().appendProgressiveContext(sorted,
    names.map(name => ({ occurrenceId: name, entry: entry(name) })),
    (a, b) => a.title.localeCompare(b.title));
  player.getState().addToUserQueue(entry('manual'));
  append(['B', 'E', 'D']);
  const b = queue()[0];
  append(['A', 'C']);
  assert.deepEqual(titles(), ['A', 'B', 'C', 'D', 'E']);
  assert.equal(queue()[1], b);
  player.getState().reorderQueueEntry('context', 2, 0);
  player.getState().removeQueueEntry('context', b.entry_id);
  append(['B', 'AA', 'DD']);
  assert.deepEqual(titles(), ['C', 'A', 'AA', 'D', 'DD', 'E']);
  player.getState().toggleShuffle();
  player.getState().reorderQueueEntry('context', 2, 0);
  const prefix = queue().slice(0, 3);
  append(['AB', 'F', 'G']);
  assert.deepEqual(queue().slice(0, 3), prefix);
  player.getState().toggleShuffle();
  assert.deepEqual(titles(), ['C', 'A', 'AA', 'AB', 'D', 'DD', 'E', 'F', 'G']);
  assert.equal(player.getState().generation, generation);
  assert.equal(player.getState().currentEntry.title, 'active');
  assert.deepEqual(player.getState().userQueue.map(item => item.title), ['manual']);

  player.getState().playEntries([entry('start')]);
  const unordered = player.getState().beginProgressiveContext(['start']);
  player.getState().toggleShuffle();
  for (const position of [5, 2, 4, 3]) {
    player.getState().appendProgressiveContext(unordered, [{
      occurrenceId: 'occ-' + position,
      entry: { ...entry('same-recording'), catalogOccurrence: { position } },
    }]);
  }
  player.getState().toggleShuffle();
  assert.deepEqual(queue().map(e => e.catalogOccurrence.position), [2, 3, 4, 5]);
  assert.equal(new Set(queue().map(e => e.entry_id)).size, 4);
});

test('playlist reader extends the live player queue after screen closes and stops on replacement', async () => {
  const queueSelection = loadTsModule('frontend-mobile-preview/src/services/musicQueueSelection.ts', {});
  const readerModule = loadTsModule('frontend-mobile-preview/src/components/music/hub/screens/remotePlaylistState.ts', {
    '../../../../services/musicQueueSelection': queueSelection,
  });
  const { startProgressivePlaylistPlayback } = loadTsModule('frontend-mobile-preview/src/services/musicProgressivePlaylistPlayback.ts', {
    '../components/music/hub/screens/remotePlaylistState': readerModule,
  });
  const { useMusicPlayerStore: player } = loadTsModule('frontend-mobile-preview/src/store/useMusicPlayerStore.ts', {
    zustand: { create: initializer => {
      let state = {};
      const listeners = new Set();
      const set = update => { const prev = state; state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; for (const fn of listeners) fn(state, prev); };
      const get = () => state;
      state = initializer(set, get);
      return { getState: get, setState: set, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
    } },
    '../services/musicOfflineDb': { clearLastPlayerSession: async () => {}, getLastPlayerSession: async () => null, saveLastPlayerSession: async () => {} },
    './useMusicPreferencesStore': { useMusicPreferencesStore: { getState: () => ({ openContextOnPlay: false, autoplayEnabled: false, isPrivateSessionActive: () => false }) } },
    './useContentSafetyStore': { useContentSafetyStore: { getState: () => ({}) }, selectIsMusicLockedForAudio: () => false },
    '../services/musicPlaybackIdentity': { patchQueueEntryForOfflineReplacement: entry => entry },
    '../services/musicPlaybackResilience': { MAX_RECONNECT_ATTEMPTS: 4 },
  });
  const song = id => ({ entry_id: id, kind: 'song', recording_id: id, title: id });
  const item = (id, position) => ({ entry_id: id, position, song: song(id) });
  const detail = (items, cursor) => ({ playlist: { ref: { provider: 'youtube_music', id: 'list' } }, entries: { items, next_cursor: cursor } });
  const initial = { detail: detail([item('a', 1), item('b', 2)], 'next'), partial: false, issues: [] };
  let resolvePage;
  const reader = new readerModule.RemotePlaylistReader(initial, () => new Promise(resolve => { resolvePage = resolve; }), () => {});
  player.getState().playEntries([song('a'), song('b')]);
  startProgressivePlaylistPlayback({ reader, player, initialOccurrenceIds: ['a', 'b'],
    toQueue: entries => entries.map(row => ({ occurrenceId: row.entry_id, entry: row.song })) });
  player.getState().removeQueueEntry('context', 'b');
  reader.close();
  resolvePage({ data: detail([item('c', 3), item('d', 4)], null), partial: false, issues: [] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(player.getState().contextQueue.map(row => row.title), ['c', 'd']);
  assert.equal(player.getState().progressiveContext, null);

  let resolveOld;
  const oldReader = new readerModule.RemotePlaylistReader(initial, () => new Promise(resolve => { resolveOld = resolve; }), () => {});
  player.getState().playEntries([song('a')]);
  startProgressivePlaylistPlayback({ reader: oldReader, player, initialOccurrenceIds: ['a'],
    toQueue: entries => entries.map(row => ({ occurrenceId: row.entry_id, entry: row.song })) });
  oldReader.close();
  player.getState().playEntries([song('replacement')]);
  resolveOld({ data: detail([item('late', 3)], null), partial: false, issues: [] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(player.getState().currentEntry.title, 'replacement');
  assert.equal(player.getState().contextQueue.length, 0);

  let attempts = 0;
  const retryReader = new readerModule.RemotePlaylistReader(initial, async () => {
    if (++attempts === 1) throw new Error('network');
    return { data: detail([item('c', 3)], null), partial: false, issues: [] };
  }, () => {});
  player.getState().playEntries([song('a'), song('b')]);
  startProgressivePlaylistPlayback({ reader: retryReader, player, initialOccurrenceIds: ['a', 'b'],
    toQueue: entries => entries.map(row => ({ occurrenceId: row.entry_id, entry: row.song })) });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(player.getState().progressiveContext.state, 'error');
  retryReader.close();
  const retry = player.getState().progressiveContext.retry;
  await Promise.all([retry(), retry()]);
  assert.equal(attempts, 2);
  assert.deepEqual(player.getState().contextQueue.map(row => row.title), ['b', 'c']);
  assert.equal(player.getState().progressiveContext, null);
  await retry();
  assert.equal(attempts, 2);

  const firstBatch = { detail: detail([item('a', 1), item('b', 2), item('z', 3)], 'next'), partial: false, issues: [] };
  const sortedReader = new readerModule.RemotePlaylistReader(firstBatch, async () => ({
    data: detail([item('aa', 4), item('m', 5)], null), partial: false, issues: [],
  }), () => {});
  const rows = new Map();
  const filters = { filterText: '', onlyDownloaded: false, offlineIds: new Set(), sortMode: 'title' };
  player.getState().playEntries([song('b')]);
  const active = player.getState().currentEntry;
  startProgressivePlaylistPlayback({
    reader: sortedReader, player, initialOccurrenceIds: ['b'], skippedOccurrenceIds: ['a'],
    compare: (x, y) => readerModule.comparePlaylistRows(rows.get(x.title), rows.get(y.title), filters.sortMode),
    toQueue: entries => readerModule.computeVisiblePlaylistRows(readerModule.remoteEntriesToTrackRows(entries), filters)
      .map(row => {
        rows.set(row.entryId, row);
        return { occurrenceId: row.entryId, entry: row.song };
      }),
  });
  assert.deepEqual(player.getState().progressiveContext.seen, ['b', 'z']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(player.getState().currentEntry, active);
  assert.deepEqual(player.getState().contextQueue.map(row => row.title), ['aa', 'm', 'z']);
  assert.equal(player.getState().progressiveContext, null);
  sortedReader.close();
});

test('album refresh sends a fresh request but keeps the canonical cache key', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ data: { album: { ref: { provider: 'youtube_music', id: 'album' } } }, freshness: 'fresh', partial: false, issues: [] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const api = loadTsModule('frontend-mobile-preview/src/services/musicCatalogApi.ts', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': { rememberMusicAccess: () => {}, detectSupportedAudioCodecs: () => [] },
      './musicCatalogCache': {
        clearMusicCatalogCache: async () => {}, deleteCatalogSnapshotsByPrefix: async () => {},
        isMusicCatalogCacheSafeModeLocked: () => false, readCatalogSnapshot: async () => null,
        setMusicCatalogCacheSafeModeLocked: () => {}, writeCatalogSnapshot: async () => {},
      },
    });
    await api.getCatalogAlbum('youtube_music', 'album', { locale: 'en-US', market: 'US' });
    await api.getCatalogAlbum('youtube_music', 'album', { locale: 'en-US', market: 'US', refresh: true });
    await api.getCatalogAlbum('youtube_music', 'album', { locale: 'en-US', market: 'US' });
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[0], 'http://localhost').searchParams.has('refresh'), false);
    assert.equal(new URL(requests[1], 'http://localhost').searchParams.get('refresh'), '1');
  } finally { globalThis.fetch = originalFetch; }
});

test('catalog never resumes a cached collection cursor or returns an old cursor offline', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const writes = [];
  let offline = false;
  let denied = false;
  const oldSnapshot = { data: { playlist: { ref: { provider: 'youtube_music', id: 'list' } },
    entries: { items: [{ entry_id: 'a' }], next_cursor: 'expired' } },
    freshness: 'fresh', partial: false, issues: [] };
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (offline) throw new TypeError('network');
    if (denied) return new Response('{}', { status: 403 });
    return new Response(JSON.stringify(oldSnapshot), { status: 200 });
  };
  try {
    const api = loadTsModule('frontend-mobile-preview/src/services/musicCatalogApi.ts', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': { rememberMusicAccess: () => {}, detectSupportedAudioCodecs: () => [] },
      './musicCatalogCache': {
        clearMusicCatalogCache: async () => {}, deleteCatalogSnapshotsByPrefix: async () => {},
        isMusicCatalogCacheSafeModeLocked: () => false, readCatalogSnapshot: async () => oldSnapshot,
        setMusicCatalogCacheSafeModeLocked: () => {}, writeCatalogSnapshot: async (...args) => { writes.push(args); },
      },
    });
    const options = { locale: 'en-US', market: 'US' };
    await api.getCatalogPlaylist('youtube_music', 'list', options);
    await api.getCatalogPlaylist('youtube_music', 'list', options);
    assert.equal(calls.length, 2);
    assert.equal(writes.length, 0);
    await api.getCatalogPlaylist('youtube_music', 'list', { ...options, cursor: 'expired' });
    await api.getCatalogPlaylist('youtube_music', 'list', { ...options, cursor: 'expired' });
    assert.equal(calls.length, 4);
    offline = true;
    const stale = await api.getCatalogPlaylist('youtube_music', 'list', options);
    assert.equal(stale.data.entries.next_cursor, null);
    assert.equal(stale.data.entries.items.length, 1);
    assert.equal(stale.partial, true);
    assert.ok(stale.issues.some(issue => issue.retryable));
    assert.equal(oldSnapshot.data.entries.next_cursor, 'expired');
    await assert.rejects(api.getCatalogPlaylist('youtube_music', 'list', { ...options, cursor: 'expired' }));
    offline = false;
    denied = true;
    await assert.rejects(api.getCatalogPlaylist('youtube_music', 'list', options), { status: 403 });
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(api.getCatalogPlaylist('youtube_music', 'list', { ...options, signal: aborted.signal }), { name: 'AbortError' });
  } finally { globalThis.fetch = originalFetch; }
});

test('refresh with an incomplete collection evicts an older complete RAM snapshot', async () => {
  const originalFetch = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async () => {
    count++;
    return new Response(JSON.stringify({ data: { playlist: { ref: { provider: 'youtube_music', id: 'list' } },
      entries: { items: [], next_cursor: count === 1 ? null : 'pending' } }, freshness: 'fresh', partial: false, issues: [] }), { status: 200 });
  };
  try {
    const api = loadTsModule('frontend-mobile-preview/src/services/musicCatalogApi.ts', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': { rememberMusicAccess: () => {}, detectSupportedAudioCodecs: () => [] },
      './musicCatalogCache': {
        clearMusicCatalogCache: async () => {}, deleteCatalogSnapshotsByPrefix: async () => {},
        isMusicCatalogCacheSafeModeLocked: () => false, readCatalogSnapshot: async () => null,
        setMusicCatalogCacheSafeModeLocked: () => {}, writeCatalogSnapshot: async () => {},
      },
    });
    await api.getCatalogPlaylist('youtube_music', 'list');
    await api.getCatalogPlaylist('youtube_music', 'list', { bypassCache: true });
    const result = await api.getCatalogPlaylist('youtube_music', 'list');
    assert.equal(count, 3);
    assert.equal(result.data.entries.next_cursor, 'pending');
  } finally { globalThis.fetch = originalFetch; }
});

test('album pagination publishes pages and rejects a conflicting position', async () => {
  const ref = { provider: 'youtube_music', kind: 'album', id: 'edition' };
  const row = (number, id) => ({ disc_number: 1, track_number: number, song: { ref: { provider: 'youtube_music', kind: 'song', id } } });
  const detail = (items, cursor) => ({ album: { ref }, tracks: { items, next_cursor: cursor } });
  let conflict = false;
  const calls = [];
  const module = loadTsModule('frontend-mobile-preview/src/services/musicAlbumDownload.ts', {
    react: { useSyncExternalStore: () => null },
    '../types/musicCatalog': {}, '../types/musicLab': {}, '../types/musicHub': {},
    '../store/useMusicStore': {}, '../store/useContentSafetyStore': {}, './musicActions': {},
    './musicApi': {}, './musicCoverBlobCache': {}, './musicOfflineDb': {},
    './musicSafetySession': { registerMusicSafetyCleanup: () => () => {} },
    './backgroundActivityStore': {
      emitBackgroundNotification: () => {},
      getActivityLanguage: () => 'pt-BR',
      removeBackgroundActivity: () => {},
      upsertBackgroundActivity: () => {},
    },
    './musicCatalogApi': { getCatalogAlbum: async (_provider, _id, options) => {
      calls.push(options);
      return { data: detail([row(1, conflict ? 'wrong' : 'one'), row(2, 'two')], null), partial: false, issues: [] };
    } },
  });
  const updates = [];
  const full = await module.completeAlbum(detail([row(1, 'one')], 'next'), undefined, {
    locale: 'en-US', market: 'US', onPage: page => updates.push(page),
  });
  assert.equal(full.tracks.items.length, 2);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].tracks.next_cursor, null);
  assert.equal(calls[0].locale, 'en-US');
  assert.equal(calls[0].market, 'US');
  const choices = [
    { disc_number: 1, track_number: 1, song: { ref: { id: 'studio' }, title: 'Song', version_tag: null } },
    { disc_number: 1, track_number: 2, song: { ref: { id: 'live' }, title: 'Song (Live)', version_tag: 'Live' } },
  ];
  const expected = { title: 'Song', versionTag: null, externalId: null, disc: 1, track: 1 };
  assert.equal(module.selectAlbumReplacementRow(choices, expected).song.ref.id, 'studio');
  assert.equal(module.selectAlbumReplacementRow(choices, { ...expected, track: 2 }), undefined);
  assert.equal(module.selectAlbumReplacementRow(choices, { ...expected, title: 'Song (Live)', versionTag: 'Live', track: 2 }).song.ref.id, 'live');
  assert.equal(module.selectAlbumReplacementRow([...choices, choices[0]], { ...expected, track: null }), undefined);
  conflict = true;
  await assert.rejects(module.completeAlbum(detail([row(1, 'one')], 'next')), /album_manifest_changed/);
});

test('5. Vertical mouse-wheel scrolls the page on ALL Music Hub carousels and Home aligns Trending to resolvedMarket', () => {
  const shelfSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicShelf.tsx'), 'utf8');
  assert.ok(shelfSrc.includes('preserveVerticalWheel = true'), 'MusicShelf must default preserveVerticalWheel to true');
  assert.ok(shelfSrc.includes('MusicShelfArrows'), 'MusicShelf must keep desktop arrow buttons');

  const qpSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicQuickPicksGrid.tsx'), 'utf8');
  assert.ok(qpSrc.includes('data-preserve-vertical-wheel="true"'), 'MusicQuickPicksGrid must preserve vertical wheel');

  const recSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicRecommendationShelf.tsx'), 'utf8');
  assert.ok(recSrc.includes('data-preserve-vertical-wheel="true"'), 'MusicRecommendationShelf must preserve vertical wheel');

  const homeSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicHome.tsx'), 'utf8');
  assert.ok(homeSrc.includes('const regionProfile = useMusicRegionProfile(language, dt.trending.markets);'), 'MusicHome must derive market via useMusicRegionProfile');
  assert.ok(homeSrc.includes('const resolvedMarket = regionProfile.market;'), 'MusicHome must read resolvedMarket from regionProfile');
  assert.ok(homeSrc.includes('market: resolvedMarket'), 'MusicHome must pass resolvedMarket to getCatalogHome');
  assert.ok(homeSrc.includes('showRank={isTrendingShelf}'), 'MusicHome must show rank badges on Trending shelves');
  assert.ok(!homeSrc.includes("preserveVerticalWheel={shelf.id === 'local_continue_listening'}"), 'MusicHome must not restrict vertical wheel to one shelf');

  // Verify OMV unavailable guard in MusicPlaylist toCatalogSnapshot and f0b5dec preservation in MusicSong
  const plSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx'), 'utf8');
  assert.ok(plSrc.includes("row.available && row.can_stream && row.ref.provider === 'youtube_music' && !row.ref.id.startsWith('unavail_')"));
  assert.ok(plSrc.includes('role="status"'));

  const songSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicSong.tsx'), 'utf8');
  assert.ok(songSrc.includes('t.player.tabLyrics'), 'Commit f0b5dec must remain intact');
});
