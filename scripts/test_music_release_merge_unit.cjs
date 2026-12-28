/**
 * Real-module behavioral tests for Stage S6:
 * Compiles and executes the ACTUAL TypeScript modules (`musicReleaseMerge.ts` and
 * `musicOfflineDb.ts`) against an in-memory IndexedDB harness — ZERO copied logic.
 *
 * Verifies:
 *  1. Race condition: calling putRelease() with incoming `tracks: []` BEFORE any
 *     in-memory hydration NEVER overwrites persisted 17 tracks in IndexedDB.
 *  2. Pre-existing wiped release: calling putRelease() with `tracks: []` when
 *     IndexedDB starts with `tracks: []` + 17 recordings + 17 offline_index entries
 *     recovers all 17 tracks in exact order directly into IndexedDB.
 *  3. MusicLabView awaits hydrateOfflineLibrary() before listReleasesApi().
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '..');

function loadTypeScript() {
  const candidates = [
    path.join(rootDir, 'frontend-mobile-preview', 'node_modules', 'typescript'),
    'typescript',
  ];
  for (const modPath of candidates) {
    try {
      return require(modPath);
    } catch {
      // try next
    }
  }
  throw new Error('typescript package not found; run npm install in frontend-mobile-preview');
}

function createFakeIndexedDB() {
  const storesData = new Map();
  const storeNames = new Set();

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') req.onerror({ target: req });
      }
    });
    return req;
  }

  function ensureStore(name, keyPath) {
    if (!storesData.has(name)) {
      storesData.set(name, { keyPath, rows: new Map() });
      storeNames.add(name);
    }
  }

  const dbObj = {
    objectStoreNames: {
      contains: (name) => storeNames.has(name),
    },
    createObjectStore: (name, opts = {}) => {
      ensureStore(name, opts.keyPath);
      return { createIndex: () => {} };
    },
    transaction: (_names, _mode) => {
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name) => {
          const entry = storesData.get(name);
          assert(entry, `Unknown object store: ${name}`);
          return {
            get: (key) => makeReq(() => {
              const val = entry.rows.get(key);
              return val === undefined ? undefined : structuredClone(val);
            }),
            getAll: () => makeReq(() => Array.from(entry.rows.values()).map((v) => structuredClone(v))),
            put: (value) => makeReq(() => {
              const key = value[entry.keyPath];
              entry.rows.set(key, structuredClone(value));
              return key;
            }),
            delete: (key) => makeReq(() => {
              entry.rows.delete(key);
              return undefined;
            }),
          };
        },
      };
      // Complete transaction after microtasks settle
      setTimeout(() => {
        if (typeof tx.oncomplete === 'function') tx.oncomplete();
      }, 0);
      return tx;
    },
  };

  return {
    storesData,
    indexedDB: {
      open: (_name, _version) => {
        const req = { result: dbObj, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          if (typeof req.onupgradeneeded === 'function') req.onupgradeneeded({ target: req });
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        });
        return req;
      },
    },
  };
}

function loadTsModule(ts, absFilePath, customRequire, extraGlobals = {}) {
  const source = fs.readFileSync(absFilePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absFilePath,
  });
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: customRequire,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    Array,
    Object,
    Date,
    Math,
    URL,
    Blob: typeof Blob !== 'undefined' ? Blob : class FakeBlob {},
    ...extraGlobals,
  };
  vm.runInNewContext(compiled.outputText, sandbox, { filename: absFilePath });
  return mod.exports;
}

async function runTests() {
  const ts = loadTypeScript();
  const mergePath = path.join(rootDir, 'frontend-mobile-preview/src/services/musicReleaseMerge.ts');
  const dbPath = path.join(rootDir, 'frontend-mobile-preview/src/services/musicOfflineDb.ts');
  const viewPath = path.join(rootDir, 'frontend-mobile-preview/src/components/music/MusicLabView.tsx');

  // Verify MusicLabView awaits hydrateOfflineLibrary() before calling listReleasesApi()
  const viewSrc = fs.readFileSync(viewPath, 'utf8');
  assert(
    /await\s+hydrateOfflineLibrary\(\);[\s\S]{0,160}await\s+listReleasesApi\(\)/.test(viewSrc),
    'MusicLabView must await hydrateOfflineLibrary() before listReleasesApi()',
  );

  const releaseId = 'local-release:OLAK5uy_TESTQA_123456789012345';
  const names = Array.from({ length: 17 }, (_, idx) => {
    const i = idx + 1;
    return i === 2 ? 'Chicago' : i === 10 ? 'Chicago (Original Version)' : `QA Track ${String(i).padStart(2, '0')}`;
  });
  const recs = names.map((title, idx) => ({
    recording_id: `qa-${idx + 1}`,
    title,
    version_tag: null,
    recording_type: 'studio',
    track_artists: ['Michael Jackson'],
    featuring_artists: idx === 16 ? ['Justin Timberlake'] : [],
    duration_ms: 2000,
    recording_year: 2014,
    isrc: null,
    source_ref: null,
    manual_override_fields: [],
  }));
  const fullTracks = recs.map((r, idx) => ({
    release_id: releaseId,
    recording_id: r.recording_id,
    disc_number: 1,
    track_number: idx + 1,
    recording: r,
  }));
  const coverArt = {
    cover_id: 'qa.png',
    source: 'cover_art_archive',
    mime_type: 'image/png',
    width: 500,
    height: 500,
    byte_size: 1234,
    sha256: 'a'.repeat(64),
    source_url: null,
    approved_manual_crop: false,
  };
  const incomingEmptyTracksFromBackend = {
    release_id: releaseId,
    album_title: 'XSCAPE',
    edition_label: 'Deluxe',
    album_artist: 'Michael Jackson',
    release_year: 2014,
    release_date: '2014-05-13',
    total_tracks: 17,
    total_discs: 1,
    cover_art: coverArt,
    match_confidence: 0.95,
    verification_status: 'verified',
    manual_override_fields: [],
    tracks: [],
  };

  // Run BOTH scenarios from verify-reconnect.py:
  //   startWiped = false (IndexedDB already has 17 tracks; backend races with tracks: [])
  //   startWiped = true  (IndexedDB already wiped to tracks: []; backend returns tracks: [])
  for (const startWiped of [false, true]) {
    const fake = createFakeIndexedDB();
    const mergeMod = loadTsModule(ts, mergePath, (id) => {
      throw new Error(`Unexpected import in musicReleaseMerge: ${id}`);
    });
    const dbMod = loadTsModule(
      ts,
      dbPath,
      (id) => {
        if (id === './musicReleaseMerge') return mergeMod;
        if (id === './musicSha256') return loadTsModule(ts,
          path.join(path.dirname(dbPath), 'musicSha256.ts'),
          name => { throw new Error('Unexpected digest dependency ' + name); }, {});
        if (id === './musicPlaylistCompletion') return loadTsModule(ts,
          path.join(path.dirname(dbPath), 'musicPlaylistCompletion.ts'),
          name => { throw new Error('Unexpected completion dependency ' + name); }, {});
        if (id === './musicPlayerSessionSegments') return loadTsModule(ts,
          path.join(path.dirname(dbPath), 'musicPlayerSessionSegments.ts'),
          name => { throw new Error('Unexpected segment dependency ' + name); }, {});
        if (id === './musicCoverArt') return loadTsModule(ts,
          path.join(path.dirname(dbPath), 'musicCoverArt.ts'),
          name => {
            if (name === './musicApi') return { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` };
            throw new Error('Unexpected coverArt dependency ' + name);
          }, {});
        if (id === './musicQueueRecording') return loadTsModule(ts,
          path.join(path.dirname(dbPath), 'musicQueueRecording.ts'),
          name => { throw new Error('Unexpected musicQueueRecording dependency ' + name); }, {});
        throw new Error(`Unexpected import in musicOfflineDb: ${id}`);
      },
      { indexedDB: fake.indexedDB },
    );

    // Seed IndexedDB directly (simulating reopening the PWA before hydrateOfflineLibrary runs!)
    await dbMod.openMusicOfflineDb();
    const recRows = fake.storesData.get('recordings').rows;
    const offRows = fake.storesData.get('offline_index').rows;
    const relRows = fake.storesData.get('releases').rows;

    recs.forEach((r, idx) => {
      recRows.set(r.recording_id, structuredClone(r));
      offRows.set(r.recording_id, {
        recording_id: r.recording_id,
        release_id: releaseId,
        quality_profile: 'source_original',
        blob_key: `audio:${r.recording_id}`,
        cover_blob_key: 'cover:qa.png',
        telemetry: null,
        saved_at: 1000 + idx,
        byte_size: 100,
        integrity_sha256: 'b'.repeat(64),
      });
    });
    relRows.set(releaseId, {
      ...incomingEmptyTracksFromBackend,
      cover_art: null,
      tracks: startWiped ? [] : fullTracks,
    });

    // Simulate network responding with tracks: [] BEFORE in-memory store hydration!
    const persisted = await dbMod.putRelease(incomingEmptyTracksFromBackend);
    assert.strictEqual(persisted.tracks.length, 17, `startWiped=${startWiped}: putRelease must return 17 tracks`);
    assert.deepStrictEqual(
      Array.from(persisted.tracks, (t) => t.recording.title),
      names,
      `startWiped=${startWiped}: track order must match exactly`,
    );
    assert.strictEqual(persisted.cover_art.cover_id, 'qa.png', 'Cover art must be preserved/applied');

    // Read directly back from IndexedDB to confirm persistence
    const storedInIdb = (await dbMod.listReleases())[0];
    assert.strictEqual(storedInIdb.tracks.length, 17, `startWiped=${startWiped}: IndexedDB must persist 17 tracks`);
    assert.deepStrictEqual(
      Array.from(storedInIdb.tracks, (t) => t.recording.title),
      names,
    );
  }

  console.log('PASS: test_music_release_merge_unit.cjs (REAL musicReleaseMerge.ts + musicOfflineDb.ts race & recovery verified)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
