/**
 * Unit tests for Phase 4 (U1): Safe Mode synchronous music teardown & hash scrubbing.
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

// 1. safeModeTeardown.ts scrubs music-lab hash and invokes runMusicSafetyTeardown() synchronously before first await
assert.ok(teardownSrc.includes("h.includes('music-lab')"), 'scrubLocationHash must scrub music-lab hash');
const lockIdx = teardownSrc.indexOf('setSafeModeCatalogLocked(true);');
const musicTeardownIdx = teardownSrc.indexOf('runMusicSafetyTeardown();');
const firstAwaitIdx = teardownSrc.indexOf('await ', lockIdx);
assert.ok(lockIdx > 0 && musicTeardownIdx > lockIdx, 'runMusicSafetyTeardown must run right after setSafeModeCatalogLocked(true)');
assert.ok(firstAwaitIdx === -1 || musicTeardownIdx < firstAwaitIdx, 'runMusicSafetyTeardown must run synchronously before first await');

// 2. musicSafetySession.ts locks catalog cache, calls registered cleanups, and wipes RAM state without purging IDB downloads
assert.ok(safetySrc.includes('resetMusicCatalogClientSession(true)'));
assert.ok(safetySrc.includes('resetSensitiveRamState()'));
assert.ok(safetySrc.includes('clearMusicNavigationMemory()'));
assert.ok(!safetySrc.includes('removeOfflineTrack'), 'Safe Mode must NEVER purge deliberate offline downloads');

// 3. MusicAudioEngine registers cleanup in musicSafetySession
assert.ok(audioSrc.includes('registerMusicSafetyCleanup'));

console.log('PASS: test_music_safety_teardown_unit.cjs (synchronous Safe Mode teardown, hash scrub & IDB preservation verified)');
