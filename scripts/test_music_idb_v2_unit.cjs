/**
 * Unit tests for Phase 3 (C4): IDB v2 schema upgrade, isolation, and preferences store invariants.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const IDB_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicOfflineDb.ts');
const CACHE_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'musicCatalogCache.ts');
const PREFS_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'store', 'useMusicPreferencesStore.ts');
const STORE_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'store', 'useMusicStore.ts');

const idbSrc = fs.readFileSync(IDB_PATH, 'utf8');
const cacheSrc = fs.readFileSync(CACHE_PATH, 'utf8');
const prefsSrc = fs.readFileSync(PREFS_PATH, 'utf8');
const storeSrc = fs.readFileSync(STORE_PATH, 'utf8');

// 1. DB name MUST remain 'imagex_music_offline_v1' while version evolves to 2
assert.ok(idbSrc.includes("export const MUSIC_OFFLINE_DB_NAME = 'imagex_music_offline_v1';"));
assert.match(idbSrc, /export const MUSIC_OFFLINE_DB_VERSION = ([2-9]|\d{2,});/);

// 2. All 11 v2 stores present
const v2Stores = [
  'listening_history',
  'listening_events',
  'last_player_session',
  'saved_albums',
  'saved_artists',
  'playlist_folders',
  'pinned_items',
  'recent_searches',
  'import_links',
  'entity_aliases',
  'recommendation_feedback',
];
for (const store of v2Stores) {
  assert.ok(idbSrc.includes(`${store}: '${store}'`), `Missing v2 store in STORE_NAMES: ${store}`);
  assert.ok(idbSrc.includes(`STORE_NAMES.${store}`), `Missing upgrade handler for v2 store: ${store}`);
}

// 3. Trap §0.2 guard: all new v2 helpers are placed ABOVE removeOfflineTrack
const removeIdx = idbSrc.indexOf('export async function removeOfflineTrack');
assert.ok(removeIdx > 0, 'removeOfflineTrack not found');
const afterRemove = idbSrc.slice(removeIdx);
assert.ok(!afterRemove.includes('liked_tracks'), 'removeOfflineTrack tail must not reference liked_tracks');
assert.ok(!afterRemove.includes('user_playlists'), 'removeOfflineTrack tail must not reference user_playlists');

// 4. Separate transient catalog cache DB with Safe Mode lock & 20-page / 2 MiB caps
assert.ok(cacheSrc.includes("MUSIC_CATALOG_CACHE_DB_NAME = 'imagex_music_catalog_cache_v1'"));
assert.ok(cacheSrc.includes('MAX_CATALOG_CACHE_PAGES = 20'));
assert.ok(cacheSrc.includes('MAX_CATALOG_CACHE_BYTES = 2 * 1024 * 1024'));
assert.ok(cacheSrc.includes('setMusicCatalogCacheSafeModeLocked'));
assert.ok(cacheSrc.includes('clearMusicCatalogCache'));

// 5. Preferences store uses versioned localStorage key & 7 canonical EQ presets
assert.ok(prefsSrc.includes("MUSIC_PREFERENCES_STORAGE_KEY = 'imagex_music_preferences_v1'"));
for (const preset of ['flat', 'bass', 'voice', 'acoustic', 'electronic', 'rock', 'night']) {
  assert.ok(prefsSrc.includes(`${preset}:`), `Missing canonical EQ preset: ${preset}`);
}

// 6. useMusicStore preserves likedTracks and adds resetSensitiveRamState
assert.ok(storeSrc.includes('likedTracks: Record<string, LikedTrackRecord>'));
assert.ok(storeSrc.includes('resetSensitiveRamState:'));

console.log('PASS: test_music_idb_v2_unit.cjs (IDB v2 stores, separate catalog cache, preferences & store invariants verified)');
