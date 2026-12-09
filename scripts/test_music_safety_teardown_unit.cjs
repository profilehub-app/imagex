/**
 * Unit tests for Safe Mode conditional music teardown, hash scrubbing,
 * MediaSession preservation, and offline denial marker.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TEARDOWN_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'safeModeTeardown.ts');
const SAFETY_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicSafetySession.ts');
const AUDIO_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'music', 'player', 'MusicAudioEngine.tsx');

const teardownSrc = fs.readFileSync(TEARDOWN_PATH, 'utf8');
const safetySrc = fs.readFileSync(SAFETY_PATH, 'utf8');
const audioSrc = fs.readFileSync(AUDIO_PATH, 'utf8');

// 1. safeModeTeardown.ts computes musicLocked via selectIsMusicLockedBySafeMode and runs conditional teardown synchronously before first await
assert.ok(
  teardownSrc.includes('const musicLocked = selectIsMusicLockedBySafeMode(useContentSafetyStore.getState());'),
  'runSafeModeTeardown must read musicLocked from selectIsMusicLockedBySafeMode',
);
assert.ok(
  teardownSrc.includes("scrubMusicLab && h.includes('music-lab')"),
  'scrubLocationHash must scrub music-lab hash only when scrubMusicLab is true',
);
assert.ok(
  teardownSrc.includes('scrubLocationHash(musicLocked);'),
  'runSafeModeTeardown must pass musicLocked to scrubLocationHash',
);
assert.ok(
  teardownSrc.includes('clearAllMediaSessions(') &&
    teardownSrc.includes('preserveOwnerIds: new Set([MUSIC_MEDIA_SESSION_OWNER_ID])'),
  'runSafeModeTeardown must preserve MUSIC_MEDIA_SESSION_OWNER_ID when music is allowed in Safe Mode',
);
assert.ok(
  teardownSrc.includes('unlockMusicSafetySession();'),
  'runSafeModeRehydrate must call unlockMusicSafetySession()',
);

const lockIdx = teardownSrc.indexOf('setSafeModeCatalogLocked(true);');
const musicTeardownIdx = teardownSrc.indexOf('runMusicSafetyTeardown();');
const firstAwaitIdx = teardownSrc.indexOf('await ', lockIdx);
assert.ok(lockIdx > 0 && musicTeardownIdx > lockIdx, 'conditional runMusicSafetyTeardown must run right after setSafeModeCatalogLocked(true)');
assert.ok(firstAwaitIdx === -1 || musicTeardownIdx < firstAwaitIdx, 'runMusicSafetyTeardown must run synchronously before first await');

// 2. musicSafetySession.ts marks offline access denied (403), locks catalog cache, calls cleanups, and wipes RAM without purging IDB downloads
assert.ok(
  safetySrc.includes('rememberMusicAccess(403)'),
  'runMusicSafetyTeardown must call rememberMusicAccess(403) so strict policy blocks offline reads',
);
assert.ok(safetySrc.includes('resetMusicCatalogClientSession(true)'));
assert.ok(safetySrc.includes('resetSensitiveRamState()'));
assert.ok(safetySrc.includes('clearMusicNavigationMemory()'));
assert.ok(!safetySrc.includes('removeOfflineTrack'), 'Safe Mode must NEVER purge deliberate offline downloads');

// 3. MusicAudioEngine registers cleanup in musicSafetySession
assert.ok(audioSrc.includes('registerMusicSafetyCleanup'));

console.log('PASS: test_music_safety_teardown_unit.cjs (conditional Safe Mode teardown, rememberMusicAccess(403), MediaSession preservation & IDB preservation verified)');
