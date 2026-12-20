const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');
function load(file, deps) {
  const source = fs.readFileSync(path.join(__dirname, '../frontend-mobile-preview/src/services', file + '.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => {
    if (!deps[name]) throw new Error(name);
    return deps[name];
  });
  return exports;
}
const { startProgressivePlaylistPlayback } = load('musicProgressivePlaylistPlayback', {
  '../components/music/hub/screens/remotePlaylistState': { hasIncompleteOrigin: () => false },
});
const tick = () => new Promise(resolve => setImmediate(resolve));

test('renewal is shared by warmup and playback, and revoked after the last consumer leaves', async () => {
  const original = global.fetch;
  const calls = [];
  global.fetch = (_url, options) => new Promise(resolve => calls.push({ resolve, signal: options.signal }));
  try {
    const api = load('musicCatalogApi', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': { rememberMusicAccess() {} },
      './musicCatalogCache': { isMusicCatalogCacheSafeModeLocked: () => false },
    });
    const audio = { id: 'atv', provider: 'provider', version: null, edition_id: 'edition' };
    const item = { audio, entry_id: 'slot', collection_id: 'id', source_id: 'clip', position: 1, kind: 'playlist' };
    const response = () => Response.json({ schema_version: 1, freshness: 'fresh', data: {
      playlist: { ref: { kind: 'playlist', id: 'id', provider: audio.provider } },
      manifest: { session_id: 'session', revision: 'revision', origin_exhausted: true,
        filtered_positions: [], first_position: 1, through_position: 1, total_exact: 1 },
      entries: { next_cursor: null, items: [{
        entry_id: 'slot', position: 1, catalog_source_id: 'clip',
        song: { available: true, title: 'Track', ref: { kind: 'song', provider: audio.provider, id: audio.id } },
        resolution: { status: 'verified', seq: 1, audio: { ...audio, binding_id: 'lease' } },
      }] },
    } });
    const warm = new AbortController();
    const first = api.verifiedStreamUrl(item, false, warm.signal);
    const playing = api.verifiedStreamUrl(item);
    assert.equal(calls.length, 1);
    warm.abort();
    await assert.rejects(first, { name: 'AbortError' });
    assert.equal(calls[0].signal.aborted, false);
    calls[0].resolve(response());
    const url = await playing;
    assert.equal(api.readyStreamUrl(item), url);
    assert.equal(api.readyStreamUrl({ ...item, source_id: 'other' }), null);
    const ctrl = new AbortController();
    const refresh = api.verifiedStreamUrl(item, true, ctrl.signal);
    ctrl.abort();
    await assert.rejects(refresh, { name: 'AbortError' });
    assert.equal(calls[1].signal.aborted, true);
    calls[1].resolve(response());
    await tick();
    assert.equal(api.readyStreamUrl(item), null);
  } finally { global.fetch = original; }
});
const row = (id, position, status) => ({
  entry_id: id, position, song: { title: id, available: status === 'verified' },
  resolution: { status, seq: status === 'pending' ? 0 : 1 },
});

test('a selected row bypasses a blocked batch without duplicate verification', async () => {
  let finish;
  const calls = [];
  const ids = ['A', 'B', 'C', 'D'];
  const api = {
    MAX_VERIFICATION_BATCH: 8, MusicCatalogApiError: class extends Error {},
    getCollectionManifest: async () => ({ data: {
      manifest: { first_position: 1, through_position: 4, filtered_positions: [], origin_exhausted: true },
      entries: { items: ids.map((id, i) => row(id, i + 1, 'pending')), next_cursor: null },
    }, issues: [] }),
    verifyCollection: async (_kind, _provider, _id, _manifest, batch) => {
      calls.push(batch);
      if (batch.includes('A')) await new Promise(resolve => { finish = resolve; });
      return batch.map(id => row(id, ids.indexOf(id) + 1, 'verified'));
    },
  };
  const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
  const reader = await MusicCollectionReader.open('playlist', {}, new AbortController().signal);
  reader.prepare('D');
  reader.prepare('C');
  reader.prioritize('D');
  await tick();
  assert.deepEqual(calls, [['A'], ['D']]);
  assert.equal(reader.current().detail.entries.items[3].song.available, true);
  finish();
  const result = await reader.awaitSettled();
  assert.deepEqual(result.detail.entries.items.map(item => item.entry_id), ids);
  assert.deepEqual(calls.flat().sort(), ids);
  reader.close();
});

test('visible tracks get the next batch without starving earlier positions', async () => {
  const ids = Array.from('ABCDEFGHI');
  const calls = [];
  const api = {
    MAX_VERIFICATION_BATCH: 8,
    getCollectionManifest: async () => ({ data: {
      manifest: { first_position: 1, through_position: ids.length, filtered_positions: [], origin_exhausted: true },
      entries: { items: ids.map((id, i) => row(id, i + 1, 'pending')), next_cursor: null },
    }, issues: [] }),
    verifyCollection: async (_kind, _provider, _id, _manifest, batch) => {
      calls.push(batch);
      await tick();
      return batch.map(id => row(id, ids.indexOf(id) + 1, 'verified'));
    },
  };
  const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
  const reader = await MusicCollectionReader.open('playlist', {}, new AbortController().signal);
  reader.setVisible(['missing', 'I', 'I', 'H', 'G', 'F']);
  const result = await reader.awaitSettled();
  assert.deepEqual(calls, [['A'], ['I', 'H'], ['B', 'C'], ['G', 'F'], ['D', 'E']]);
  assert.deepEqual(result.detail.entries.items.map(item => item.entry_id), ids);
  reader.close();
});

test('display reopens a complete collection without I/O, and respects refresh, market and session', async () => {
  const before = global.window;
  global.window = {};
  try {
    const api = load('musicCatalogApi', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': {},
      './musicCatalogCache': { isMusicCatalogCacheSafeModeLocked: () => false, setMusicCatalogCacheSafeModeLocked() {} },
    });
    let opens = 0;
    api.getCollectionManifest = async () => ({ data: {
      manifest: { revision: ++opens, first_position: 1, through_position: 1,
        filtered_positions: [], origin_exhausted: true },
      tracks: { items: [row('A', 1, 'verified')], next_cursor: null },
    }, issues: [] });
    const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
    const read = async (opts = {}) => {
      const ctrl = new AbortController();
      const reader = await MusicCollectionReader.open('album',
        { display: true, provider: 'provider', id: 'id', market: 'BR', ...opts }, ctrl.signal);
      await reader.watchForDisplay(ctrl.signal, () => {});
      ctrl.abort();
      return reader.current().detail.manifest.revision;
    };
    assert.equal(await read(), 1);
    assert.equal(await read(), 1);
    assert.equal(await read({ market: 'US' }), 2);
    assert.equal(await read({ refresh: true }), 3);
    assert.equal(await read(), 3);
    api.resetMusicCatalogClientSession();
    assert.equal(await read(), 4);
    assert.equal(await read({ display: false }), 5);
  } finally {
    if (before === undefined) delete global.window;
    else global.window = before;
  }
});

test('leaving during audio checks reuses only complete lists and resumes pending slots', async () => {
  const before = global.window;
  global.window = {};
  try {
    const api = load('musicCatalogApi', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicApi': {},
      './musicCatalogCache': { isMusicCatalogCacheSafeModeLocked: () => false },
    });
    let opens = 0;
    const batches = [];
    api.getCollectionManifest = async () => ({ data: {
      manifest: { revision: ++opens, first_position: 1, through_position: 2,
        filtered_positions: [], origin_exhausted: true },
      entries: { items: [row('A', 1, 'verified'), row('B', 2, 'pending')], next_cursor: null },
    }, issues: [] });
    api.verifyCollection = async (_k, _p, _id, _m, ids, { signal }) => {
      batches.push(ids);
      if (batches.length === 1) await new Promise(resolve => signal.addEventListener('abort', resolve));
      return [row('B', 2, 'verified')];
    };
    const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
    for (let i = 0; i < 3; i++) {
      const ctrl = new AbortController();
      const reader = await MusicCollectionReader.open('playlist', { display: true, id: 'id' }, ctrl.signal);
      const watch = reader.watchForDisplay(ctrl.signal, () => {});
      if (!i) {
        ctrl.abort();
        await assert.rejects(watch, { name: 'AbortError' });
      } else await watch;
      assert.equal(reader.current().detail.entries.items[1].song.available, i > 0);
      ctrl.abort();
    }
    assert.equal(opens, 1);
    assert.deepEqual(batches, [['B'], ['B']]);
  } finally {
    if (before === undefined) delete global.window;
    else global.window = before;
  }
});

for (const mode of ['same', 'changed', 'expired twice']) {
  test('410 display replacement: ' + mode, async () => {
    let starts = 0;
    class ApiError extends Error { isCursorExpired = true; }
    const api = {
      MusicCatalogApiError: ApiError,
      getCollectionManifest: async (_kind, _provider, _id, opts) => {
        if (opts.cursor) throw new ApiError('expired');
        const first = ++starts === 1;
        const pending = first || mode === 'expired twice';
        const occurrence = { ...row('A', 1, 'verified'), source_occurrence_id: 'slot',
          catalog_source_id: !first && mode === 'changed' ? 'other' : 'same' };
        return { data: {
          manifest: { revision: starts, first_position: 1, through_position: 1,
            filtered_positions: [], origin_exhausted: !pending },
          entries: { items: [occurrence], next_cursor: pending ? 'cursor' : null },
        }, issues: [] };
      },
    };
    const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
    const ctrl = new AbortController();
    const reader = await MusicCollectionReader.open('playlist', {}, ctrl.signal);
    const revisions = [];
    const result = reader.watchForDisplay(ctrl.signal, r => revisions.push(r.current().detail.manifest.revision));
    if (mode === 'same') await result;
    else await assert.rejects(result, ApiError);
    assert.equal(starts, 2);
    assert.deepEqual(revisions, mode === 'same' ? [1, 2] : [1]);
    assert.equal(reader.current().detail.manifest.revision, 1);
    ctrl.abort();
  });
}

for (const kind of ['playlist', 'album']) {
  for (const status of ['verified', 'unavailable', 'retryable_error']) {
    test(kind + ': pending B before C becomes ' + status, async () => {
      const queue = [];
      let resolveB, round = 0;
      const api = {
        MAX_VERIFICATION_BATCH: 8, MusicCatalogApiError: class extends Error {},
        getCollectionManifest: async () => ({
          data: {
            manifest: { first_position: 1, through_position: 3, filtered_positions: [], origin_exhausted: true },
            [kind === 'playlist' ? 'entries' : 'tracks']: {
              items: [row('A', 1, 'verified'), row('B', 2, 'pending'), row('C', 3, 'verified')], next_cursor: null,
            },
          }, issues: [],
        }),
        verifyCollection: async (_kind, _provider, _id, _manifest, ids) => {
          assert.deepEqual(ids, ['B']);
          if (!round++) return new Promise(resolve => { resolveB = resolve; });
          return [{ ...row('B', 2, 'verified'), resolution: { status: 'verified', seq: 2 } }];
        },
      };
      const { MusicCollectionReader } = load('musicCollectionReader', { './musicCatalogApi': api });
      const ctrl = new AbortController();
      const reader = await MusicCollectionReader.open(kind, {}, ctrl.signal);
      const state = {
        progressiveContext: { id: 'ctx' }, beginProgressiveContext: () => 'ctx',
        resumeProgressiveContext() {}, prioritize() {},
        appendProgressiveContext(id, entries) { queue.push(...entries.map(e => e.occurrenceId)); },
        finishProgressiveContext(id, failed) { this.finished = failed ? 'error' : 'done'; },
      };
      const player = { getState: () => state, subscribe: () => () => {} };
      startProgressivePlaylistPlayback({ reader, player, ordered: true, selectedId: 'A',
        initialOccurrenceIds: ['A'], toQueue: entries => entries.filter(e => e.song.available)
          .map(e => ({ occurrenceId: e.entry_id, entry: e.song })) });
      await reader.readAll();
      assert.deepEqual(queue, []);
      assert.equal(state.finished, undefined);
      ctrl.abort();
      resolveB([row('B', 2, status)]);
      await tick();
      if (status === 'retryable_error') {
        assert.equal(state.finished, 'error');
        assert.deepEqual(queue, []);
        await reader.retry();
      }
      assert.deepEqual(queue, status === 'unavailable' ? ['C'] : ['B', 'C']);
      assert.equal(state.finished, 'done');
      assert.throws(() => reader.retain(), /Aborted/);
    });
  }
}
