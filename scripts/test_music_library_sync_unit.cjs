/**
 * Unit tests for cross-device Music Library Sync (Frente B).
 *
 * Tests the REAL TypeScript modules (`musicLibrarySync.ts`, `musicDeviceHandoff.ts`,
 * `useMusicStore.ts`) compiled via TypeScript in Node:
 * 1. Strict sanitization (never sends cover_blob_key, offline_blob_key, blob:/data: URLs)
 * 2. Automatic recording bundling for playlists and liked_tracks (guarantees remote playback)
 * 3. Offline outbox persistence, deduplication (last-write-wins), and flush on reconnect
 * 4. Safe initial bootstrap (lastRevision === 0): empty device never wipes server;
 *    populated device uploads only missing entities and respects server tombstones (deleted: true)
 * 5. Offline isolation: applySyncedLibraryEntities preserves local cover_blob_key,
 *    NEVER touches offlineIndex / offlineJobs, and NEVER re-enqueues to outbox
 * 6. SSE `library_changed` dispatch + Safe Mode teardown + clean TypeScript transpilation
 *    of ALL created/modified .ts/.tsx files.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ts = require('../frontend-mobile-preview/node_modules/typescript');
function compile(source, fileName) {
  const output = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  assert.equal((output.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return output.outputText;
}

const repoRoot = path.resolve(__dirname, '..');
const syncModulePath = path.join(
  repoRoot,
  'frontend-mobile-preview/src/services/musicLibrarySync.ts',
);
const handoffModulePath = path.join(
  repoRoot,
  'frontend-mobile-preview/src/services/musicDeviceHandoff.ts',
);
const storeModulePath = path.join(
  repoRoot,
  'frontend-mobile-preview/src/store/useMusicStore.ts',
);

function createFakeStorage() {
  const m = new Map();
  return {
    _m: m,
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
    clear() { m.clear(); },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    active,
    setTimeout(fn, ms) {
      const id = nextId++;
      active.set(id, { fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = active.get(id);
      if (t) t.cleared = true;
      active.delete(id);
    },
    setInterval() { return nextId++; },
    clearInterval() {},
    flushAll() {
      for (const [id, t] of Array.from(active.entries())) {
        active.delete(id);
        if (!t.cleared) t.fn();
      }
    },
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = listeners.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
      return true;
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}

function loadSyncModule({
  fetchImpl,
  storage = createFakeStorage(),
  timers = createFakeTimers(),
  online = true,
  deviceId = 'dev_test_pc_01',
} = {}) {
  const src = fs.readFileSync(syncModulePath, 'utf8');
  const compiled = compile(src, syncModulePath);

  const winTarget = createEventTarget();
  const docTarget = createEventTarget();
  const windowObj = {
    ...winTarget,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  };
  const documentObj = {
    ...docTarget,
    hidden: false,
  };
  const navigatorObj = { onLine: online };
  const safetyCleanups = [];

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    AbortController,
    CustomEvent: FakeCustomEvent,
    window: windowObj,
    document: documentObj,
    navigator: navigatorObj,
    localStorage: storage,
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({ revision: 0, entities: [] }) })),
    require(spec) {
      if (spec.endsWith('musicDeviceHandoff')) {
        return { getOrCreateMusicDeviceId: () => deviceId };
      }
      if (spec.endsWith('musicSafetySession')) {
        return {
          registerMusicSafetyCleanup: (fn) => {
            safetyCleanups.push(fn);
            return () => {};
          },
        };
      }
      throw new Error(`Unexpected require in musicLibrarySync: ${spec}`);
    },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(compiled, sandbox, { filename: syncModulePath });
  return {
    mod: sandbox.module.exports,
    windowObj,
    documentObj,
    navigatorObj,
    storage,
    timers,
    safetyCleanups,
  };
}

function loadStoreWithSync({ syncMod, storage = createFakeStorage() }) {
  const src = fs.readFileSync(storeModulePath, 'utf8');
  const compiled = compile(src, storeModulePath);

  // Minimal Zustand implementation for testing real useMusicStore actions
  function create(initializer) {
    let state;
    const listeners = new Set();
    const set = (partial) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      const prev = state;
      state = { ...state, ...next };
      for (const l of listeners) l(state, prev);
    };
    const get = () => state;
    state = initializer(set, get);
    const useStore = () => state;
    useStore.getState = get;
    useStore.setState = set;
    useStore.subscribe = (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    return useStore;
  }

  const dbCalls = [];
  const noopDb = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'applySyncedEntitiesDb') {
          return async (entities) => {
            dbCalls.push({ op: 'applySyncedEntitiesDb', entities });
          };
        }
        return async (...args) => {
          dbCalls.push({ op: String(prop), args });
          return undefined;
        };
      },
    },
  );

  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    localStorage: storage,
    window: { dispatchEvent: () => true },
    require(spec) {
      if (spec === 'zustand') return { create };
      if (spec.endsWith('musicOfflineDb')) return noopDb;
      if (spec.endsWith('musicLibrarySync')) return syncMod;
      if (spec.endsWith('musicApi')) return { getCoverUrl: (id) => `/api/music/covers/${id}`, deleteSharedAlbum: async () => {} };
      if (spec.endsWith('musicCoverArt')) return { findReleaseForRecording: () => null, pickArtworkFromCandidates: () => null, resolveRecordingCoverCandidates: () => [] };
      if (spec.endsWith('musicListeningEvents')) return { recordMusicListeningEvent: async () => {} };
      if (spec.endsWith('musicNotifications')) return { syncArtistNotificationWatch: async () => ({ ok: true }) };
      if (spec.endsWith('musicReleaseMerge')) return { mergeReleaseEdition: (_a, b) => b, recoverReleaseTracksFromOffline: () => [] };
      if (spec.endsWith('musicPlaybackIdentity')) return {
        hasMatchingOfflineCopy: () => false,
        normalizeMusicProvider: (p) => (p === 'youtube' ? 'youtube_music' : (p || null)),
        shouldUseDeviceRefForOfflineSong: () => false,
      };
      if (spec.endsWith('musicPersistentCoverCache')) {
        return {
          hydratePersistentCoverIndex: async () => {},
        };
      }
      if (spec.endsWith('musicQueueRecording')) {
        return {
          stripLocalOnlyCoverForSync: (r) => r,
        };
      }
      if (spec.endsWith('useContentSafetyStore')) {
        return {
          selectIsMusicLockedBySafeMode: () => false,
          useContentSafetyStore: {
            getState: () => ({ enabled: false, policies: { allowMusicHubInSafeMode: true } }),
            subscribe: () => () => {},
          },
        };
      }
      if (spec.endsWith('useMusicPreferencesStore')) {
        return {
          useMusicPreferencesStore: {
            getState: () => ({ preferredQuality: 'high', setPreferredQuality: () => {}, isPrivateSessionActive: () => false, clearPrivateSession: () => {} }),
            subscribe: () => () => {},
          },
        };
      }
      if (spec.endsWith('useMusicPlayerStore')) {
        return {
          useMusicPlayerStore: {
            getState: () => ({ playEntries: () => {}, setPlaybackMeta: () => {}, setPlaying: () => {}, nextTrack: () => {}, previousTrack: () => {} }),
            subscribe: () => () => {},
          },
          withFreshEntryId: (x) => x,
        };
      }
      throw new Error(`Unexpected require in useMusicStore: ${spec}`);
    },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(compiled, sandbox, { filename: storeModulePath });
  return { useMusicStore: sandbox.module.exports.useMusicStore, dbCalls };
}

function createMockStoreBridge(initial = {}) {
  const applied = [];
  const state = {
    hydrated: true,
    recordings: {},
    likedTracks: {},
    playlists: [],
    savedAlbums: {},
    savedArtists: {},
    playlistFolders: [],
    pinnedItems: [],
    ...initial,
    async applySyncedLibraryEntities(entities) {
      applied.push(entities);
      for (const ent of entities) {
        if (ent.entity_type === 'playlist') {
          if (ent.deleted) {
            state.playlists = state.playlists.filter((p) => p.playlist_id !== ent.entity_id);
          } else if (ent.payload) {
            const existing = state.playlists.find((p) => p.playlist_id === ent.entity_id);
            const merged = { ...ent.payload, playlist_id: ent.entity_id, cover_blob_key: existing?.cover_blob_key ?? null };
            state.playlists = [merged, ...state.playlists.filter((p) => p.playlist_id !== ent.entity_id)];
          }
        } else if (ent.entity_type === 'recording') {
          if (ent.deleted) delete state.recordings[ent.entity_id];
          else if (ent.payload) state.recordings[ent.entity_id] = { ...ent.payload, recording_id: ent.entity_id };
        } else if (ent.entity_type === 'liked_track') {
          if (ent.deleted) delete state.likedTracks[ent.entity_id];
          else if (ent.payload) state.likedTracks[ent.entity_id] = { ...ent.payload, recording_id: ent.entity_id };
        }
      }
    },
  };
  return { getState: () => state, applied };
}

async function runTests() {
  // ── Test 1: Strict payload sanitization ─────────────────────────────────────
  {
    const env = loadSyncModule();
    const { sanitizeSyncPayload } = env.mod;

    const dirtyPlaylist = {
      playlist_id: 'pl_1',
      name: 'Roadtrip',
      description: 'My mix',
      folder_id: 'fld_1',
      cover_blob_key: 'cover:local_secret_123',
      offline_blob_key: 'audio:local_456',
      offline_byte_size: 999999,
      offline_saved_at: 1700000000000,
      blob_key: 'raw_blob_789',
      cover_url: 'blob:https://192.168.1.5/uuid-123',
      entries: [{ entry_id: 'e1', recording_id: 'rec_1', release_id: null, playlist_position: 1, added_at: 1 }],
    };
    const cleanPl = sanitizeSyncPayload('playlist', dirtyPlaylist);
    assert.equal('cover_blob_key' in cleanPl, false, 'cover_blob_key must be stripped');
    assert.equal('offline_blob_key' in cleanPl, false, 'offline_blob_key must be stripped');
    assert.equal('offline_byte_size' in cleanPl, false, 'offline_byte_size must be stripped');
    assert.equal('offline_saved_at' in cleanPl, false, 'offline_saved_at must be stripped');
    assert.equal('blob_key' in cleanPl, false, 'blob_key must be stripped');
    assert.equal(cleanPl.cover_url, null, 'blob: cover_url must be discarded');
    assert.equal(cleanPl.folder_id, 'fld_1', 'folder_id must be preserved');

    const dirtyDataUrl = sanitizeSyncPayload('recording', {
      recording_id: 'rec_1',
      title: 'Song A',
      cover_url: 'data:image/png;base64,AAAA',
    });
    assert.equal(dirtyDataUrl.cover_url, null, 'data: cover_url must be discarded');

    const safeApiUrl = sanitizeSyncPayload('recording', {
      recording_id: 'rec_2',
      title: 'Song B',
      cover_url: '/api/music/covers/cov_123',
    });
    assert.equal(safeApiUrl.cover_url, '/api/music/covers/cov_123', '/api/music/ cover_url must be preserved');

    const safeHttpsUrl = sanitizeSyncPayload('recording', {
      recording_id: 'rec_3',
      title: 'Song C',
      cover_url: 'https://lh3.googleusercontent.com/cover.jpg',
    });
    assert.equal(safeHttpsUrl.cover_url, 'https://lh3.googleusercontent.com/cover.jpg', 'https:// cover_url must be preserved');

    const dirtyAlbum = sanitizeSyncPayload('saved_album', {
      album_key: 'yt:alb1',
      title: 'Album 1',
      cover_blob_key: 'cover:local_alb',
      art: { path: 'blob:http://localhost/abc', role: 'cover' },
    });
    assert.equal('cover_blob_key' in dirtyAlbum, false, 'saved_album cover_blob_key must be stripped');
    assert.equal(dirtyAlbum.art, null, 'saved_album art with blob: path must be cleared');

    console.log('PASS [1/6]: Strict payload sanitization verified');
  }

  // ── Test 2: Automatic recording bundling for playlists & liked_tracks ───────
  {
    const env = loadSyncModule({ online: false });
    const svc = new env.mod.MusicLibrarySyncService();
    const bridge = createMockStoreBridge({
      recordings: {
        'rec:youtube_music:vid1': {
          recording_id: 'rec:youtube_music:vid1',
          track_id: null,
          title: 'Starlight',
          version_tag: null,
          recording_type: 'studio',
          track_artists: ['Muse'],
          featuring_artists: [],
          duration_ms: 240000,
          recording_year: 2006,
          isrc: null,
          source_ref: { provider: 'youtube', external_id: 'vid1', source_url: null },
          cover_url: 'https://img.youtube.com/vi/vid1/hqdefault.jpg',
          manual_override_fields: [],
        },
        'rec:youtube_music:vid2': {
          recording_id: 'rec:youtube_music:vid2',
          track_id: 'trk_local_2',
          title: 'Time Is Running Out',
          version_tag: null,
          recording_type: 'studio',
          track_artists: ['Muse'],
          featuring_artists: [],
          duration_ms: 236000,
          recording_year: 2003,
          isrc: null,
          source_ref: { provider: 'youtube', external_id: 'vid2', source_url: null },
          cover_url: '/api/music/covers/cov_2',
          manual_override_fields: [],
        },
      },
    });
    svc.bindStore(bridge);

    // Enqueue a liked_track -> must bundle rec:youtube_music:vid1
    svc.enqueueUpsert('liked_track', 'rec:youtube_music:vid1', {
      recording_id: 'rec:youtube_music:vid1',
      release_id: null,
      liked_at: 1000,
      snapshot_title: 'Starlight',
      snapshot_artist: 'Muse',
    });

    // Enqueue a playlist containing vid2 -> must bundle rec:youtube_music:vid2
    svc.enqueueUpsert('playlist', 'pl_muse', {
      playlist_id: 'pl_muse',
      name: 'Muse Hits',
      description: '',
      folder_id: null,
      cover_blob_key: 'cover:local_pl',
      cover_url: '/api/music/covers/cov_2',
      created_at: 1000,
      updated_at: 2000,
      entries: [
        { entry_id: 'e1', recording_id: 'rec:youtube_music:vid2', release_id: null, playlist_position: 1, added_at: 1000 },
      ],
    });

    const outbox = svc.readOutbox();
    const keys = outbox.map((m) => `${m.entity_type}:${m.entity_id}`);
    assert.ok(keys.includes('recording:rec:youtube_music:vid1'), 'liked_track must auto-bundle its recording');
    assert.ok(keys.includes('liked_track:rec:youtube_music:vid1'), 'liked_track must be in outbox');
    assert.ok(keys.includes('recording:rec:youtube_music:vid2'), 'playlist must auto-bundle its entry recordings');
    assert.ok(keys.includes('playlist:pl_muse'), 'playlist must be in outbox');

    const bundledRec = outbox.find((m) => m.entity_type === 'recording' && m.entity_id === 'rec:youtube_music:vid1');
    assert.equal(bundledRec.payload.source_ref.external_id, 'vid1', 'bundled recording must preserve YouTube source_ref for remote playback');
    assert.equal(bundledRec.payload.title, 'Starlight');
    assert.equal(bundledRec.payload.duration_ms, 240000);

    console.log('PASS [2/6]: Automatic recording bundling for playlists & liked_tracks verified');
  }

  // ── Test 3: Offline outbox deduplication + flush on reconnect ───────────────
  {
    const requests = [];
    const env = loadSyncModule({
      online: false,
      fetchImpl: async (url, init) => {
        requests.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
        if (init?.method === 'POST') {
          return {
            ok: true,
            json: async () => ({ revision: 7, applied: 2, entities: [] }),
          };
        }
        return {
          ok: true,
          json: async () => ({ revision: 5, full: false, entities: [] }),
        };
      },
    });
    const svc = new env.mod.MusicLibrarySyncService();
    svc.setLastRevision(5);
    svc.bindStore(createMockStoreBridge());
    svc.start();

    // Mutate same playlist twice while offline -> deduplicated (last-write-wins)
    svc.enqueueUpsert('playlist', 'pl_1', { playlist_id: 'pl_1', name: 'Draft 1', description: '', entries: [] });
    svc.enqueueUpsert('playlist', 'pl_1', { playlist_id: 'pl_1', name: 'Final Name', description: 'Updated', entries: [] });
    svc.enqueueUpsert('playlist_folder', 'fld_1', { folder_id: 'fld_1', name: 'Work', position: 0, created_at: 1, updated_at: 1 });

    assert.equal(requests.length, 0, 'No network requests while offline');
    const persisted = svc.readOutbox();
    assert.equal(persisted.length, 2, 'Outbox must deduplicate by entity_type:entity_id');
    const plMut = persisted.find((m) => m.entity_id === 'pl_1');
    assert.equal(plMut.payload.name, 'Final Name', 'Last mutation must win');

    // Reconnect -> window online event triggers syncNow() -> pull + POST flush
    env.navigatorObj.onLine = true;
    env.windowObj.dispatchEvent({ type: 'online' });
    await new Promise((r) => setTimeout(r, 20));

    const postReq = requests.find((r) => r.method === 'POST' && r.url === '/api/music/library/sync');
    assert.ok(postReq, 'Reconnect must flush outbox via POST /api/music/library/sync');
    assert.equal(postReq.body.base_revision, 5);
    assert.equal(postReq.body.mutations.length, 2);
    assert.equal(svc.readOutbox().length, 0, 'Outbox must be cleared after successful flush');
    assert.equal(svc.getLastRevision(), 7, 'lastRevision must advance to server revision');
    svc.stop();

    console.log('PASS [3/6]: Offline outbox deduplication & reconnect flush verified');
  }

  // ── Test 4: Safe initial bootstrap (lastRevision === 0) ─────────────────────
  {
    // 4a. Empty device pulls server state and NEVER sends POST
    const emptyReqs = [];
    const envEmpty = loadSyncModule({
      fetchImpl: async (url, init) => {
        emptyReqs.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
        return {
          ok: true,
          json: async () => ({
            revision: 12,
            full: true,
            entities: [
              {
                entity_type: 'playlist',
                entity_id: 'pl_server',
                payload: { playlist_id: 'pl_server', name: 'From PC', description: '', entries: [], updated_at: 100 },
                deleted: false,
                revision: 12,
              },
            ],
          }),
        };
      },
    });
    const svcEmpty = new envEmpty.mod.MusicLibrarySyncService();
    const emptyBridge = createMockStoreBridge();
    svcEmpty.bindStore(emptyBridge);
    await svcEmpty.syncNow();

    assert.equal(emptyReqs.length, 1, 'Empty device must ONLY GET /api/music/library/sync?since=0 and never POST');
    assert.equal(emptyReqs[0].method, 'GET');
    assert.equal(emptyReqs[0].url, '/api/music/library/sync?since=0');
    assert.equal(emptyBridge.getState().playlists.length, 1, 'Server playlist must be applied locally');
    assert.equal(svcEmpty.getLastRevision(), 12);

    // 4b. Populated PC uploads ONLY local entities missing on server & respects tombstones
    const pcReqs = [];
    const envPc = loadSyncModule({
      fetchImpl: async (url, init) => {
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(init.body) : null;
        pcReqs.push({ url, method, body });
        if (method === 'GET') {
          return {
            ok: true,
            json: async () => ({
              revision: 4,
              full: true,
              entities: [
                {
                  entity_type: 'playlist',
                  entity_id: 'pl_already_on_server',
                  payload: { playlist_id: 'pl_already_on_server', name: 'Server Ver', description: '', entries: [], updated_at: 200 },
                  deleted: false,
                  revision: 3,
                },
                {
                  entity_type: 'playlist',
                  entity_id: 'pl_deleted_on_phone',
                  payload: null,
                  deleted: true,
                  revision: 4,
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({ revision: 5, applied: body.mutations.length, entities: [] }),
        };
      },
    });
    const svcPc = new envPc.mod.MusicLibrarySyncService();
    const pcBridge = createMockStoreBridge({
      playlists: [
        { playlist_id: 'pl_already_on_server', name: 'Old Local', description: '', cover_blob_key: 'cover:keep_me', entries: [], created_at: 1, updated_at: 1 },
        { playlist_id: 'pl_deleted_on_phone', name: 'Should Stay Deleted', description: '', cover_blob_key: null, entries: [], created_at: 1, updated_at: 1 },
        { playlist_id: 'pl_local_only', name: 'Only On PC', description: '', cover_blob_key: 'cover:local_only', entries: [], created_at: 1, updated_at: 2 },
      ],
    });
    svcPc.bindStore(pcBridge);
    await svcPc.syncNow();

    assert.equal(pcReqs.length, 2, 'Populated PC must GET then POST missing entities');
    assert.equal(pcReqs[1].method, 'POST');
    const pushedIds = pcReqs[1].body.mutations.map((m) => `${m.entity_type}:${m.entity_id}`);
    assert.deepEqual(pushedIds, ['playlist:pl_local_only'], 'Must upload ONLY missing local entity, never resurrect tombstones or overwrite existing server items');
    assert.equal('cover_blob_key' in pcReqs[1].body.mutations[0].payload, false, 'Bootstrap push must sanitize cover_blob_key');
    const syncedPl = pcBridge.getState().playlists.find((p) => p.playlist_id === 'pl_already_on_server');
    assert.equal(syncedPl.cover_blob_key, 'cover:keep_me', 'Bootstrap pull must preserve local cover_blob_key');
    assert.equal(
      pcBridge.getState().playlists.some((p) => p.playlist_id === 'pl_deleted_on_phone'),
      false,
      'Server tombstone must delete local copy',
    );
    assert.equal(svcPc.getLastRevision(), 5);

    console.log('PASS [4/6]: Safe initial bootstrap (empty device & tombstone respect) verified');
  }

  // ── Test 5: Offline isolation in REAL useMusicStore.applySyncedLibraryEntities ─
  {
    const env = loadSyncModule({ online: false });
    const { useMusicStore } = loadStoreWithSync({ syncMod: env.mod, storage: env.storage });

    const initialOfflineIndex = {
      rec_off_1: {
        recording_id: 'rec_off_1',
        release_id: null,
        quality_profile: 'high',
        blob_key: 'audio:rec_off_1',
        cover_blob_key: 'cover:rec_off_1',
        telemetry: {},
        saved_at: 12345,
        byte_size: 4096000,
        integrity_sha256: 'abc',
      },
    };
    const initialOfflineJobs = {
      rec_off_1: { recording_id: 'rec_off_1', state: 'available_offline', progress: 100 },
    };

    useMusicStore.setState({
      playlists: [
        {
          playlist_id: 'pl_1',
          name: 'Old Name',
          description: '',
          folder_id: null,
          cover_blob_key: 'cover:local_pl_blob',
          cover_url: null,
          created_at: 100,
          updated_at: 100,
          entries: [],
        },
      ],
      savedAlbums: {
        'yt:alb1': {
          album_key: 'yt:alb1',
          ref: { provider: 'youtube_music', kind: 'album', id: 'alb1' },
          release_id: null,
          title: 'Old Album',
          artist_display: 'Artist',
          year: 2024,
          art: null,
          cover_blob_key: 'cover:local_alb_blob',
          saved_at: 100,
        },
      },
      pinnedItems: [
        {
          pin_key: 'playlist:pl_1',
          kind: 'playlist',
          entity_id: 'pl_1',
          title: 'Old Pin',
          subtitle: null,
          art: null,
          cover_blob_key: 'cover:local_pin_blob',
          position: 0,
          pinned_at: 100,
        },
      ],
      offlineIndex: initialOfflineIndex,
      offlineJobs: initialOfflineJobs,
    });

    await useMusicStore.getState().applySyncedLibraryEntities([
      {
        entity_type: 'playlist',
        entity_id: 'pl_1',
        payload: { playlist_id: 'pl_1', name: 'Renamed On Phone', description: 'Synced', folder_id: 'fld_2', cover_url: '/api/music/covers/c1', created_at: 100, updated_at: 500, entries: [] },
        deleted: false,
        revision: 10,
      },
      {
        entity_type: 'saved_album',
        entity_id: 'yt:alb1',
        payload: { album_key: 'yt:alb1', ref: { provider: 'youtube_music', kind: 'album', id: 'alb1' }, release_id: null, title: 'Updated Album', artist_display: 'Artist', year: 2024, art: null, saved_at: 200 },
        deleted: false,
        revision: 10,
      },
      {
        entity_type: 'pinned_item',
        entity_id: 'playlist:pl_1',
        payload: { pin_key: 'playlist:pl_1', kind: 'playlist', entity_id: 'pl_1', title: 'Renamed On Phone', subtitle: '0 tracks', art: null, position: 0, pinned_at: 100 },
        deleted: false,
        revision: 10,
      },
    ]);

    const st = useMusicStore.getState();
    assert.equal(st.playlists[0].name, 'Renamed On Phone');
    assert.equal(st.playlists[0].folder_id, 'fld_2');
    assert.equal(st.playlists[0].cover_blob_key, 'cover:local_pl_blob', 'Local playlist cover_blob_key must be preserved');
    assert.equal(st.savedAlbums['yt:alb1'].cover_blob_key, 'cover:local_alb_blob', 'Local saved_album cover_blob_key must be preserved');
    assert.equal(st.pinnedItems[0].cover_blob_key, 'cover:local_pin_blob', 'Local pinned_item cover_blob_key must be preserved');
    assert.deepEqual(st.offlineIndex, initialOfflineIndex, 'offlineIndex must NEVER be modified by sync');
    assert.deepEqual(st.offlineJobs, initialOfflineJobs, 'offlineJobs must NEVER be modified by sync');
    assert.equal(env.mod.musicLibrarySync.readOutbox().length, 0, 'applySyncedLibraryEntities must NEVER re-enqueue to outbox (no loop)');

    console.log('PASS [5/6]: Offline isolation & zero-loop applySyncedLibraryEntities verified');
  }

  // ── Test 6: SSE library_changed dispatch + Safe Mode teardown + TypeScript check ─
  {
    // 6a. Verify musicDeviceHandoff dispatches imagex:music-library-changed
    const srcHandoff = fs.readFileSync(handoffModulePath, 'utf8');
    const compiledHandoff = compile(srcHandoff, handoffModulePath);
    const dispatched = [];
    const hSandbox = {
      module: { exports: {} },
      exports: {},
      console, Date, Math, JSON, Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error,
      encodeURIComponent, AbortController, TextDecoder,
      CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
      window: {
        setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        dispatchEvent: (e) => { dispatched.push(e); return true; },
      },
      localStorage: createFakeStorage(),
      navigator: { userAgent: 'Mozilla/5.0' },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      require(spec) {
        if (spec.endsWith('useMusicPlayerStore')) return { useMusicPlayerStore: { getState: () => ({}), subscribe: () => () => {} } };
        if (spec.endsWith('useMusicPreferencesStore')) return { useMusicPreferencesStore: { getState: () => ({ deviceLabel: 'PC' }) } };
        if (spec.endsWith('musicSafetySession')) return { registerMusicSafetyCleanup: () => () => {} };
        if (spec.endsWith('MusicAudioEngine')) return { getPlaybackTimeSec: () => 0 };
        throw new Error(`Unexpected require: ${spec}`);
      },
    };
    hSandbox.exports = hSandbox.module.exports;
    vm.runInNewContext(compiledHandoff, hSandbox, { filename: handoffModulePath });
    const client = new hSandbox.module.exports.MusicConnectClient();
    client.handleSseEvent('library_changed', { revision: 13, source_device_id: 'dev_phone', entity_types: ['playlist'] });
    assert.equal(dispatched.length, 1, 'SSE library_changed must dispatch window event');
    assert.equal(dispatched[0].type, 'imagex:music-library-changed');
    assert.equal(dispatched[0].detail.revision, 13);

    // 6b. Safe Mode teardown aborts in-flight & clears timers
    let aborted = false;
    const envSafe = loadSyncModule({
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('Aborted'));
        });
      }),
    });
    const svcSafe = new envSafe.mod.MusicLibrarySyncService();
    svcSafe.setLastRevision(2);
    svcSafe.start();
    assert.equal(envSafe.safetyCleanups.length, 1, 'Must register stopForSafeMode in registerMusicSafetyCleanup');
    envSafe.safetyCleanups[0]();
    assert.equal(aborted, true, 'stopForSafeMode must abort in-flight sync fetch');
    assert.equal(envSafe.windowObj.listenerCount('imagex:music-library-changed'), 0, 'stopForSafeMode must unbind SSE listener');
    assert.equal(envSafe.windowObj.listenerCount('online'), 0, 'stopForSafeMode must unbind online listener');

    // 6c. Clean TypeScript transpilation of ALL modified/created .ts/.tsx files
    const filesToTranspile = [
      'frontend-mobile-preview/src/types/musicLab.ts',
      'frontend-mobile-preview/src/services/musicDeviceHandoff.ts',
      'frontend-mobile-preview/src/services/musicLibrarySync.ts',
      'frontend-mobile-preview/src/services/musicOfflineDb.ts',
      'frontend-mobile-preview/src/store/useMusicStore.ts',
      'frontend-mobile-preview/src/components/music/player/MusicConnectHost.tsx',
      'frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx',
      'frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx',
    ];
    for (const rel of filesToTranspile) {
      const full = path.join(repoRoot, rel);
      const code = fs.readFileSync(full, 'utf8');
      const out = compile(code, full);
      assert.ok(out.length > 0, `TypeScript transpilation failed for ${rel}`);
    }

    console.log('PASS [6/6]: SSE library_changed dispatch, Safe Mode teardown & TypeScript transpilation of all 8 TS/TSX files verified');
  }


  // Test 7 (Audit B-01, B-02, I-02, I-04): Chunking <= 250, bootstrap failure preserves rev=0, auto-heal & entity_id <= 240
  {
    const postBatchSizes = [];
    let failFirstBootstrapPost = true;
    const mod = loadSyncModule({
      fetchImpl: async (url, init) => {
        if (url.includes('?since=0')) {
          return { ok: true, status: 200, json: async () => ({ revision: 3, full: true, entities: [] }) };
        }
        if (url.includes('?since=50')) {
          // Server reset to rev 2
          return { ok: true, status: 200, json: async () => ({ revision: 2, full: true, entities: [] }) };
        }
        if (init && init.method === 'POST') {
          const body = JSON.parse(init.body);
          postBatchSizes.push(body.mutations.length);
          if (failFirstBootstrapPost) {
            failFirstBootstrapPost = false;
            return { ok: false, status: 503, json: async () => ({}) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ revision: (body.base_revision || 0) + body.mutations.length, applied: body.mutations.length, entities: [] }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ revision: 3, full: false, entities: [] }) };
      },
    });
    const svc = new mod.mod.MusicLibrarySyncService();
    const bigRecordings = {};
    for (let i = 0; i < 310; i++) {
      bigRecordings[`rec_${i}`] = { recording_id: `rec_${i}`, title: `Track ${i}` };
    }
    svc.bindStore({
      getState: () => ({
        hydrated: true,
        recordings: bigRecordings,
        playlists: [],
        likedTracks: {},
        savedAlbums: {},
        savedArtists: {},
        playlistFolders: [],
        pinnedItems: [],
        hydrateOfflineLibrary: async () => {},
        applySyncedLibraryEntities: async () => {},
      }),
    });

    // B-02: First bootstrap POST fails with 503 -> lastRevision MUST stay 0!
    await svc.syncNow();
    assert.equal(svc.getLastRevision(), 0, 'B-02: Failed bootstrap must NOT advance lastRevision');

    // B-01: Retry bootstrap succeeds in 2 chunks (250 + 60)
    postBatchSizes.length = 0;
    await svc.syncNow();
    assert.deepEqual(postBatchSizes, [250, 60], 'B-01: Must chunk pushes into <= 250 mutations');
    assert.equal(svc.getLastRevision(), 313);

    // I-02: Auto-heal when local cursor (50) > server revision (2)
    svc.setLastRevision(50);
    await svc.syncNow();
    assert.equal(svc.getLastRevision(), 2, 'I-02: Auto-heal must reset cursor to server revision 2');

    // I-04: Reject entity_id > 240
    svc.enqueueUpsert('saved_album', 'a'.repeat(241), { album_key: 'a'.repeat(241) });
    assert.equal(svc.readOutbox().length, 0, 'I-04: entity_id > 240 must be ignored');
    console.log('PASS [7/7]: Audit fixes (B-01 chunking, B-02 atomic bootstrap, I-02 auto-heal, I-04 id cap) verified');
  }

  // Test 8 (V2 Conflict-Safe): Offline edit preserves base_revision across runPull, applies merged playlist & stores conflicts
  {
    const postPayloads = [];
    const conflictEvents = [];
    const env = loadSyncModule({
      online: false,
      deviceId: 'dev_iphone_1',
      fetchImpl: async (url, init) => {
        const method = init?.method || 'GET';
        if (method === 'GET' && url.includes('?since=1')) {
          // PC edited pl_shared online at rev 2 while iPhone was offline
          return {
            ok: true,
            status: 200,
            json: async () => ({
              revision: 2,
              full: false,
              entities: [
                {
                  entity_type: 'playlist',
                  entity_id: 'pl_shared',
                  payload: {
                    playlist_id: 'pl_shared',
                    name: 'Roadtrip',
                    entries: [
                      { entry_id: 'e_a', recording_id: 'rec_a', playlist_position: 1, added_at: 1000 },
                      { entry_id: 'e_b', recording_id: 'rec_b', playlist_position: 2, added_at: 2000 },
                    ],
                  },
                  deleted: false,
                  revision: 2,
                  updated_by: 'dev_pc_0001',
                },
              ],
            }),
          };
        }
        if (method === 'POST') {
          const body = JSON.parse(init.body);
          postPayloads.push(body);
          // Server merges playlist entries (A + B + C) and reports a non-mergeable folder conflict
          return {
            ok: true,
            status: 200,
            json: async () => ({
              revision: 3,
              applied: 1,
              merged_keys: ['playlist:pl_shared'],
              conflict_keys: ['playlist_folder:fld_1'],
              conflicts: [
                {
                  conflict_id: 'conf_1',
                  entity_type: 'playlist_folder',
                  entity_id: 'fld_1',
                  reason: 'delete_vs_edit',
                  server_revision: 2,
                  client_base_revision: 1,
                  server_updated_by: 'dev_pc_0001',
                  client_device_id: 'dev_iphone_1',
                  server_deleted: true,
                  client_deleted: false,
                  server_payload: null,
                  client_payload: { folder_id: 'fld_1', name: 'iPhone Folder' },
                  status: 'open',
                  created_at: 3000,
                },
              ],
              entities: [
                {
                  entity_type: 'playlist',
                  entity_id: 'pl_shared',
                  payload: {
                    playlist_id: 'pl_shared',
                    name: 'Roadtrip',
                    entries: [
                      { entry_id: 'e_a', recording_id: 'rec_a', playlist_position: 1, added_at: 1000 },
                      { entry_id: 'e_b', recording_id: 'rec_b', playlist_position: 2, added_at: 2000 },
                      { entry_id: 'e_c', recording_id: 'rec_c', playlist_position: 3, added_at: 2500 },
                    ],
                  },
                  deleted: false,
                  revision: 3,
                  updated_by: 'dev_iphone_1',
                },
              ],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ revision: 3, full: false, entities: [] }) };
      },
    });
    env.windowObj.addEventListener('imagex:music-library-conflicts', (ev) => {
      conflictEvents.push(ev.detail);
    });
    const svc = new env.mod.MusicLibrarySyncService();
    svc.setLastRevision(1);
    const bridge = createMockStoreBridge({
      playlists: [
        {
          playlist_id: 'pl_shared',
          name: 'Roadtrip',
          cover_blob_key: 'cover:local_keep',
          entries: [
            { entry_id: 'e_a', recording_id: 'rec_a', playlist_position: 1, added_at: 1000 },
          ],
        },
      ],
    });
    svc.bindStore(bridge);

    // Offline on iPhone at rev 1: add Track C + edit fld_1
    svc.enqueueUpsert('playlist', 'pl_shared', {
      playlist_id: 'pl_shared',
      name: 'Roadtrip',
      entries: [
        { entry_id: 'e_a', recording_id: 'rec_a', playlist_position: 1, added_at: 1000 },
        { entry_id: 'e_c', recording_id: 'rec_c', playlist_position: 2, added_at: 2500 },
      ],
    });
    svc.enqueueUpsert('playlist_folder', 'fld_1', {
      folder_id: 'fld_1',
      name: 'iPhone Folder',
      position: 0,
    });

    // Outbox mutations MUST capture base_revision = 1
    const outboxBefore = svc.readOutbox();
    assert.equal(outboxBefore.find((m) => m.entity_id === 'pl_shared').base_revision, 1);

    // Reconnect and syncNow() -> runPull advances cursor to 2, then flushOutbox MUST still send mut.base_revision = 1
    env.navigatorObj.onLine = true;
    await svc.syncNow();

    assert.equal(postPayloads.length, 1);
    const plSent = postPayloads[0].mutations.find((m) => m.entity_id === 'pl_shared');
    assert.equal(plSent.base_revision, 1, 'Offline mutation must preserve original base_revision=1 even after runPull advances cursor');

    // Merged playlist (A + B + C) MUST be applied locally even though updated_by === dev_iphone_1!
    const finalPl = bridge.getState().playlists.find((p) => p.playlist_id === 'pl_shared');
    assert.deepEqual(
      finalPl.entries.map((e) => e.recording_id),
      ['rec_a', 'rec_b', 'rec_c'],
      'Reconnecting iPhone must apply server-merged playlist with both PC and iPhone tracks',
    );
    assert.equal(finalPl.cover_blob_key, 'cover:local_keep', 'Local cover_blob_key must survive merge');

    // Non-mergeable conflict MUST be persisted in getConflicts() and dispatched
    assert.equal(svc.getConflicts().length, 1);
    assert.equal(svc.getConflicts()[0].conflict_id, 'conf_1');
    assert.equal(conflictEvents.length, 1);

    console.log('PASS [8/8]: Conflict-safe offline base_revision, playlist merge application & conflict persistence verified');
  }
  console.log('ALL 8 MUSIC LIBRARY SYNC UNIT TESTS PASSED');
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
