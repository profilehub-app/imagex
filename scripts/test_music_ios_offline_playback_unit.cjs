/**
 * Unit + Contract Tests for Plan v3: iOS Lockscreen Offline Playback & Minimized Desktop Resilience.
 *
 * Covers:
 *  1. `needsWebAudioDsp` iOS safeguard (ignores crossfadeSeconds & immersiveSpectrum when isIos === true)
 *  2. Stable root mounting of `MusicAudioEngine` in `App.tsx` + removal from `OfflineLocalShell.tsx`
 *  3. `onPause` ended/handoff guard and playing/buffering transition
 *  4. Synchronous `onEnded` offline `blob:` handoff ordering, ref resets, and `expectedGen` / `playInFlightGenRef`
 *  5. `handleDeckError` spurious-src guard, store-state reads, offline remote-refresh block, 1-retry per generation,
 *     and generation-scoped `pendingRecoverySeekRef`
 *  6. Deferred IDB writes while `document.visibilityState === 'hidden'` & `preload="auto"` for `offline_blob`
 *  7. Windows minimized resilience: no `requestAnimationFrame` in standby preload or dual-deck crossfade
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
}

test('mobile play control renders only the spinner while loading and restores the toggle afterwards', () => {
  const load = require('node:module').createRequire(path.join(SRC, 'App.tsx'));
  const ts = load('typescript');
  const React = load('react');
  const { renderToStaticMarkup } = load('react-dom/server');
  const mod = {};
  const code = ts.transpileModule(readSrc('components/music/hub/parts/MusicActionButton.tsx'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function('exports', 'require', code)(mod, name => name === './musicLivingMotion' ? {} : load(name));
  const bar = readSrc('components/music/player/MusicPlayerBar.tsx');
  const busy = new Function('status', 'isRemote', 'return ' + bar.match(/const playPending = ([^;]+);/)[1]);
  assert.match(bar, /<MusicPlayButton[^]*?busy=\{playPending\}/);
  assert.match(bar, /playPending \? t.loading : displayArtist/);
  for (const status of ['resolving', 'buffering', 'playing', 'paused']) {
    const html = renderToStaticMarkup(React.createElement(mod.MusicPlayButton,
      { busy: busy(status, false), 'aria-pressed': status !== 'paused' }));
    if (['resolving', 'buffering'].includes(status)) {
      assert.match(html, /aria-busy="true"/);
      assert.match(html, /music-action-spinner/);
      assert.doesNotMatch(html, /lucide-(play|pause)|disabled=/);
    } else {
      assert.doesNotMatch(html, /music-action-spinner|aria-busy/);
      assert.match(html, status === 'playing' ? /data-on="true"><svg[^>]*lucide-pause/ : /data-on="true"><svg[^>]*lucide-play/);
    }
  }
});

test('lease replacement re-arms a buffering deck via bounded reconnect and respects pause, generation, offline, locked and remote', async () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  const start = src.indexOf('executeRemoteReconnectRef.current = async');
  const end = src.indexOf('  const preloadNextOnStandby =', start);
  const code = ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  for (const mode of ['buffering', 'pause', 'replaced_gen', 'offline', 'locked', 'remote']) {
    let offline = false, locked = false;
    const state = { generation: 7, playbackSource: 'remote_stream', status: 'buffering',
      currentEntry: { ref: { provider: 'youtube_music' }, catalogOccurrence: {} } };
    const el = { ended: false, currentTime: 31, load() { calls.push('load'); } };
    const calls = [];
    const executeRemoteReconnectRef = { current: null };
    const pendingRecoverySeekRef = { current: null };
    const isReconnectingReloadRef = { current: false };
    const env = {
      executeRemoteReconnectRef,
      activeDeckRef: { current: 'A' }, getDeckEl: () => el, matchesOccurrence: () => true,
      useMusicPlayerStore: { getState: () => state },
      localOnlyRef: { current: false }, useMusicPreferencesStore: { getState: () => ({ offlineModeManual: offline }) },
      useContentSafetyStore: { getState: () => ({}) }, selectIsMusicLockedForAudio: () => locked,
      getEffectiveTrackDurationSec: () => 200, isNearTrackEnd: () => false, completeTrackAtEof() {},
      silentRefreshRemoteStream: async () => null, readyRemoteSource: () => null,
      verifiedStreamUrl: async () => {
        if (mode === 'pause') state.status = 'paused';
        if (mode === 'replaced_gen') state.generation = 8;
        if (mode === 'remote') state.connectMode = 'remote_controlling';
        offline = mode === 'offline';
        locked = mode === 'locked';
        return '/renewed';
      },
      appendCacheBustParam: (u) => `${u}?cb=1`, clearWaitTimers() {}, releaseActiveCacheUrl() {},
      activeCacheUrlRef: { current: null },
      isBrowserNetworkOffline: () => false,
      window: { setTimeout: () => 0, clearTimeout() {} },
      AbortController,
      pendingRecoverySeekRef, isReconnectingReloadRef,
      lastNetworkProgressAtRef: { current: { gen: -1, at: 0 } },
      deckMediaRef: { current: {} }, playInFlightGenRef: { current: null },
      setStatus: (value) => calls.push(value), setDeckSrc: (_, value) => calls.push(value.split('?')[0]),
      bindDeckMedia() {}, claimAudioFocusForMusic() {}, ensureIosPlaybackAudioSession() {},
      ensureAudioGraphIfNeeded: () => null, applyVolumeAndMaster() {},
      startDeckPlayback() { calls.push('start'); }, armStallWatchdog() { calls.push('watchdog'); },
      STALL_WATCHDOG_MS: 10000,
      RESOLVING_WATCHDOG_MS: 12000,
    };
    new Function(...Object.keys(env), code)(...Object.values(env));
    await executeRemoteReconnectRef.current({ generation: 7, attempt: 1, reason: 'error' });
    if (mode === 'buffering') {
      assert.deepEqual(pendingRecoverySeekRef.current, { generation: 7, timeSec: 31 });
      assert.deepEqual(calls, ['resolving', '/renewed', 'load', 'start', 'watchdog'], mode);
    } else {
      assert.deepEqual(calls, [], mode);
    }
  }
});

test('WebKit tap starts the bound element before yielding and respects offline, identity and generation', async () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  const part = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
  const code = ts.transpileModule(
    part('  function readyRemoteSource(', '  const resolveEntryAudioSource') +
    part('  function startDeckPlayback(', '  // 6. Resolve audio source'),
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  let listener, offline = false, locked = false, url, plays = 0, complete, state;
  const identity = {};
  new Function('exports', ts.transpileModule(readSrc('services/musicPlaybackIdentity.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText)(identity);
  const statuses = [];
  const noop = () => {};
  const el = { getAttribute: () => url, play() { plays++; return new Promise(resolve => { complete = resolve; }); } };
  const env = {
    matchesOccurrence: identity.matchesOccurrence,
    hasMatchingOfflineCopy: identity.hasMatchingOfflineCopy,
    useEffect: fn => fn(), useRef: (v) => ({ current: v }), isIosWebKit: () => true, navigator: { userActivation: { isActive: true } },
    useMusicPlayerStore: { subscribe(fn) { listener = fn; }, getState: () => state },
    useMusicStore: { getState: () => ({ recordings: {}, offlineIndex: {}, podcastEpisodes: {} }) },
    useMusicPreferencesStore: { getState: () => ({ offlineModeManual: offline }) },
    useContentSafetyStore: { getState: noop }, selectIsMusicLockedForAudio: () => locked,
    getActiveEl: () => el, readyStreamUrl: () => '/verified', isDeckEventForActiveGeneration: () => false,
    playInFlightGenRef: { current: null }, isReconnectingReloadRef: { current: false },
    activeDeckRef: { current: 'A' }, localOnlyRef: { current: false },
    activeCacheUrlRef: { current: null }, getPlaybackCacheKey: () => null, musicPlaybackCache: { acquireUrl: () => null, releaseUrl: noop },
    ensureIosPlaybackAudioSession: noop,
    setDeckSrc: (_, next) => { url = next; }, bindDeckMedia: noop, claimAudioFocusForMusic: noop,
    ensureAudioGraphIfNeeded: noop, applyVolumeAndMaster: noop, setStatus: value => statuses.push(value),
    volume: 1, muted: false, eqEnabled: false, eqBands: [], monoAudio: false, balance: 0,
    loudnessMode: 'off', crossfadeSeconds: 0, immersiveSpectrum: false,
  };
  new Function(...Object.keys(env), code)(...Object.values(env));
  const audio = { id: 'track', provider: 'youtube_music', edition_id: 'album', version: null };
  const entry = { kind: 'song', ref: { id: audio.id, provider: audio.provider }, album_ref: { id: 'album', provider: audio.provider },
    version_tag: null, catalogOccurrence: { audio } };
  const tap = () => listener(state = { generation: 2, currentEntry: entry, status: 'resolving' }, { generation: 1 });
  offline = true; tap(); offline = false;
  locked = true; tap(); locked = false;
  entry.album_ref.id = 'other'; tap(); entry.album_ref.id = 'album';
  assert.equal(plays, 0);
  tap(); tap();
  assert.equal(plays, 1);
  assert.equal(url, '/verified');
  state = { generation: 3 };
  complete();
  await Promise.resolve();
  assert.deepEqual(statuses, []);
});

test('native play retries a transient interruption once, respecting pause, source and gesture rejection', async () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  const code = ts.transpileModule(src.slice(src.indexOf('  function startDeckPlayback('),
    src.indexOf('  // Zustand publishes')), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  for (const [mode, expected, count] of [
    ['transient', ['playing'], 2], ['repeated', ['error'], 2], ['pause', [], 1],
    ['renewed', [], 1], ['NotAllowedError', ['paused'], 1], ['NotSupportedError', ['error'], 1],
  ]) {
    const state = { generation: 3, status: 'resolving' };
    let attempts = 0, url = '/a';
    const statuses = [];
    const el = { paused: true, getAttribute: () => url, play: async () => {
      attempts++;
      if (mode === 'pause') state.status = 'paused';
      if (mode === 'renewed') url = '/b';
      if (mode === 'transient' && attempts > 1) return;
      throw new DOMException('play', mode.startsWith('Not') ? mode : 'AbortError');
    }};
    const env = { useMusicPlayerStore: { getState: () => state }, playInFlightGenRef: { current: null },
      isReconnectingReloadRef: { current: false }, getActiveEl: () => el, setStatus: value => statuses.push(value) };
    const start = new Function(...Object.keys(env), code + '\nreturn startDeckPlayback;')(...Object.values(env));
    start(el, state.generation);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, count, mode);
    assert.deepEqual(statuses, expected, mode);
  }
});

test('a queued pause from the previous source cannot pause the current playing track', () => {
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  const body = src.split('onPause={(e) => {')[1].split('onWaiting={() => {')[0].trim().slice(0, -2);
  const statuses = [];
  const env = { deckId: 'A', activeDeckRef: { current: 'A' }, lockscreenTimerRef: { current: null },
    crossfadingEntryIdRef: {}, isHandingOffRef: {}, isReconnectingReloadRef: { current: false },
    earlyEndedGenRef: { current: -1 }, playInFlightGenRef: { current: null }, reconnectControllerRef: { current: null }, isIosWebKit: () => false,
    useMusicPlayerStore: { getState: () => ({ status: 'playing', generation: 1 }) },
    isDeckEventForActiveGeneration: () => true, clearWaitTimers() {}, flushPendingListeningEvents() {},
    persistSessionSnapshot() {}, setStatus: status => statuses.push(status) };
  const pause = new Function(...Object.keys(env), 'e', body).bind(null, ...Object.values(env));
  pause({ currentTarget: { paused: false } });
  pause({ currentTarget: { paused: true, error: {} } });
  assert.deepEqual(statuses, []);
  pause({ currentTarget: { paused: true } });
  assert.deepEqual(statuses, ['paused']);
});

test('pending tap follows the last selected occurrence, never a new generation or a pause', () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const code = ts.transpileModule(readSrc('hooks/usePendingTrackPlay.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  let state = { generation: 1, status: 'buffering' };
  let transportChanged;
  const refs = [];
  let index = 0;
  const actions = [];
  const mod = {};
  new Function('exports', 'require', code)(mod, () => ({
    useRef(initial) { const id = index++; return refs[id] ??= { current: initial }; },
    useState(initial) {
      const id = index++;
      const ref = refs[id] ??= { current: initial };
      return [ref.current, value => { ref.current = value; }];
    },
    useEffect(fn) { fn(); },
    useContentSafetyStore: () => false,
    useMusicPlayerStore: { getState: () => state, subscribe(fn) { transportChanged = fn; } },
  }));
  const pending = ['A', 'B'].map(id => ({ entryId: 'local' + id, catalogEntryId: id,
    song: { unavailable_reason: 'audio_pending', available: false } }));
  const available = pending.map(row => ({ ...row, song: { available: true } }));
  const render = (rows, route = 'playlist') => {
    index = 0;
    const result = mod.usePendingTrackPlay(rows, route, false, false);
    result.play.current = row => actions.push(row.entryId);
    return result;
  };
  const reader = { prioritize(id, selected) { assert.equal(selected, true); actions.push(id); } };
  const original = render(pending);
  original.defer(pending[0], reader);
  original.defer(pending[1], reader);
  state.status = 'playing';
  render(available);
  assert.deepEqual(actions, ['A', 'B', 'localB']);
  render(pending).defer(pending[0], reader);
  state.generation++;
  render(available);
  render(pending).defer(pending[1], reader);
  state.status = 'paused';
  render(available);
  render(pending).defer(pending[0], reader);
  render(available, 'other');
  assert.deepEqual(actions, ['A', 'B', 'localB', 'A', 'B', 'A']);
  state.status = 'playing';
  render(pending).defer(pending[1], reader);
  assert.equal(render(pending).waitingId, 'localB');
  transportChanged({ ...state, status: 'paused' });
  transportChanged(state);
  assert.equal(render(available).waitingId, null);
  render(pending).defer(pending[0], reader);
  render(pending).defer(pending[0], reader);
  assert.equal(render(available).waitingId, null);
  assert.deepEqual(actions.slice(6), ['B', 'A']);
});

function loadMusicAudioGraph() {
  const src = readSrc('services/musicAudioGraph.ts');
  const tsPath = path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript');
  if (fs.existsSync(tsPath)) {
    const ts = require(tsPath);
    const transpiled = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    });
    const mod = { exports: {} };
    new Function('exports', 'require', 'module', transpiled.outputText)(mod.exports, require, mod);
    return mod.exports;
  }
  // Pure-Node fallback: extract and evaluate `needsWebAudioDsp` & `isIosWebKit` directly
  const fnMatch = src.match(/export function needsWebAudioDsp\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'needsWebAudioDsp must be exported in musicAudioGraph.ts');
  const jsFn = fnMatch[0]
    .replace(/^export function /, 'function ')
    .replace(/:\s*AudioGraphPreferences/g, '')
    .replace(/:\s*number/g, '')
    .replace(/:\s*boolean/g, '');
  const mod = { exports: {} };
  new Function('exports', `${jsFn}\nexports.needsWebAudioDsp = needsWebAudioDsp;`)(mod.exports);
  return mod.exports;
}

test('1. needsWebAudioDsp ignores crossfadeSeconds and immersiveSpectrum on iOS WebKit', () => {
  const { needsWebAudioDsp } = loadMusicAudioGraph();
  const neutralPrefs = {
    eqEnabled: false,
    eqBands: [0, 0, 0, 0, 0],
    monoAudio: false,
    balance: 0,
    loudnessMode: 'off',
  };

  // Non-iOS (default and explicit false) activates Web Audio for crossfade and immersiveSpectrum
  assert.equal(needsWebAudioDsp(neutralPrefs, 4, false), true);
  assert.equal(needsWebAudioDsp(neutralPrefs, 0, true), true);
  assert.equal(needsWebAudioDsp(neutralPrefs, 4, true, false), true);

  // iOS (isIos = true) ignores crossfadeSeconds and immersiveSpectrum
  assert.equal(needsWebAudioDsp(neutralPrefs, 4, false, true), false);
  assert.equal(needsWebAudioDsp(neutralPrefs, 0, true, true), false);
  assert.equal(needsWebAudioDsp(neutralPrefs, 6, true, true), false);

  // iOS still enables Web Audio when explicit active DSP is turned on
  assert.equal(
    needsWebAudioDsp({ ...neutralPrefs, eqEnabled: true, eqBands: [3, 0, 0, 0, 0] }, 4, true, true),
    true,
  );
  assert.equal(needsWebAudioDsp({ ...neutralPrefs, monoAudio: true }, 0, false, true), true);
  assert.equal(needsWebAudioDsp({ ...neutralPrefs, balance: 0.25 }, 0, false, true), true);
  assert.equal(needsWebAudioDsp({ ...neutralPrefs, loudnessMode: 'normal' }, 0, false, true), true);
});

test('2. App.tsx mounts MusicAudioEngine once in a stable root slot without legacy OfflineLocalShell', () => {
  const appSrc = readSrc('App.tsx');

  // App root renders MusicAudioEngine in a stable Fragment slot next to AppShell
  assert.match(appSrc, /export const App:\s*React\.FC\s*=\s*\(\)\s*=>/);
  assert.match(appSrc, /const AppShell:\s*React\.FC<AppShellProps>/);
  assert.ok(appSrc.includes('canReadOfflineMusic'), 'App.tsx must read canReadOfflineMusic()');
  assert.ok(appSrc.includes('musicAccessChanged'), 'App.tsx must subscribe to imagex:music-access-changed');
  assert.ok(
    appSrc.includes("bootSurface === 'offline' && offlineAuthorized && offlineMusicAllowed"),
    'App.tsx must preserve Safe Mode cold-boot gate on canMountAudioEngine',
  );
  assert.ok(
    appSrc.includes('{canMountAudioEngine && <MusicAudioEngine localOnly={!safetyHydrated} />}'),
    'App.tsx must mount MusicAudioEngine in stable root slot with localOnly={!safetyHydrated}',
  );

  // MusicAudioEngine must appear only once as a JSX tag in App.tsx (not inside AppShell)
  const appEngineTags = appSrc.match(/<MusicAudioEngine\b/g) || [];
  assert.equal(appEngineTags.length, 1, 'App.tsx must render <MusicAudioEngine> in exactly one stable root slot');
  assert.ok(!appSrc.includes('OfflineLocalShell'), 'App.tsx must not mount legacy OfflineLocalShell');
});

test('3. MusicAudioEngine protects iOS playback: DSP check, localOnly ref, MediaSession, preload, imperative src, deferred IDB writes', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');

  // Passes isIosWebKit() into needsWebAudioDsp
  assert.match(engineSrc, /const ios = isIosWebKit\(\);[\s\S]*?needsWebAudioDsp\([\s\S]*?ios,?\s*\)/);

  // Imperative src assignment: no src={src || undefined} on <audio>, preserves renderDeck('A'/'B')
  assert.ok(!engineSrc.includes('src={src || undefined}'), '<audio> JSX must not bind src={src || undefined}');
  assert.ok(engineSrc.includes("renderDeck('A', deckASrc)"));
  assert.ok(engineSrc.includes("renderDeck('B', deckBSrc)"));
  assert.ok(engineSrc.includes("el.getAttribute('src') !== url"), 'setDeckElementSrc must guard against redundant src writes');

  // preload="auto" when active playbackSource is offline_blob
  assert.ok(
    engineSrc.includes("preload={deckId === activeDeckRef.current && playbackSource === 'offline_blob' ? 'auto' : 'metadata'}"),
    'Active offline_blob deck must use preload="auto"',
  );

  // MediaSession keeps isPlaying true during resolving and buffering
  assert.ok(
    engineSrc.includes("isPlaying: status === 'playing' || status === 'resolving' || status === 'buffering'"),
    'useMusicMediaSession must keep isPlaying true during resolving and buffering',
  );

  // localOnly via ref in effect #6 (removed from effect #6 deps) + lightweight remote_stream transition guard
  assert.ok(engineSrc.includes('localOnlyRef.current = localOnly;'));
  assert.ok(
    engineSrc.includes('}, [currentEntry?.entry_id, generation, safeModeEnabled, onlineRecoveryNonce]);'),
    'Effect #6 must not re-run on localOnly/offlineModeManual changes (only via onlineRecoveryNonce when needed)',
  );
  assert.ok(
    engineSrc.includes("if (ps.currentEntry && ps.errorCode === 'offline_unavailable' && !activeSrc)") &&
      engineSrc.includes('setOnlineRecoveryNonce((n) => n + 1);'),
    'Effect #6c must trigger onlineRecoveryNonce when returning online on an offline_unavailable track without activeSrc',
  );
  assert.ok(
    engineSrc.includes("if (!ps.currentEntry || ps.playbackSource !== 'remote_stream') return;"),
    'Lightweight offline transition effect must only interrupt remote_stream tracks',
  );

  // Deferred IDB writes while document.visibilityState === 'hidden'
  assert.ok(engineSrc.includes("document.visibilityState === 'hidden'"));
  assert.ok(engineSrc.includes('pendingListeningEventsRef'));
  assert.ok(engineSrc.includes("document.addEventListener('visibilitychange'"));
  assert.ok(engineSrc.includes("window.addEventListener('pagehide'"));
  assert.ok(
    engineSrc.includes('!isDocumentHidden() &&\n          now - lastCheckpointAtRef.current >= 15_000'),
    '15s IDB checkpoint must be skipped when document is hidden',
  );
});

test('4. onPause guards ended/handoff and handles playing + buffering transitions', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  const pauseStart = engineSrc.indexOf('onPause={(e) => {');
  const pauseEnd = engineSrc.indexOf('onWaiting={() => {', pauseStart);
  assert.ok(pauseStart > 0 && pauseEnd > pauseStart);
  const pauseBlock = engineSrc.slice(pauseStart, pauseEnd);

  assert.ok(
    pauseBlock.includes('if (e.currentTarget.ended || isHandingOffRef.current || isReconnectingReloadRef.current) return;'),
    'onPause must ignore ended, handoff and reconnect-reload transitions',
  );
  assert.ok(
    pauseBlock.includes("if (curStatus === 'playing' || curStatus === 'buffering')"),
    'onPause must treat both playing and buffering as real transitions to paused',
  );
  assert.ok(pauseBlock.includes('flushPendingListeningEvents();'), 'onPause must flush pending listening events');
});

test('5. onEnded performs strict synchronous offline blob: handoff with ref resets and expectedGen', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  const endedStart = engineSrc.indexOf('const handleDeckEnded = (deckId: DeckId) => {');
  const endedEnd = engineSrc.indexOf('const renderDeck =', endedStart);
  assert.ok(endedStart > 0 && endedEnd > endedStart);
  const endedBlock = engineSrc.slice(endedStart, endedEnd);

  const idxHandingOff = endedBlock.indexOf('isHandingOffRef.current = true;');
  const idxResetTime = endedBlock.indexOf('publishPlaybackTime(0);');
  const idxSetSrc = endedBlock.indexOf('setDeckElementSrc(activeEl, preloaded.url);');
  const idxNextTrack = endedBlock.indexOf('const advanced = nextTrack(true);');
  const idxHandedOffId = endedBlock.indexOf('handedOffEntryIdRef.current = advanced?.entry_id ?? nextEntry.entry_id;');
  const idxExpectedGen = endedBlock.indexOf('const expectedGen = useMusicPlayerStore.getState().generation;');
  const idxPlayInFlight = endedBlock.indexOf('playInFlightGenRef.current = expectedGen;');
  const idxPlayCall = endedBlock.indexOf('activeEl.play()');

  assert.ok(idxHandingOff > 0, 'onEnded must set isHandingOffRef.current = true');
  assert.ok(idxHandingOff < idxSetSrc, 'isHandingOffRef must be set BEFORE mutating activeEl.src');
  assert.ok(
    endedBlock.includes('clearStandby();'),
    'Single-deck onEnded handoff must call clearStandby() to avoid leaving an idle blob: on the standby deck',
  );
  assert.ok(idxResetTime > idxHandingOff && idxResetTime < idxSetSrc, 'Refs/time must reset before src mutation');
  assert.ok(endedBlock.includes('audibleSecondsRef.current = 0;'));
  assert.ok(endedBlock.includes('lastTimeTickRef.current = 0;'));
  assert.ok(endedBlock.includes('completedEntryRef.current = null;'));
  assert.ok(endedBlock.includes('refreshedForGenRef.current = -1;'));
  assert.ok(endedBlock.includes('preResolvedNextIdRef.current = null;'));
  assert.ok(idxSetSrc < idxNextTrack, 'nextTrack(true) must run after src swap');
  assert.ok(idxNextTrack < idxHandedOffId, 'handedOffEntryIdRef must use advanced?.entry_id from nextTrack(true)');
  assert.ok(idxHandedOffId < idxExpectedGen, 'expectedGen must be read right after setting handedOffEntryIdRef');
  assert.ok(idxExpectedGen < idxPlayInFlight && idxPlayInFlight < idxPlayCall, 'playInFlightGenRef must be set before activeEl.play()');

  // onLoadedMetadata must read resumePositionSec from getState(), not closure
  const metaStart = engineSrc.indexOf('onLoadedMetadata={(e) => {');
  const metaEnd = engineSrc.indexOf('onPlaying={() => {', metaStart);
  const metaBlock = engineSrc.slice(metaStart, metaEnd);
  assert.ok(metaBlock.includes('const ps = useMusicPlayerStore.getState();'));
  assert.ok(metaBlock.includes('ps.resumePositionSec'));
  assert.ok(metaBlock.includes('tryApplyPendingSeek(el, ps.generation)'));
  assert.ok(metaBlock.includes('useMusicPlayerStore.setState({ resumePositionSec: 0 })'));

  const helperStart = engineSrc.indexOf('const tryApplyPendingSeek =');
  const helperEnd = engineSrc.indexOf('const renderDeck =', helperStart);
  const helperBlock = engineSrc.slice(helperStart, helperEnd);
  assert.ok(helperBlock.includes('canSeekElementTo(el, recoverySeek.timeSec, isIosWebKit())'));
  assert.ok(helperBlock.includes('recoverySeek.generation !== gen'));
  assert.ok(helperBlock.includes('canSeekElementTo(el, recoverySeek.timeSec, isIosWebKit())'));

  // CoreMedia sliding-window buffering guard: onStalled and stall watchdog must ignore healthy advancing streams
  const stalledStart = engineSrc.indexOf('onStalled={(e) => {');
  const stalledEnd = engineSrc.indexOf('onPause={(e) => {', stalledStart);
  const stalledBlock = engineSrc.slice(stalledStart, stalledEnd);
  assert.ok(stalledBlock.includes('readBufferedAheadSec(el) >= 3'));
  assert.ok(stalledBlock.includes('el.readyState < 2 ? RESOLVING_WATCHDOG_MS : STALL_WATCHDOG_MS'));
  assert.ok(!stalledBlock.includes('Math.min(STALL_WATCHDOG_MS, 5_000)'));
  assert.ok(engineSrc.includes('readBufferedAheadSec(activeEl) >= 3'));
});

test('5b. armStallWatchdog extends gracefully up to 30s on recent network progress and reconnects when truly silent', () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const src = readSrc('components/music/player/MusicAudioEngine.tsx');
  const start = src.indexOf('  const armStallWatchdog =');
  const end = src.indexOf('  executeRemoteReconnectRef.current =', start);
  const code = ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;

  let fakeNow = 1000;
  const origNow = Date.now;
  Date.now = () => fakeNow;
  try {
    const timers = [];
    const retries = [];
    const state = { generation: 1, status: 'resolving', playbackSource: 'remote_stream', connectMode: 'local', stalledSince: null };
    const el = { paused: false, ended: false, readyState: 0, currentTime: 0, buffered: { length: 0 } };
    const stallTimerRef = { current: null };
    const watchdogSnapshotRef = { current: null };
    const lastNetworkProgressAtRef = { current: { gen: 1, at: 1000 } };
    const watchdogArmedAtRef = { current: 0 };
    const env = {
      stallTimerRef,
      watchdogSnapshotRef,
      lastNetworkProgressAtRef,
      watchdogArmedAtRef,
      loadedDeckGenRef: { current: 1 },
      activeDeckRef: { current: 'A' },
      activeCacheUrlRef: { current: null },
      localOnlyRef: { current: false },
      getDeckEl: () => el,
      readMaxBufferedEndSec: (e) => (e.buffered.length > 0 ? e.buffered.end(0) : 0),
      readBufferedAheadSec: () => 0,
      useMusicPlayerStore: { getState: () => state },
      useMusicPreferencesStore: { getState: () => ({ offlineModeManual: false }) },
      useContentSafetyStore: { getState: () => ({}) },
      selectIsMusicLockedForAudio: () => false,
      getEffectiveTrackDurationSec: () => 200,
      isNearTrackEnd: () => false,
      completeTrackAtEof() {},
      setStatus() {},
      setStalledSince(v) { state.stalledSince = v; },
      getReconnectController: () => ({
        attempt: 0,
        scheduleRetry: (gen, reason) => retries.push({ gen, reason, at: fakeNow }),
      }),
      window: {
        setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
        clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
      },
      STALL_WATCHDOG_MS: 10000,
    };
    const armStallWatchdog = new Function(...Object.keys(env), `${code}; return armStallWatchdog;`)(...Object.values(env));

    // Start resolving at t=1000; bytes keep arriving every ~5s
    armStallWatchdog(1, 12000);
    assert.equal(timers[0].ms, 12000);

    fakeNow = 13000; // 12s elapsed; recent progress at 9000 (4s ago < 8s)
    lastNetworkProgressAtRef.current = { gen: 1, at: 9000 };
    timers[0].fn();
    assert.equal(retries.length, 0, 'must extend when network progress is recent');
    assert.equal(timers[1].ms, 8000);

    fakeNow = 21000; // 20s elapsed; recent progress at 17000 (4s ago)
    lastNetworkProgressAtRef.current = { gen: 1, at: 17000 };
    timers[1].fn();
    assert.equal(retries.length, 0, 'must keep extending under 30s total cap');

    fakeNow = 32000; // 31s elapsed (> 30s cap); must now reconnect even with recent progress
    lastNetworkProgressAtRef.current = { gen: 1, at: 30000 };
    timers[2].fn();
    assert.equal(retries.length, 1, 'must stop extending past 30s cap');
    assert.equal(retries[0].reason, 'stall');

    // Silent stream with zero progress since start must reconnect at initial timeout
    retries.length = 0;
    watchdogArmedAtRef.current = 0;
    fakeNow = 50000;
    lastNetworkProgressAtRef.current = { gen: -1, at: 0 };
    armStallWatchdog(1, 12000);
    fakeNow = 62000;
    timers[timers.length - 1].fn();
    assert.equal(retries.length, 1, 'silent stream must reconnect at 12s');
  } finally {
    Date.now = origNow;
  }
});

test('6. handleDeckError enforces spurious-src guard, offline remote block, 1-retry limit and generation-scoped seek', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  const errStart = engineSrc.indexOf('const handleDeckError = async (deckId: DeckId) => {');
  const errEnd = engineSrc.indexOf('const renderDeck =', errStart);
  assert.ok(errStart > 0 && errEnd > errStart);
  const errBlock = engineSrc.slice(errStart, errEnd);

  assert.ok(errBlock.includes("if (!el || !el.getAttribute('src')) return;"), 'Must ignore spurious error when src attribute is absent');
  assert.ok(errBlock.includes('const ps = useMusicPlayerStore.getState();'), 'Must read store state imperatively');
  assert.ok(errBlock.includes("activeSource === 'offline_blob'"), 'Must branch on offline_blob recovery');
  assert.ok(errBlock.includes('if (localBlobRecoveryGenRef.current !== snapGen)'), 'Must cap local blob recovery to 1 attempt per generation');
  assert.ok(errBlock.includes('localBlobRecoveryGenRef.current = snapGen;'));
  assert.ok(
    errBlock.includes('{ generation: snapGen, timeSec: savedTime }'),
    'pendingRecoverySeekRef must be scoped by generation',
  );
  assert.ok(
    errBlock.includes('!isOfflineContext && !activeCacheUrlRef.current') && errBlock.includes('rc.scheduleRetry(snapGen, \'error\')'),
    'handleDeckError must guard remote reconnect behind !isOfflineContext and !activeCacheUrlRef.current',
  );
  const reconnectStart = engineSrc.indexOf('executeRemoteReconnectRef.current = async');
  const reconnectEnd = engineSrc.indexOf('const preloadNextOnStandby =', reconnectStart);
  const reconnectBlock = engineSrc.slice(reconnectStart, reconnectEnd);
  assert.ok(
    reconnectBlock.includes("ps.playbackSource === 'offline_blob'") &&
      reconnectBlock.includes('localOnlyRef.current') &&
      reconnectBlock.includes('silentRefreshRemoteStream'),
    'executeRemoteReconnectRef must block silentRefreshRemoteStream in offline/offline_blob contexts',
  );
});

test('7. Windows minimized resilience: no rAF in standby preload/crossfade, interval timer & cancelCrossfade before promote', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');

  assert.ok(!engineSrc.includes('requestAnimationFrame'), 'MusicAudioEngine must not rely on requestAnimationFrame');
  assert.ok(!engineSrc.includes('cancelAnimationFrame'), 'MusicAudioEngine must not rely on cancelAnimationFrame');
  assert.ok(engineSrc.includes('window.setInterval(step, CROSSFADE_TICK_MS)'), 'Crossfade must use setInterval');
  assert.ok(engineSrc.includes('window.clearInterval(crossfadeTimerRef.current)'), 'cancelCrossfade must use clearInterval');

  const endedStart = engineSrc.indexOf('const handleDeckEnded = (deckId: DeckId) => {');
  const endedEnd = engineSrc.indexOf('clearWaitTimers();', endedStart);
  const crossfadeEndedGuard = engineSrc.slice(endedStart, endedEnd);
  const idxCancel = crossfadeEndedGuard.indexOf('cancelCrossfade();');
  const idxPromote = crossfadeEndedGuard.indexOf('promoteStandbyToActive(nextEntry);');
  assert.ok(
    idxCancel > 0 && idxPromote > idxCancel,
    'onEnded must call cancelCrossfade() before promoteStandbyToActive(nextEntry) when crossfade is active',
  );
});

test('8. catalog media 410 maps to retryable stream_url_expired (including absolute URLs) while preserving generic 410 non-retryable', async () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const mod = {};
  const code = ts.transpileModule(readSrc('services/musicStreamProbe.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;

  let nextResponse = { ok: false, status: 410, headers: new Map() };
  const fakeWindow = { setTimeout: () => 0, clearTimeout() {}, location: { origin: 'http://localhost:8100' } };
  const fakeFetch = async () => ({
    ok: nextResponse.ok,
    status: nextResponse.status,
    headers: { get: k => nextResponse.headers.get(k) ?? null },
  });
  new Function('exports', 'fetch', 'window', code)(mod, fakeFetch, fakeWindow);

  // Catalog media binding 410 with catalog_cursor_expired -> retryable stream_url_expired
  nextResponse = { ok: false, status: 410, headers: new Map([['X-ImageX-Stream-Error', 'catalog_cursor_expired']]) };
  const r1 = await mod.probeStreamStatus('/api/music/media/catalog/bind_abc123');
  assert.equal(r1.errorCode, 'stream_url_expired');
  assert.equal(mod.NON_RETRYABLE_STREAM_ERRORS.has(r1.errorCode), false);

  // Absolute URL (Android APK / embedded host) must also be probed as catalog media
  assert.equal(mod.isMusicApiUrl('http://192.168.1.10:8100/api/music/media/catalog/bind_abc123'), true);
  nextResponse = { ok: false, status: 410, headers: new Map() };
  const r2 = await mod.probeStreamStatus('http://192.168.1.10:8100/api/music/media/catalog/bind_abc123');
  assert.equal(r2.errorCode, 'stream_url_expired');

  // Explicit non-retryable header on catalog media still blocks retry
  nextResponse = { ok: false, status: 410, headers: new Map([['X-ImageX-Stream-Error', 'stream_track_unavailable']]) };
  const r3 = await mod.probeStreamStatus('/api/music/media/catalog/bind_abc123');
  assert.equal(r3.errorCode, 'stream_track_unavailable');
  assert.equal(mod.NON_RETRYABLE_STREAM_ERRORS.has(r3.errorCode), true);

  // Unknown future error header on catalog media 410 does NOT silently become retryable
  nextResponse = { ok: false, status: 410, headers: new Map([['X-ImageX-Stream-Error', 'future_catalog_forbidden']]) };
  const r3b = await mod.probeStreamStatus('/api/music/media/catalog/bind_abc123');
  assert.equal(r3b.errorCode, 'stream_track_unavailable');
  assert.equal(mod.NON_RETRYABLE_STREAM_ERRORS.has(r3b.errorCode), true);

  // Non-catalog /api/music/stream/{id} 410 stays non-retryable
  nextResponse = { ok: false, status: 410, headers: new Map() };
  const r4 = await mod.probeStreamStatus('/api/music/stream/dQw4w9WgXcQ');
  assert.equal(r4.errorCode, 'stream_track_unavailable');
  assert.equal(mod.NON_RETRYABLE_STREAM_ERRORS.has(r4.errorCode), true);

  // MusicAudioEngine handleDeckError uses isMusicApiUrl (not startsWith)
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  assert.ok(engineSrc.includes('if (isMusicApiUrl(probedSrc))'));
  assert.ok(!engineSrc.includes("if (probedSrc.startsWith('/api/music/'))"));
});

test('9. YouTube IFrame fallback ignores OMV video_id for verified catalogOccurrence entries', () => {
  const ts = require('../frontend-mobile-preview/node_modules/typescript');
  const mod = {};
  const code = ts.transpileModule(readSrc('store/useMusicPlayerStore.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const stub = name => {
    if (name === 'zustand') return { create: init => ({ getState: () => ({}), setState: () => {}, subscribe: () => () => {}, _init: init }) };
    if (name === './useMusicPreferencesStore') return { useMusicPreferencesStore: { subscribe: () => () => {}, getState: () => ({}) } };
    if (name === './useContentSafetyStore') return { useContentSafetyStore: { getState: () => ({}) }, selectIsMusicLockedForAudio: () => false };
    if (name === '../services/musicOfflineDb') return {};
    if (name === '../services/musicPlaybackIdentity') return {};
    if (name === '../services/musicPlaybackResilience') return { MAX_RECONNECT_ATTEMPTS: 4 };
    throw new Error('Unexpected stub: ' + name);
  };
  new Function('exports', 'require', code)(mod, stub);

  const ctx = {
    httpStatus: 503,
    streamError: 'stream_bot_check',
    isOffline: false,
    connectMode: 'local',
    safeModeLocked: false,
    playbackSource: 'remote_stream',
  };
  const verifiedEntry = {
    entry_id: 'e1',
    kind: 'song',
    video_id: 'OMVvideo123',
    ref: { provider: 'youtube_music', kind: 'song', id: 'OMVvideo123' },
    catalogOccurrence: {
      entry_id: 'e1',
      source_id: 'OMVvideo123',
      kind: 'playlist',
      collection_id: 'pl1',
      locale: 'pt-BR',
      market: 'BR',
      position: 1,
      audio: { provider: 'youtube_music', id: 'ATVaudio456', edition_id: null, version: null, duration_ms: 200000 },
    },
  };
  assert.equal(mod.resolveEligibleYouTubeFallbackVideoId(verifiedEntry, ctx), 'ATVaudio456');

  const nonYtVerified = {
    ...verifiedEntry,
    catalogOccurrence: { ...verifiedEntry.catalogOccurrence, audio: { ...verifiedEntry.catalogOccurrence.audio, provider: 'other' } },
  };
  assert.equal(mod.resolveEligibleYouTubeFallbackVideoId(nonYtVerified, ctx), null);

  const nullAudioVerified = {
    ...verifiedEntry,
    catalogOccurrence: { ...verifiedEntry.catalogOccurrence, audio: null },
  };
  assert.equal(mod.resolveEligibleYouTubeFallbackVideoId(nullAudioVerified, ctx), null);

  // Regular non-occurrence song keeps existing behavior
  const plainEntry = { entry_id: 'e2', kind: 'song', video_id: 'OMVvideo123', ref: { provider: 'youtube_music', kind: 'song', id: 'refAudio789' } };
  assert.equal(mod.resolveEligibleYouTubeFallbackVideoId(plainEntry, ctx), 'OMVvideo123');
});
