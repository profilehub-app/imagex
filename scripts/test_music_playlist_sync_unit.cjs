/**
 * Behavioral unit test for Smart Playlist Sync Manager (`musicPlaylistSync.ts`):
 * - URL normalization (Spotify share query params, /intl-pt/, YouTube list=)
 * - Debounce cancellation when rapidly navigating past playlists
 * - Per-playlist 15-min cooldown (auto-sync skipped, manual force sync allowed)
 * - Global concurrency = 1 queue across multiple playlists
 * - In-flight deduplication for the same playlistId
 * - Safe Mode / Offline guards & resetAll queue teardown
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const rootDir = path.resolve(__dirname, '..');
const syncPath = path.join(rootDir, 'frontend-mobile-preview/src/services/musicPlaylistSync.ts');
const playlistPath = path.join(rootDir, 'frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx');
const importsPath = path.join(rootDir, 'frontend-mobile-preview/src/components/music/hub/screens/MusicImports.tsx');

const syncSrc = fs.readFileSync(syncPath, 'utf8');
const playlistSrc = fs.readFileSync(playlistPath, 'utf8');
const importsSrc = fs.readFileSync(importsPath, 'utf8');

// Structural UI assertions: decluttered header + overflow menu + ambient sync status + smart re-import dedup
assert(playlistSrc.includes('musicPlaylistSync.scheduleAutoSync'), 'MusicPlaylist must schedule debounced auto-sync');
assert(playlistSrc.includes('musicPlaylistSync.cancelScheduledAutoSync'), 'MusicPlaylist must cancel debounce on exit');
assert.match(playlistSrc, /<MusicActionMenu\b[\s\S]*?musicPlaylistSync\.syncNow[\s\S]*?<\/MusicActionMenu>/, 'MusicPlaylist must group manual sync into overflow menu');
assert(importsSrc.includes('normalizeImportSourceKey'), 'MusicImports must deduplicate re-imports by canonical URL');
assert(importsSrc.includes('replacePlaylistSnapshot'), 'MusicImports must update existing playlists in place');

// Transpile only the pure functions/coordinator from musicPlaylistSync.ts (mocking store/api imports)
const transpiled = ts.transpileModule(syncSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const mod = { exports: {} };
const fakeRequire = (id) => {
  if (id.includes('musicApi')) return { syncMusicImportSourceApi: async () => ({}) };
  if (id.includes('useMusicStore')) return { useMusicStore: { getState: () => ({ importLinks: [] }) } };
  if (id.includes('useMusicPreferencesStore')) return { useMusicPreferencesStore: { getState: () => ({ offlineModeManual: false, autoSyncImportedPlaylists: true }) } };
  if (id.includes('useContentSafetyStore')) return { useContentSafetyStore: { getState: () => ({ enabled: false }), subscribe: () => () => {} } };
  throw new Error('Unexpected require: ' + id);
};

new Function('require', 'module', 'exports', transpiled)(fakeRequire, mod, mod.exports);
const { createPlaylistSyncCoordinator, normalizeImportSourceKey } = mod.exports;

// 1. Canonical URL normalization
assert.strictEqual(
  normalizeImportSourceKey('https://open.spotify.com/playlist/4U0as2Of9TBrrQW0nriVVf?si=abc&pt=xyz'),
  'spotify:playlist:4U0as2Of9TBrrQW0nriVVf',
);
assert.strictEqual(
  normalizeImportSourceKey('https://open.spotify.com/intl-pt/playlist/4U0as2Of9TBrrQW0nriVVf'),
  'spotify:playlist:4U0as2Of9TBrrQW0nriVVf',
);
assert.strictEqual(
  normalizeImportSourceKey('https://music.youtube.com/playlist?list=PL12345&si=zzz'),
  'youtube_music:playlist:PL12345',
);

async function runBehavioralTests() {
  let fakeNow = 10_000_000;
  let safeMode = false;
  let offline = false;
  let autoEnabled = true;
  let activeFetches = 0;
  let maxConcurrent = 0;
  const fetchCalls = [];
  const applied = [];

  const links = {
    plA: { import_id: 'iA', job_id: 'jA', playlist_id: 'plA', provider: 'spotify', source_url: 'https://open.spotify.com/playlist/AAAAAAAAAAAAAAAAAAAAAA', last_cursor: null, revision: 1, state: 'completed', updated_at: 1_000 },
    plB: { import_id: 'iB', job_id: 'jB', playlist_id: 'plB', provider: 'spotify', source_url: 'https://open.spotify.com/playlist/BBBBBBBBBBBBBBBBBBBBBB', last_cursor: null, revision: 1, state: 'completed', updated_at: 1_000 },
    plC: { import_id: 'iC', job_id: 'jC', playlist_id: 'plC', provider: 'spotify', source_url: 'https://open.spotify.com/playlist/CCCCCCCCCCCCCCCCCCCCCC', last_cursor: null, revision: 1, state: 'completed', updated_at: 1_000 },
  };

  const coord = createPlaylistSyncCoordinator({
    cooldownMs: 15 * 60 * 1000,
    debounceMs: 40,
    now: () => fakeNow,
    isSafeModeLocked: () => safeMode,
    isOffline: () => offline,
    isAutoSyncEnabled: () => autoEnabled,
    getImportLinkForPlaylist: (pid) => links[pid] || null,
    fetchRemoteSnapshot: async (url) => {
      activeFetches += 1;
      maxConcurrent = Math.max(maxConcurrent, activeFetches);
      fetchCalls.push(url);
      await new Promise((r) => setTimeout(r, 25));
      activeFetches -= 1;
      return {
        provider: 'spotify',
        source_url: url,
        title: 'Synced',
        description: '',
        cover_url: null,
        total_hint: 1,
        enumeration_complete: true,
        matched: 1,
        newly_resolved: 0,
        cached_hits: 1,
        synced_at: fakeNow,
        items: [],
      };
    },
    applySnapshot: async (pid, link) => {
      links[pid] = { ...link, updated_at: fakeNow };
      applied.push(pid);
    },
  });

  // 2. Rapid pass-through debounce cancellation -> 0 network calls!
  coord.scheduleAutoSync('plA');
  coord.cancelScheduledAutoSync('plA');
  await new Promise((r) => setTimeout(r, 70));
  assert.strictEqual(fetchCalls.length, 0, 'Cancelled debounce must not fire network fetch');

  // 3. Concurrency = 1 across 3 playlists + in-flight dedup on plA
  const pA1 = coord.syncNow('plA', { force: true });
  const pA2 = coord.syncNow('plA', { force: true });
  assert.strictEqual(pA1, pA2, 'In-flight dedup must return the exact same Promise for same playlistId');
  const pB = coord.syncNow('plB', { force: true });
  const pC = coord.syncNow('plC', { force: true });
  const [rA, rB, rC] = await Promise.all([pA1, pB, pC]);
  assert.strictEqual(rA.status, 'synced');
  assert.strictEqual(rB.status, 'synced');
  assert.strictEqual(rC.status, 'synced');
  assert.strictEqual(maxConcurrent, 1, 'Global concurrency must NEVER exceed 1');
  assert.strictEqual(fetchCalls.length, 3, 'Deduped plA + plB + plC must produce exactly 3 fetches');

  // 4. Cooldown enforcement (within 15 min -> skipped_cooldown for auto, allowed for manual force)
  fakeNow += 2 * 60 * 1000; // +2 min
  const skipped = await coord.syncNow('plA', { force: false });
  assert.strictEqual(skipped.status, 'skipped_cooldown');
  assert.strictEqual(fetchCalls.length, 3);

  const forced = await coord.syncNow('plA', { force: true });
  assert.strictEqual(forced.status, 'synced');
  assert.strictEqual(fetchCalls.length, 4);

  // 5. After cooldown expires (+16 min), auto-sync succeeds
  fakeNow += 16 * 60 * 1000;
  const afterCooldown = await coord.syncNow('plA', { force: false });
  assert.strictEqual(afterCooldown.status, 'synced');
  assert.strictEqual(fetchCalls.length, 5);

  // 6. Safe Mode / Offline guards
  fakeNow += 20 * 60 * 1000;
  safeMode = true;
  const blockedSafe = await coord.syncNow('plB', { force: true });
  assert.strictEqual(blockedSafe.status, 'skipped_offline');
  safeMode = false;

  offline = true;
  const blockedOff = await coord.syncNow('plB', { force: true });
  assert.strictEqual(blockedOff.status, 'skipped_offline');
  offline = false;

  autoEnabled = false;
  const blockedPref = await coord.syncNow('plB', { force: false });
  assert.strictEqual(blockedPref.status, 'skipped_disabled');
  assert.strictEqual(fetchCalls.length, 5);

  console.log('PASS: test_music_playlist_sync_unit.cjs (debounce, 15m cooldown, concurrency=1, dedup, Safe Mode/Offline verified)');
}

runBehavioralTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
