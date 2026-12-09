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

test('2. App.tsx mounts MusicAudioEngine once in a stable root slot and OfflineLocalShell removes duplicate', () => {
  const appSrc = readSrc('App.tsx');
  const offlineShellSrc = readSrc('components/layout/OfflineLocalShell.tsx');

  // App root renders MusicAudioEngine in a stable Fragment slot next to AppShell
  assert.match(appSrc, /export const App:\s*React\.FC\s*=\s*\(\)\s*=>/);
  assert.match(appSrc, /const AppShell:\s*React\.FC<AppShellProps>/);
  assert.ok(appSrc.includes('canReadOfflineMusic'), 'App.tsx must read canReadOfflineMusic()');
  assert.ok(appSrc.includes('musicAccessChanged'), 'App.tsx must subscribe to imagex:music-access-changed');
  assert.ok(
    appSrc.includes("bootSurface === 'offline' && offlineMusicAllowed"),
    'App.tsx must preserve Safe Mode cold-boot gate on canMountAudioEngine',
  );
  assert.ok(
    appSrc.includes('{canMountAudioEngine && <MusicAudioEngine localOnly={!safetyHydrated} />}'),
    'App.tsx must mount MusicAudioEngine in stable root slot with localOnly={!safetyHydrated}',
  );

  // MusicAudioEngine must appear only once as a JSX tag in App.tsx (not inside AppShell)
  const appEngineTags = appSrc.match(/<MusicAudioEngine\b/g) || [];
  assert.equal(appEngineTags.length, 1, 'App.tsx must render <MusicAudioEngine> in exactly one stable root slot');

  // OfflineLocalShell must not mount MusicAudioEngine, while preserving MusicPlayerBar localOnly
  assert.ok(!offlineShellSrc.includes('<MusicAudioEngine'), 'OfflineLocalShell.tsx must not mount MusicAudioEngine');
  assert.ok(offlineShellSrc.includes('<MusicPlayerBar localOnly />'), 'OfflineLocalShell.tsx must keep MusicPlayerBar localOnly');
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
    pauseBlock.includes('if (e.currentTarget.ended || isHandingOffRef.current) return;'),
    'onPause must ignore ended and handoff transitions',
  );
  assert.ok(
    pauseBlock.includes("if (curStatus === 'playing' || curStatus === 'buffering')"),
    'onPause must treat both playing and buffering as real transitions to paused',
  );
  assert.ok(pauseBlock.includes('flushPendingListeningEvents();'), 'onPause must flush pending listening events');
});

test('5. onEnded performs strict synchronous offline blob: handoff with ref resets and expectedGen', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');
  const endedStart = engineSrc.indexOf('onEnded={() => {');
  const endedEnd = engineSrc.indexOf('onError={() =>', endedStart);
  assert.ok(endedStart > 0 && endedEnd > endedStart);
  const endedBlock = engineSrc.slice(endedStart, endedEnd);

  const idxHandingOff = endedBlock.indexOf('isHandingOffRef.current = true;');
  const idxResetTime = endedBlock.indexOf('publishPlaybackTime(0);');
  const idxSetSrc = endedBlock.indexOf('setDeckElementSrc(activeEl, preloaded.url);');
  const idxHandedOffId = endedBlock.indexOf('handedOffEntryIdRef.current = nextEntry.entry_id;');
  const idxNextTrack = endedBlock.indexOf('nextTrack(true);');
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
  assert.ok(idxSetSrc < idxHandedOffId, 'handedOffEntryIdRef must be set after src swap');
  assert.ok(idxHandedOffId < idxNextTrack, 'handedOffEntryIdRef must be set before nextTrack(true)');
  assert.ok(idxNextTrack < idxExpectedGen, 'expectedGen must be read right after nextTrack(true)');
  assert.ok(idxExpectedGen < idxPlayInFlight && idxPlayInFlight < idxPlayCall, 'playInFlightGenRef must be set before activeEl.play()');

  // onLoadedMetadata must read resumePositionSec from getState(), not closure
  const metaStart = engineSrc.indexOf('onLoadedMetadata={(e) => {');
  const metaEnd = engineSrc.indexOf('onPlaying={() => {', metaStart);
  const metaBlock = engineSrc.slice(metaStart, metaEnd);
  assert.ok(metaBlock.includes('const ps = useMusicPlayerStore.getState();'));
  assert.ok(metaBlock.includes('ps.resumePositionSec'));
  assert.ok(metaBlock.includes('recoverySeek.generation === ps.generation'));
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
    errBlock.includes('!isOfflineContext &&') && errBlock.includes('silentRefreshRemoteStream'),
    'silentRefreshRemoteStream must be blocked in offline/offline_blob contexts',
  );
});

test('7. Windows minimized resilience: no rAF in standby preload/crossfade, interval timer & cancelCrossfade before promote', () => {
  const engineSrc = readSrc('components/music/player/MusicAudioEngine.tsx');

  assert.ok(!engineSrc.includes('requestAnimationFrame'), 'MusicAudioEngine must not rely on requestAnimationFrame');
  assert.ok(!engineSrc.includes('cancelAnimationFrame'), 'MusicAudioEngine must not rely on cancelAnimationFrame');
  assert.ok(engineSrc.includes('window.setInterval(step, CROSSFADE_TICK_MS)'), 'Crossfade must use setInterval');
  assert.ok(engineSrc.includes('window.clearInterval(crossfadeTimerRef.current)'), 'cancelCrossfade must use clearInterval');

  const endedStart = engineSrc.indexOf('onEnded={() => {');
  const endedEnd = engineSrc.indexOf('clearWaitTimers();', endedStart);
  const crossfadeEndedGuard = engineSrc.slice(endedStart, endedEnd);
  const idxCancel = crossfadeEndedGuard.indexOf('cancelCrossfade();');
  const idxPromote = crossfadeEndedGuard.indexOf('promoteStandbyToActive(nextEntry);');
  assert.ok(
    idxCancel > 0 && idxPromote > idxCancel,
    'onEnded must call cancelCrossfade() before promoteStandbyToActive(nextEntry) when crossfade is active',
  );
});
