/**
 * Unit tests for clickable artist links, structured credit resolution,
 * cross-view navigation ordering, Safe Mode gating, and nested-button hygiene.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');

function read(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

function loadTs(relPath, mocks = {}) {
  const fullPath = path.join(SRC, relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;

  const mod = { exports: {} };
  const fakeRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    throw new Error(`Unexpected import "${spec}" in ${relPath}`);
  };
  const fn = new Function('require', 'module', 'exports', 'window', transpiled);
  fn(fakeRequire, mod, mod.exports, mocks.__window);
  return mod.exports;
}

const callOrder = [];
let safeLocked = false;
let currentView = 'gallery';
let nowPlayingOpen = true;
let driveModeOpen = true;
const dispatchedEvents = [];

const fakeWindow = {
  dispatchEvent: (ev) => dispatchedEvents.push(ev.type || ev),
};

const artistLinks = loadTs('services/musicArtistLinks.ts', {
  __window: fakeWindow,
  '../store/useAppStore': {
    useAppStore: {
      getState: () => ({
        currentView,
        navigateToView: (view) => {
          callOrder.push(`navigateToView:${view}`);
          currentView = view;
        },
      }),
    },
  },
  '../store/useContentSafetyStore': {
    selectIsMusicLockedBySafeMode: (s) => s.locked,
    useContentSafetyStore: {
      getState: () => ({ locked: safeLocked }),
    },
  },
  '../store/useMusicPlayerStore': {
    useMusicPlayerStore: {
      getState: () => ({
        nowPlayingOpen,
        driveModeOpen,
        setNowPlayingOpen: (v) => {
          nowPlayingOpen = v;
          callOrder.push(`setNowPlayingOpen:${v}`);
        },
        setDriveModeOpen: (v) => {
          driveModeOpen = v;
          callOrder.push(`setDriveModeOpen:${v}`);
        },
      }),
    },
  },
  './musicNavigation': {
    navigateMusicRoute: (route) => {
      callOrder.push(`navigateMusicRoute:${route.screen}:${route.scope || ''}:${route.id || ''}`);
    },
  },
  './haptics': {
    triggerHaptic: (kind) => callOrder.push(`haptic:${kind}`),
  },
});

// 1. Structured credits preserve names with literal commas & opaque UC... IDs
const commaEntry = {
  entry_id: 'e1',
  kind: 'song',
  ref: { provider: 'youtube_music', kind: 'song', id: 'vid1' },
  recording_id: 'rec:youtube_music:vid1',
  release_id: null,
  title: 'EARFQUAKE',
  version_tag: null,
  artist_display: 'Tyler, The Creator feat. Playboi Carti',
  artists: [{ name: 'Tyler, The Creator', artist: { provider: 'youtube_music', kind: 'artist', id: 'UC_tyler_1234' } }],
  featuring: [{ name: 'Playboi Carti', artist: { provider: 'youtube_music', kind: 'artist', id: 'UC_carti_5678' } }],
  album_title: null,
  art: null,
  duration_ms: 190000,
  explicit: true,
};
const resolvedComma = artistLinks.resolveEntryArtistCredits(commaEntry);
assert.strictEqual(resolvedComma.main.length, 1, 'Structured comma artist name must NOT be split');
assert.strictEqual(resolvedComma.main[0].name, 'Tyler, The Creator');
assert.strictEqual(resolvedComma.main[0].artist.id, 'UC_tyler_1234');
assert.strictEqual(resolvedComma.featuring.length, 1);
assert.strictEqual(resolvedComma.featuring[0].name, 'Playboi Carti');

// 2. Fallback parser handles multi-artist, feat./part., collaborator suffix, and Unknown Artist
const parsedMulti = artistLinks.parseArtistDisplayFallback('Yunk Vino, D Santana, Labbel Rec');
assert.deepStrictEqual(parsedMulti.main.map((c) => c.name), ['Yunk Vino', 'D Santana', 'Labbel Rec']);

const parsedFeat = artistLinks.parseArtistDisplayFallback('Brandão85 part. Che Ecru · João');
assert.deepStrictEqual(parsedFeat.main.map((c) => c.name), ['Brandão85']);
assert.deepStrictEqual(parsedFeat.featuring.map((c) => c.name), ['Che Ecru']);

assert.deepStrictEqual(artistLinks.parseArtistDisplayFallback('Unknown Artist').all, []);
assert.deepStrictEqual(artistLinks.parseArtistDisplayFallback('Artista desconhecido').all, []);
assert.deepStrictEqual(artistLinks.parseArtistDisplayFallback('').all, []);

// 3. Spoken audio (episode/chapter) returns empty navigable credits
assert.deepStrictEqual(
  artistLinks.resolveEntryArtistCredits({ ...commaEntry, kind: 'episode' }).all,
  [],
);
assert.deepStrictEqual(
  artistLinks.resolveEntryArtistCredits({ ...commaEntry, kind: 'chapter' }).all,
  [],
);

// 4. Route builder prioritizes opaque UC..., then unambiguous savedArtists, then credit.name (never slug)
const savedArtists = {
  'youtube_music:UCMatue9999': { artist_key: 'youtube_music:UCMatue9999', name: 'Matuê' },
  'youtube_music:UCDupA1111': { artist_key: 'youtube_music:UCDupA1111', name: 'Dup' },
  'youtube_music:UCDupB2222': { artist_key: 'youtube_music:UCDupB2222', name: 'Dup' },
};
assert.deepStrictEqual(
  artistLinks.buildArtistRouteFromCredit({ name: 'Matuê', artist: { provider: 'youtube_music', kind: 'artist', id: 'matue-slug' } }, { savedArtists }),
  { screen: 'artist', scope: 'remote', provider: 'youtube_music', id: 'UCMatue9999' },
);
assert.deepStrictEqual(
  artistLinks.buildArtistRouteFromCredit({ name: 'Brandão85', artist: { provider: 'youtube_music', kind: 'artist', id: 'brandao85-slug' } }, { savedArtists }),
  { screen: 'artist', scope: 'device', id: 'Brandão85' },
);
assert.deepStrictEqual(
  artistLinks.buildArtistRouteFromCredit({ name: 'Dup', artist: null }, { savedArtists }),
  { screen: 'artist', scope: 'device', id: 'Dup' },
);

// 5. Cross-view navigation blocks under Safe Mode, closes overlays, and calls navigateMusicRoute BEFORE navigateToView
safeLocked = true;
callOrder.length = 0;
assert.strictEqual(artistLinks.navigateToMusicArtist({ name: 'Matuê', artist: null }, { savedArtists }), false);
assert.strictEqual(callOrder.length, 0);

safeLocked = false;
callOrder.length = 0;
dispatchedEvents.length = 0;
nowPlayingOpen = true;
driveModeOpen = true;
currentView = 'gallery';
assert.strictEqual(artistLinks.navigateToMusicArtist({ name: 'Matuê', artist: null }, { savedArtists }), true);
assert.ok(dispatchedEvents.includes('imagex:music-close-immersive-lyrics'));
const routeIdx = callOrder.findIndex((c) => c.startsWith('navigateMusicRoute:artist:remote:UCMatue9999'));
const viewIdx = callOrder.findIndex((c) => c === 'navigateToView:music-lab');
assert.ok(routeIdx >= 0 && viewIdx > routeIdx, `navigateMusicRoute must run BEFORE navigateToView (got: ${callOrder.join(' -> ')})`);

// 6. Static wiring checks across Music Hub & Player
for (const rel of [
  'components/music/player/MusicNowPlaying.tsx',
  'components/music/player/MusicQueue.tsx',
  'components/music/player/MusicPlayerBar.tsx',
  'components/music/player/MusicLyricsView.tsx',
  'components/music/hub/parts/MusicContextPanel.tsx',
  'components/music/hub/parts/MusicTrackList.tsx',
  'components/music/player/NotificationMusicCard.tsx',
  'components/music/player/MusicPopoutMiniPlayer.tsx',
]) {
  assert.ok(read(rel).includes('MusicArtistLinks'), `${rel} must use MusicArtistLinks`);
}
assert.ok(!read('components/music/player/MusicDriveMode.tsx').includes('MusicArtistLinks'), 'MusicDriveMode must stay non-clickable for driving safety');
assert.ok(read('components/music/hub/MusicHubShell.tsx').includes('imagex:music-close-immersive-lyrics'));
assert.ok(read('components/music/hub/MusicHubShell.tsx').includes('MusicArtistPickerSheet'));
assert.ok(read('components/music/hub/screens/MusicArtist.tsx').includes("variant=\"offline\""));
assert.ok(read('components/music/hub/screens/MusicArtist.tsx').includes('searchArtistFallback'));
assert.ok(read('components/music/music-hub.css').includes('.music-artist-link'));

// 7. Ensure Service Worker cache was bumped (v66+)
const sw = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview', 'public', 'sw.js'), 'utf8');
const swMatch = sw.match(/const\s+APP_SHELL_CACHE\s*=\s*'imagex-app-shell-v(\d+)'/);
assert.ok(swMatch && Number(swMatch[1]) >= 66, 'sw.js APP_SHELL_CACHE must be v66+');

// 8. Ensure MusicQueue / MusicNowPlaying / MusicTrackList do NOT wrap MusicArtistLinks inside a <button>
for (const rel of [
  'components/music/player/MusicQueue.tsx',
  'components/music/player/MusicNowPlaying.tsx',
  'components/music/hub/parts/MusicTrackList.tsx',
  'components/music/player/NotificationMusicCard.tsx',
]) {
  const code = read(rel);
  assert.ok(!/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?<MusicArtistLinks/.test(code), `${rel} must never nest <MusicArtistLinks> inside a <button>`);
}

console.log('PASS: test_music_artist_links_unit.cjs (structured credits, fallback parsing, safe cross-view nav, Safe Mode, picker hygiene & SW v66+ verified)');
