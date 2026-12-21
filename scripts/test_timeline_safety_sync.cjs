const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

function setupDomGlobals() {
  const storage = new Map();
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
  };
  const sessionMem = new Map();
  global.sessionStorage = {
    getItem: (k) => (sessionMem.has(k) ? sessionMem.get(k) : null),
    setItem: (k, v) => sessionMem.set(k, String(v)),
    removeItem: (k) => sessionMem.delete(k),
    clear: () => sessionMem.clear(),
  };
  global.window = global;
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  global.window.location = { hash: '', pathname: '/', search: '' };
  global.window.history = { replaceState: () => {}, pushState: () => {} };
  global.document = {
    documentElement: { classList: { add() {}, remove() {} } },
    title: 'IMAGEX',
    fullscreenElement: null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  if (typeof global.navigator === 'undefined') {
    global.navigator = { onLine: true };
  }
  global.fetch = async () => ({ ok: true, json: async () => ({}), text: async () => '' });
}

function loadTsBundle(relPath) {
  const entry = path.join(front, relPath);
  const res = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    sourcemap: false,
  });
  const code = res.outputFiles[0].text;
  const mod = new Module(entry, module);
  mod.filename = entry;
  mod.paths = Module._nodeModulePaths(path.dirname(entry));
  mod._compile(code, entry);
  return mod.exports;
}

async function main() {
  setupDomGlobals();

  const safetySync = loadTsBundle('src/services/timelineSafetySync.ts');
  const {
    useProfileTimelineStore,
  } = loadTsBundle('src/store/useProfileTimelineStore.ts');
  const {
    registerDynamicSources,
    listDynamicSources,
  } = loadTsBundle('src/components/profile-hub/timeline/timelineSourceCapabilities.ts');

  // Re-test using unified bundle of safeModeTeardown so module singletons share exact runtime instance
  const bundled = (() => {
    const res = esbuild.buildSync({
      stdin: {
        contents: `
          export * as safetySync from './src/services/timelineSafetySync';
          export * as teardown from './src/services/safeModeTeardown';
          export * as timelineStore from './src/store/useProfileTimelineStore';
          export * as sourceCaps from './src/components/profile-hub/timeline/timelineSourceCapabilities';
          export * as appStore from './src/store/useAppStore';
          export * as hubLib from './src/store/useProfileHubLibraryStore';
          export * as dirLib from './src/store/useProfileDirectoryLibraryStore';
          export * as savedDir from './src/store/useSavedDirectoriesStore';
        `,
        resolveDir: front,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
    });
    const mod = new Module('virtual-safety-bundle.ts', module);
    mod.filename = path.join(front, 'virtual-safety-bundle.ts');
    mod.paths = Module._nodeModulePaths(front);
    mod._compile(res.outputFiles[0].text, mod.filename);
    return mod.exports;
  })();

  // Keep reference so unused lint isn't an issue
  assert.ok(safetySync && useProfileTimelineStore && registerDynamicSources && listDynamicSources);

  const {
    safetySync: ss,
    teardown: td,
    timelineStore: ts,
    sourceCaps: sc,
    appStore: as,
    hubLib: hl,
    dirLib: dl,
    savedDir: sd,
  } = bundled;

  let passed = 0;

  // Test 1: Cross-view Safe Mode activation BEFORE ProfileTimelineView mounts clears RAM synchronously
  {
    sc.registerDynamicSources([
      {
        source_id: 'portal.example',
        display_name: 'Portal Example',
        default_category: 'popular',
        icon_kind: 'video_portal',
        origins: ['portal.example'],
      },
    ]);
    assert.ok(sc.listDynamicSources().length > 0, 'dynamic source should be registered');

    let watchCleared = false;
    const unsubWatch = ss.registerTimelineSafetyCleanup(() => {
      watchCleared = true;
    });

    ts.useProfileTimelineStore.setState({
      creators: [
        {
          id: 'c1',
          name: 'Creator A',
          handle: '@creator_a',
          avatar: 'https://portal.example/a.jpg',
          site: 'portal.example',
          profileUrl: 'https://portal.example/creator-a',
          verified: false,
          stats: {},
        },
      ],
      posts: [
        {
          id: 'p1',
          creatorId: 'c1',
          creatorName: 'Creator A',
          creatorHandle: '@creator_a',
          creatorAvatar: 'https://portal.example/a.jpg',
          source: 'portal.example',
          type: 'video',
          title: 'Private Clip',
          thumbnail: 'https://portal.example/t.jpg',
          date: '2026-12-06T00:00:00Z',
          likes: 0,
          comments: [],
        },
      ],
      cachedBackfillPosts: [
        {
          id: 'p0',
          creatorId: 'c1',
          creatorName: 'Creator A',
          creatorHandle: '@creator_a',
          creatorAvatar: '',
          source: 'portal.example',
          type: 'video',
          title: 'Cached Clip',
          thumbnail: '',
          date: '2026-12-05T00:00:00Z',
          likes: 0,
          comments: [],
        },
      ],
      pendingNewPosts: [
        {
          id: 'p2',
          creatorId: 'c1',
          creatorName: 'Creator A',
          creatorHandle: '@creator_a',
          creatorAvatar: '',
          source: 'portal.example',
          type: 'video',
          title: 'Pending Clip',
          thumbnail: '',
          date: '2026-12-06T01:00:00Z',
          likes: 0,
          comments: [],
        },
      ],
      freshBootState: 'skeleton',
      integratedSources: [{ id: 'portal.example', name: 'Portal Example', supported: true }],
      browseCapabilities: {
        'portal.example': {
          source_id: 'portal.example',
          archetype: 'video_portal',
          categories: [],
          supports_directory: true,
        },
      },
      likedPostIds: { p1: true },
      searchQuery: 'secret',
    });

    // Trigger synchronous teardown WITHOUT awaiting, proving zero-delay clearance
    const p = td.runSafeModeTeardown({ skipBackendResync: true });
    const after = ts.useProfileTimelineStore.getState();

    assert.equal(after.creators.length, 0, 'creators cleared synchronously');
    assert.equal(after.posts.length, 0, 'posts cleared synchronously');
    assert.equal(after.cachedBackfillPosts.length, 0, 'cachedBackfillPosts cleared synchronously');
    assert.equal(after.pendingNewPosts.length, 0, 'pendingNewPosts cleared synchronously');
    assert.equal(after.freshBootState, 'idle', 'freshBootState reset to idle');
    assert.equal(after.integratedSources.length, 0, 'integratedSources cleared synchronously');
    assert.deepEqual(after.browseCapabilities, {}, 'browseCapabilities cleared synchronously');
    assert.deepEqual(after.likedPostIds, {}, 'likedPostIds cleared synchronously');
    assert.equal(after.searchQuery, '', 'searchQuery cleared synchronously');
    assert.equal(sc.listDynamicSources().length, 0, 'dynamic source registry cleared synchronously');
    assert.equal(watchCleared, true, 'registered watch cleanup ran synchronously');
    assert.equal(ss.isTimelineSafeModeLocked(), true, 'timeline Safe Mode lock active');

    await p;
    unsubWatch();
    passed++;
    console.log('[OK] Test 1: Synchronous cross-view Safe Mode teardown cleared all Timeline RAM & registries');
  }

  // Test 2: Bidirectional generation lock (pre-Safe -> Safe -> UnSafe)
  {
    const preSafeGen = ss.getTimelineSafetyGeneration();
    ss.runTimelineSafetyTeardown();
    assert.equal(
      ss.isTimelineSafetyGenerationCurrent(preSafeGen),
      false,
      'stale pre-Safe-Mode generation must be rejected after teardown',
    );

    const duringSafeGen = ss.getTimelineSafetyGeneration();
    assert.equal(
      ss.isTimelineSafetyGenerationCurrent(duringSafeGen),
      true,
      'SFW fetches started while Safe Mode is ON must pass generation guard cleanly',
    );

    await ss.runTimelineSafetyRehydrate();
    assert.equal(
      ss.isTimelineSafetyGenerationCurrent(duringSafeGen),
      false,
      'Safe-Mode-era generation must be invalidated after Safe Mode is turned OFF',
    );
    passed++;
    console.log('[OK] Test 2: Bidirectional generation lock rejects stale Safe/UnSafe fetches');
  }

  // Test 3: Ordered sequential live rehydration (globals BEFORE integrated -> caps -> timeline -> refresh)
  {
    const trace = [];
    as.useAppStore.setState({
      currentView: 'timeline-preview',
      syncBackendData: async () => {
        await new Promise((r) => setTimeout(r, 15));
        trace.push('app.syncBackendData');
      },
      restoreSafeAiChatMedia: () => {
        trace.push('app.restoreSafeAiChatMedia');
      },
    });
    hl.useProfileHubLibraryStore.setState({
      hydrateLibrary: async () => {
        await new Promise((r) => setTimeout(r, 10));
        trace.push('hubLib.hydrateLibrary');
      },
    });
    dl.useProfileDirectoryLibraryStore.setState({
      initSync: async () => {
        trace.push('dirLib.initSync');
      },
    });
    sd.useSavedDirectoriesStore.setState({
      initSync: async () => {
        trace.push('savedDir.initSync');
      },
    });
    ts.useProfileTimelineStore.setState({
      loadIntegratedSources: async () => {
        await new Promise((r) => setTimeout(r, 5));
        trace.push('timeline.loadIntegratedSources');
      },
      hydrateBrowseCapabilities: async (force) => {
        trace.push(`timeline.hydrateBrowseCapabilities:${Boolean(force)}`);
      },
      loadTimelineData: async () => {
        trace.push('timeline.loadTimelineData');
      },
      refreshTimeline: async (_sig, opts) => {
        trace.push(`timeline.refreshTimeline:${Boolean(opts?.force)}:${Boolean(opts?.flushImmediately)}`);
      },
    });

    ss.runTimelineSafetyTeardown();
    trace.length = 0;
    await td.runSafeModeRehydrate();

    const idxGlobalEnd = Math.max(
      trace.indexOf('app.syncBackendData'),
      trace.indexOf('hubLib.hydrateLibrary'),
      trace.indexOf('dirLib.initSync'),
      trace.indexOf('savedDir.initSync'),
    );
    const idxIntegrated = trace.lastIndexOf('timeline.loadIntegratedSources');
    const idxCaps = trace.indexOf('timeline.hydrateBrowseCapabilities:true');
    const idxLoad = trace.indexOf('timeline.loadTimelineData');
    const idxRefresh = trace.indexOf('timeline.refreshTimeline:true:true');

    assert.ok(idxGlobalEnd >= 0 && idxIntegrated > idxGlobalEnd, `globals must finish before integrated sources: ${JSON.stringify(trace)}`);
    assert.ok(idxCaps > idxIntegrated, `caps must run after integrated sources: ${JSON.stringify(trace)}`);
    assert.ok(idxLoad > idxCaps, `loadTimelineData must run after caps: ${JSON.stringify(trace)}`);
    assert.ok(idxRefresh > idxLoad, `refreshTimeline must start after loadTimelineData: ${JSON.stringify(trace)}`);

    passed++;
    console.log('[OK] Test 3: Ordered live Safe Mode rehydration verified:', trace.join(' -> '));
  }

  // Test 4: Off-view Safe Mode rehydration (e.g. Music Hub) must NOT fire background Timeline refreshes
  {
    const trace = [];
    let refreshCalled = false;
    as.useAppStore.setState({
      currentView: 'music-lab',
      syncBackendData: async () => {
        trace.push('app.syncBackendData');
      },
      restoreSafeAiChatMedia: () => {
        trace.push('app.restoreSafeAiChatMedia');
      },
    });
    hl.useProfileHubLibraryStore.setState({
      hydrateLibrary: async () => {
        trace.push('hubLib.hydrateLibrary');
      },
    });
    dl.useProfileDirectoryLibraryStore.setState({
      initSync: async () => {
        trace.push('dirLib.initSync');
      },
    });
    sd.useSavedDirectoriesStore.setState({
      initSync: async () => {
        trace.push('savedDir.initSync');
      },
    });
    ts.useProfileTimelineStore.setState({
      loadIntegratedSources: async () => {
        trace.push('timeline.loadIntegratedSources');
      },
      hydrateBrowseCapabilities: async (force) => {
        trace.push(`timeline.hydrateBrowseCapabilities:${Boolean(force)}`);
      },
      loadTimelineData: async () => {
        trace.push('timeline.loadTimelineData');
      },
      refreshTimeline: async () => {
        refreshCalled = true;
        trace.push('timeline.refreshTimeline');
      },
    });

    ss.runTimelineSafetyTeardown();
    trace.length = 0;
    await td.runSafeModeRehydrate();

    assert.ok(trace.includes('timeline.loadIntegratedSources'));
    assert.ok(trace.includes('timeline.hydrateBrowseCapabilities:true'));
    assert.ok(trace.includes('timeline.loadTimelineData'));
    assert.equal(refreshCalled, false, 'rehydrateTimeline must NOT run refreshTimeline while outside timeline-preview');
    passed++;
    console.log('[OK] Test 4: Off-view Safe Mode rehydration skips background refreshTimeline:', trace.join(' -> '));
  }

  console.log(`\nALL TIMELINE SAFETY SYNC TESTS PASSED (${passed}/4)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
