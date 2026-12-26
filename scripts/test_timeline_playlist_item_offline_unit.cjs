'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function transpileCjs(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
}

function createHarness(overrides = {}) {
  const store = new Map();
  const events = [];
  const cancelledIds = [];
  const removedIds = [];
  const savedCalls = [];

  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };

  class FakePausedError extends Error {
    constructor(msg = 'paused') {
      super(msg);
      this.name = 'OfflineVideoPausedError';
    }
  }

  class FakeCustomEvent {
    constructor(type) {
      this.type = type;
    }
  }

  const windowObj = {
    dispatchEvent: (ev) => {
      events.push(ev.type);
      return true;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const src = readText('frontend-mobile-preview/src/services/timelinePlaylistOffline.ts');
  const code = transpileCjs(src);
  const sandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === './apiBase') return { resolveApiUrl: (u) => u };
      if (id === './videoOfflineDb') {
        return {
          cancelOfflineVideoSave: (vid) => cancelledIds.push(vid),
          getOfflineVideoThumbnailBlob: async () => null,
          listOfflineVideoIds: async () => new Set(),
          OfflineVideoPausedError: FakePausedError,
          removeOfflineVideo: async (vid) => {
            removedIds.push(vid);
            if (overrides.onRemoveOfflineVideo) {
              await overrides.onRemoveOfflineVideo(vid);
            }
          },
          saveVideoOffline: async (videoItem, onProgress, options) => {
            savedCalls.push({ videoItem, options });
            if (onProgress) onProgress(50);
            if (onProgress) onProgress(100);
          },
        };
      }
      if (id === './backgroundActivityStore') {
        return { emitBackgroundNotification: () => {}, getActivityLanguage: () => 'pt-BR' };
      }
      if (id === './profileHubWatchApi') {
        return {
          fetchWatchVideoDetails:
            overrides.fetchWatchVideoDetails || (async () => null),
        };
      }
      if (id === './profileHubComments') {
        return {
          fetchProfileHubComments:
            overrides.fetchProfileHubComments || (async () => ({ status: 'empty' })),
        };
      }
      return {};
    },
    window: windowObj,
    CustomEvent: FakeCustomEvent,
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
  return {
    pl: sandbox.exports,
    localStorage,
    events,
    cancelledIds,
    removedIds,
    savedCalls,
  };
}

function makeItem(key, title) {
  return {
    key,
    id: key,
    kind: 'video',
    title,
    sourceUrl: `https://example.com/watch/${key}`,
    thumbnailUrl: `https://example.com/thumb/${key}.jpg`,
    videoUrl: `https://cdn.example.com/${key}.mp4`,
    addedAt: 1700000000000,
  };
}

test('removeTimelineItemOffline without playlistId removes bytes, watchMeta, all manifests, and pending queues', async () => {
  const { pl, localStorage, events, cancelledIds, removedIds } = createHarness();
  const itemA = makeItem('vidA', 'Video A');
  const itemB = makeItem('vidB', 'Video B');
  const idA = pl.timelineOfflineVideoId(itemA);
  const idB = pl.timelineOfflineVideoId(itemB);

  localStorage.setItem(
    pl.OFFLINE_TIMELINE_PLAYLISTS_KEY,
    JSON.stringify([
      {
        id: 'pl1',
        name: 'Playlist 1',
        description: '',
        coverUrl: '',
        updatedAt: 1,
        items: [
          { ...itemA, offlineVideoId: idA, savedAt: 1 },
          { ...itemB, offlineVideoId: idB, savedAt: 1 },
        ],
      },
      {
        id: 'pl2',
        name: 'Playlist 2',
        description: '',
        coverUrl: '',
        updatedAt: 1,
        items: [{ ...itemA, offlineVideoId: idA, savedAt: 1 }],
      },
    ]),
  );

  pl.saveOfflineTimelineWatchMeta({ offlineVideoId: idA, sourceUrl: itemA.sourceUrl, savedAt: 1 });
  pl.saveOfflineTimelineWatchMeta({ offlineVideoId: idB, sourceUrl: itemB.sourceUrl, savedAt: 1 });

  localStorage.setItem(
    pl.PENDING_PLAYLIST_OFFLINE_QUEUE_KEY,
    JSON.stringify({
      pl1: {
        playlistId: 'pl1',
        name: 'Playlist 1',
        description: '',
        coverUrl: '',
        startedAt: 1,
        updatedAt: 1,
        pausedByUser: false,
        items: [
          { key: itemA.key, offlineVideoId: idA, status: 'failed', error: 'err', updatedAt: 1, item: itemA },
          { key: itemB.key, offlineVideoId: idB, status: 'pending', updatedAt: 1, item: itemB },
        ],
      },
      pl2: {
        playlistId: 'pl2',
        name: 'Playlist 2',
        description: '',
        coverUrl: '',
        startedAt: 1,
        updatedAt: 1,
        pausedByUser: false,
        items: [
          { key: itemA.key, offlineVideoId: idA, status: 'pending', updatedAt: 1, item: itemA },
        ],
      },
    }),
  );

  await pl.removeTimelineItemOffline(itemA);

  assert.deepEqual(cancelledIds, [idA]);
  assert.deepEqual(removedIds, [idA]);
  assert.equal(pl.getOfflineTimelineWatchMeta(idA), null);
  assert.ok(pl.getOfflineTimelineWatchMeta(idB));

  const manifests = pl.listOfflineTimelinePlaylists();
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].id, 'pl1');
  assert.deepEqual(
    manifests[0].items.map((it) => it.offlineVideoId),
    [idB],
  );

  const queues = pl.getPendingPlaylistOfflineQueues();
  assert.equal(queues.length, 1);
  assert.equal(queues[0].playlistId, 'pl1');
  assert.deepEqual(
    queues[0].items.map((it) => it.offlineVideoId),
    [idB],
  );
  assert.ok(events.includes(pl.TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT));
});

test('removeTimelineItemOffline with playlistId respects INV-007 ref-count across playlists', async () => {
  const { pl, localStorage, cancelledIds, removedIds } = createHarness();
  const itemA = makeItem('shared', 'Shared Video');
  const idA = pl.timelineOfflineVideoId(itemA);

  localStorage.setItem(
    pl.OFFLINE_TIMELINE_PLAYLISTS_KEY,
    JSON.stringify([
      {
        id: 'plA',
        name: 'Playlist A',
        description: '',
        coverUrl: '',
        updatedAt: 1,
        items: [{ ...itemA, offlineVideoId: idA, savedAt: 1 }],
      },
      {
        id: 'plB',
        name: 'Playlist B',
        description: '',
        coverUrl: '',
        updatedAt: 1,
        items: [{ ...itemA, offlineVideoId: idA, savedAt: 1 }],
      },
    ]),
  );
  pl.saveOfflineTimelineWatchMeta({ offlineVideoId: idA, sourceUrl: itemA.sourceUrl, savedAt: 1 });
  localStorage.setItem(
    pl.PENDING_PLAYLIST_OFFLINE_QUEUE_KEY,
    JSON.stringify({
      plA: {
        playlistId: 'plA',
        name: 'Playlist A',
        description: '',
        coverUrl: '',
        startedAt: 1,
        updatedAt: 1,
        pausedByUser: false,
        items: [{ key: itemA.key, offlineVideoId: idA, status: 'failed', updatedAt: 1, item: itemA }],
      },
      plB: {
        playlistId: 'plB',
        name: 'Playlist B',
        description: '',
        coverUrl: '',
        startedAt: 1,
        updatedAt: 1,
        pausedByUser: false,
        items: [{ key: itemA.key, offlineVideoId: idA, status: 'failed', updatedAt: 1, item: itemA }],
      },
    }),
  );

  // Removing from plA while plB still references idA must preserve bytes & watchMeta
  await pl.removeTimelineItemOffline(itemA, 'plA');
  assert.deepEqual(cancelledIds, []);
  assert.deepEqual(removedIds, []);
  assert.ok(pl.getOfflineTimelineWatchMeta(idA));
  assert.deepEqual(
    pl.listOfflineTimelinePlaylists().map((p) => p.id),
    ['plB'],
  );
  assert.deepEqual(
    pl.getPendingPlaylistOfflineQueues().map((q) => q.playlistId),
    ['plB'],
  );

  // Removing the last reference from plB must delete bytes & watchMeta
  await pl.removeTimelineItemOffline(itemA, 'plB');
  assert.deepEqual(cancelledIds, [idA]);
  assert.deepEqual(removedIds, [idA]);
  assert.equal(pl.getOfflineTimelineWatchMeta(idA), null);
  assert.equal(pl.listOfflineTimelinePlaylists().length, 0);
  assert.equal(pl.getPendingPlaylistOfflineQueues().length, 0);
});

test('saveTimelineItemOffline marks failed pending queue item completed and cleans finished queue', async () => {
  const { pl, localStorage, savedCalls } = createHarness();
  const itemA = makeItem('itemA', 'Item A');
  const itemB = makeItem('itemB', 'Item B');
  const idA = pl.timelineOfflineVideoId(itemA);
  const idB = pl.timelineOfflineVideoId(itemB);
  const playlist = { id: 'plQ', name: 'Queue PL', description: '', coverUrl: '' };

  localStorage.setItem(
    pl.PENDING_PLAYLIST_OFFLINE_QUEUE_KEY,
    JSON.stringify({
      plQ: {
        playlistId: 'plQ',
        name: 'Queue PL',
        description: '',
        coverUrl: '',
        startedAt: 1,
        updatedAt: 1,
        pausedByUser: false,
        items: [
          { key: itemA.key, offlineVideoId: idA, status: 'failed', error: 'net_err', updatedAt: 1, item: itemA },
          { key: itemB.key, offlineVideoId: idB, status: 'failed', error: 'net_err', updatedAt: 1, item: itemB },
        ],
      },
    }),
  );

  // Saving itemA marks it completed while keeping plQ because itemB is still failed
  await pl.saveTimelineItemOffline(itemA, playlist, undefined, { quality: '720' });
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].options.quality, '720');
  let queues = pl.getPendingPlaylistOfflineQueues();
  assert.equal(queues.length, 1);
  const qA = queues[0].items.find((it) => it.offlineVideoId === idA);
  const qB = queues[0].items.find((it) => it.offlineVideoId === idB);
  assert.equal(qA.status, 'completed');
  assert.equal(qA.error, undefined);
  assert.equal(qB.status, 'failed');

  // Saving itemB completes the last remaining failure, removing the queue completely
  await pl.saveTimelineItemOffline(itemB, playlist);
  queues = pl.getPendingPlaylistOfflineQueues();
  assert.equal(queues.length, 0);
});

test('ProfileHubLibraryView and translations uphold single-item offline UI, parity, contrast, and i18n contracts', () => {
  const view = readText('frontend-mobile-preview/src/components/profile-hub/library/ProfileHubLibraryView.tsx');
  assert.ok(view.includes('data-playlist-item-save-offline={item.key}'), 'save offline button attr missing');
  assert.ok(view.includes('data-playlist-item-remove-offline={item.key}'), 'remove offline button attr missing');
  assert.ok(view.includes('MusicActionMenu'), 'MusicActionMenu must be reused for card overflow');
  assert.ok(view.includes("import '../../music/music-hub.css';"), 'music-hub.css must be imported for MusicActionMenu');
  assert.ok(view.includes("mode: 'single'"), 'OfflineQualityPromptState must support single mode');
  assert.ok(view.includes('savingOfflineIdsRef'), 'synchronous ref guard required for save double-click');
  assert.ok(view.includes('removingOfflineIdsRef'), 'synchronous ref guard required for remove double-click');
  assert.ok(view.includes('h-8 w-8 !p-0 border border-transparent shrink-0'), 'TimelineSaveVideoButton must match h-8 parity');
  assert.ok(view.includes('className="w-8 h-8 text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]"'), 'MusicActionMenu trigger must match h-8 parity');
  assert.ok(view.includes('[.theme-clean-light_&]:!text-amber-800'), 'light theme contrast override required for amber remove button');
  assert.ok(view.includes('[.theme-clean-light_&]:text-rose-700'), 'light theme contrast override required for destructive menu item');
  assert.ok(view.includes('text-[var(--tl-text-primary)]'), 'explicit dialog menu item text color required');
  assert.ok(view.includes("(item.sourceUrl || item.kind !== 'playlist')"), 'orphan separator guard required in MusicActionMenu');

  const tr = readText('frontend-mobile-preview/src/i18n/translations.ts');
  const ptStart = tr.indexOf('rawTranslations["pt-BR"].profileHubLibrary = {');
  const enStart = tr.indexOf('rawTranslations["en-US"].profileHubLibrary = {');
  const enEnd = tr.indexOf('};', enStart);
  assert.ok(ptStart > 0 && enStart > ptStart && enEnd > enStart, 'profileHubLibrary blocks must exist');
  const ptBlock = tr.slice(ptStart, enStart);
  const enBlock = tr.slice(enStart, enEnd);
  for (const key of [
    'savingOfflineProgress',
    'offlineRemovedToast',
    'offlineRemoveFailedToast',
    'moreActions',
    'closeMenu',
    'dragToClose',
  ]) {
    assert.ok(ptBlock.includes(`${key}:`), `pt-BR missing key ${key}`);
    assert.ok(enBlock.includes(`${key}:`), `en-US missing key ${key}`);
  }
});

test('removeTimelineItemOffline re-reads manifests after await to avoid overwriting concurrent changes', async () => {
  const itemA = makeItem('raceA', 'Race A');
  const itemNew = makeItem('raceNew', 'Race New');
  let harness;
  let idA;
  let idNew;
  harness = createHarness({
    onRemoveOfflineVideo: async () => {
      // Simulate another save writing a brand-new item into the manifest while removeOfflineVideo is awaiting.
      const current = harness.pl.listOfflineTimelinePlaylists();
      current[0].items.push({ ...itemNew, offlineVideoId: idNew, savedAt: 2 });
      harness.localStorage.setItem(harness.pl.OFFLINE_TIMELINE_PLAYLISTS_KEY, JSON.stringify(current));
    },
  });
  idA = harness.pl.timelineOfflineVideoId(itemA);
  idNew = harness.pl.timelineOfflineVideoId(itemNew);
  harness.localStorage.setItem(
    harness.pl.OFFLINE_TIMELINE_PLAYLISTS_KEY,
    JSON.stringify([
      {
        id: 'plRace',
        name: 'Race PL',
        description: '',
        coverUrl: '',
        updatedAt: 1,
        items: [{ ...itemA, offlineVideoId: idA, savedAt: 1 }],
      },
    ]),
  );

  await harness.pl.removeTimelineItemOffline(idA);
  const manifests = harness.pl.listOfflineTimelinePlaylists();
  assert.equal(manifests.length, 1);
  assert.deepEqual(
    manifests[0].items.map((it) => it.offlineVideoId),
    [idNew],
  );
});

test('removeTimelineItemOffline cancels in-flight watchMeta fetch so orphaned metadata is never resurrected', async () => {
  let resolveDetails;
  let observedSignal;
  const harness = createHarness({
    fetchWatchVideoDetails: (_url, signal) =>
      new Promise((resolve) => {
        observedSignal = signal;
        resolveDetails = resolve;
      }),
  });
  const item = makeItem('metaRace', 'Meta Race');
  const offlineId = harness.pl.timelineOfflineVideoId(item);
  const playlist = { id: 'plMeta', name: 'Meta PL', description: '', coverUrl: '' };

  await harness.pl.saveTimelineItemOffline(item, playlist);
  assert.ok(observedSignal, 'watchMeta fetch must receive AbortSignal');
  assert.equal(observedSignal.aborted, false);

  await harness.pl.removeTimelineItemOffline(item);
  assert.equal(observedSignal.aborted, true, 'watchMeta fetch must be aborted on remove');

  // Even if the remote request still resolves late, watchMeta must NOT be written back.
  resolveDetails({ author_name: 'Ghost Creator', author_url: 'https://example.com/ghost' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(harness.pl.getOfflineTimelineWatchMeta(offlineId), null);
});
