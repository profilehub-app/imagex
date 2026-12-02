/**
 * Unit tests for Stage S4: Music Offline IndexedDB schema, storage quota, and sw.js App Shell bypass rules.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '..');
const swPath = path.join(rootDir, 'frontend-mobile-preview', 'public', 'sw.js');
const dbPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'services', 'musicOfflineDb.ts');
const storePath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'store', 'useMusicStore.ts');

// 1. Verify IndexedDB schema defines all 7 required object stores and database name
const dbSource = fs.readFileSync(dbPath, 'utf8');
assert(dbSource.includes("imagex_music_offline_v1"), 'DB name must be imagex_music_offline_v1');
for (const storeName of [
  'recordings',
  'releases',
  'liked_tracks',
  'user_playlists',
  'offline_index',
  'audio_blobs',
  'cover_blobs',
]) {
  assert(dbSource.includes(`'${storeName}'`), `Missing required IndexedDB store: ${storeName}`);
}

// 2. Verify removeOfflineTrack only deletes offline_index + audio_blobs (preserving likes & playlists)
const removeFnStart = dbSource.indexOf('export async function removeOfflineTrack');
assert(removeFnStart !== -1, 'removeOfflineTrack must exist');
const removeFnBody = dbSource.slice(removeFnStart);
assert(removeFnBody.includes('STORE_NAMES.offline_index'), 'removeOfflineTrack must update offline_index');
assert(removeFnBody.includes('STORE_NAMES.audio_blobs'), 'removeOfflineTrack must delete audio_blobs');
assert(!removeFnBody.includes('STORE_NAMES.liked_tracks'), 'removeOfflineTrack must NOT delete liked_tracks');
assert(!removeFnBody.includes('STORE_NAMES.user_playlists'), 'removeOfflineTrack must NOT delete user_playlists');

// 3. Verify store isolation: zero imports from video player or video playlists
const storeSource = fs.readFileSync(storePath, 'utf8');
assert(!/import[\s\S]*?usePersistentPlayerStore/.test(storeSource), 'useMusicStore must not import video player store');
assert(!/import[\s\S]*?useMiniPlayerStore/.test(storeSource), 'useMusicStore must not import mini player store');
assert(!/import[\s\S]*?AllPlaylistsPanel/.test(storeSource), 'useMusicStore must not import video playlists');

// 4. Execute sw.js helper predicates in an isolated sandbox to verify strict bypass rules
const swSource = fs.readFileSync(swPath, 'utf8');
const listeners = {};
const sandbox = {
  self: {
    location: { origin: 'http://127.0.0.1:8100' },
    addEventListener: (event, fn) => {
      listeners[event] = fn;
    },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
  },
  caches: {
    open: () => Promise.resolve({ match: () => Promise.resolve(null), put: () => Promise.resolve() }),
    keys: () => Promise.resolve([]),
    delete: () => Promise.resolve(true),
  },
  URL,
  Promise,
  Response: { error: () => ({ ok: false }) },
};
vm.createContext(sandbox);
vm.runInContext(swSource, sandbox);

assert(typeof listeners.install === 'function', 'sw.js must register install listener');
assert(typeof listeners.activate === 'function', 'sw.js must register activate listener');
assert(typeof listeners.fetch === 'function', 'sw.js must register fetch listener');
assert(typeof listeners.push === 'function', 'sw.js must preserve Web Push listener');
assert(typeof listeners.notificationclick === 'function', 'sw.js must preserve notificationclick listener');

const shouldBypass = sandbox.shouldBypassCache;
const isStatic = sandbox.isStaticShellAsset;

const makeReq = (url, opts = {}) => ({
  method: opts.method || 'GET',
  url,
  destination: opts.destination || '',
  headers: new Map(Object.entries(opts.headers || {})),
});

// Strict bypass assertions
assert.strictEqual(
  shouldBypass(makeReq('http://127.0.0.1:8100/api/music/catalog'), new URL('http://127.0.0.1:8100/api/music/catalog')),
  true,
  '/api/* MUST bypass SW cache',
);
assert.strictEqual(
  shouldBypass(makeReq('http://127.0.0.1:8100/ws/events'), new URL('http://127.0.0.1:8100/ws/events')),
  true,
  '/ws/* MUST bypass SW cache',
);
assert.strictEqual(
  shouldBypass(
    makeReq('http://127.0.0.1:8100/assets/chunk.js', { headers: { range: 'bytes=0-10' } }),
    new URL('http://127.0.0.1:8100/assets/chunk.js'),
  ),
  true,
  'Range requests MUST bypass SW cache',
);
assert.strictEqual(
  shouldBypass(
    makeReq('http://127.0.0.1:8100/media.mp4', { destination: 'video' }),
    new URL('http://127.0.0.1:8100/media.mp4'),
  ),
  true,
  'Video streams MUST bypass SW cache',
);
assert.strictEqual(
  shouldBypass(
    makeReq('https://external.example.com/assets/app.js'),
    new URL('https://external.example.com/assets/app.js'),
  ),
  true,
  'Cross-origin requests MUST bypass SW cache',
);

// Allowed static App Shell assets
assert.strictEqual(
  shouldBypass(makeReq('http://127.0.0.1:8100/index.html'), new URL('http://127.0.0.1:8100/index.html')),
  false,
);
assert.strictEqual(isStatic(new URL('http://127.0.0.1:8100/index.html')), true);
assert.strictEqual(isStatic(new URL('http://127.0.0.1:8100/assets/index-abc123.js')), true);
assert.strictEqual(isStatic(new URL('http://127.0.0.1:8100/manifest.webmanifest')), true);
assert.strictEqual(isStatic(new URL('http://127.0.0.1:8100/api/music/catalog')), false);

console.log('PASS: test_music_offline_db_unit.cjs (IndexedDB schema, isolation & sw.js bypass verified)');
