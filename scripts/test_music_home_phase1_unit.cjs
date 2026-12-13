/**
 * Gate 3 Algorithmic & Session Proof for Music Hub Phase 1 (P1–P4):
 * - Pure new discovery in R1 (0% overlap with listeningHistory, likedTracks, recordings, offline, playlists, aliases)
 * - Auto-detected regional market without hardcoded 'BR'
 * - Deterministic daily shelf rotation
 * - Home session SWR cache & Safe Mode cleanup
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, deps = {}) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', compiled)(mod.exports, (id) => {
    if (deps[id]) return deps[id];
    throw new Error(`Unexpected dependency ${id} from ${relPath}`);
  });
  return mod.exports;
}

// 1. P3: Zero-overlap pure discovery in musicRecommendations.ts
const recMod = loadTsModule('frontend-mobile-preview/src/services/musicRecommendations.ts');
const { rankMusicRecommendations, normalizeRecommendationTrackKey } = recMod;

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;

function songCand(id, title, artist, opts = {}) {
  const rk = `${opts.provider || 'youtube_music'}:song:${id}`;
  return {
    id,
    refKey: rk,
    kind: 'song',
    song: {
      ref: { provider: opts.provider || 'youtube_music', kind: 'song', id },
      title,
      art: null,
      artists: [{ name: artist, artist: null }],
      featuring: [],
      version_tag: null,
      album: null,
      duration_ms: 200_000,
      explicit: false,
      available: true,
      can_stream: true,
      can_save_offline: true,
      can_export: false,
    },
    artistNames: [artist],
    genres: [opts.genre || 'Pop'],
    releaseId: opts.releaseId || null,
    explicit: false,
    fromLibrary: Boolean(opts.fromLibrary),
    editorialRankIndex: opts.rank ?? 0,
    editorialTotal: 10,
  };
}

const knownIds = new Set([
  'yt_played_1',
  'youtube_music:song:yt_liked_1',
  'yt_playlist_1',
  'yt_offline_1',
]);
const knownFingerprints = new Set([
  normalizeRecommendationTrackKey('Already Played Song', 'Favorite Artist'),
  normalizeRecommendationTrackKey('Café & Sol (Remastered 2024)', 'Artista Favorito'),
]);

const events = [
  {
    event_id: 'e1',
    session_id: 's1',
    local_entity_id: 'rec_1',
    artist_names: ['Favorite Artist', 'Artista Favorito'],
    genres: ['Pop'],
    kind: 'like',
    occurred_at: NOW - DAY,
    played_ms: 0,
    duration_ms: 200_000,
    context: 'home',
  },
];

const candidates = [
  songCand('yt_played_1', 'Hit Played', 'Favorite Artist', { rank: 0 }),
  songCand('yt_liked_1', 'Hit Liked', 'Favorite Artist', { rank: 1 }),
  songCand('yt_playlist_1', 'Playlist Track', 'Favorite Artist', { rank: 2 }),
  songCand('yt_offline_1', 'Offline Track', 'Favorite Artist', { rank: 3 }),
  songCand('rec_lib_1', 'Library Track', 'Favorite Artist', { provider: 'device', fromLibrary: true, rank: 4 }),
  // Different video ID but same normalized title + artist (must still be excluded!)
  songCand('yt_alt_id_99', 'Already Played Song (Official Video)', 'Favorite Artist', { rank: 5 }),
  songCand('yt_alt_id_98', 'Cafe & Sol [Live]', 'Artista Favorito', { rank: 6 }),
  // Genuinely unheard tracks by favorite artist + discovery artists
  songCand('yt_new_1', 'Brand New Track One', 'Favorite Artist', { rank: 7 }),
  songCand('yt_new_2', 'Brand New Track Two', 'Artista Favorito', { rank: 8 }),
  songCand('yt_new_3', 'Fresh Discovery Track', 'Discovery Artist', { rank: 9 }),
];

const strictResult = rankMusicRecommendations(candidates, {
  nowMs: NOW,
  events,
  listenedEntityIds: knownIds,
  knownTrackIds: knownIds,
  knownTrackFingerprints: knownFingerprints,
  excludeKnownTracks: true,
  limit: 12,
});

assert.deepEqual(
  strictResult.map((r) => r.candidate.id),
  ['yt_new_1', 'yt_new_2', 'yt_new_3'],
  'Online Made For You MUST strictly exclude every known track by ID, refKey, fromLibrary, or normalized title::artist',
);

// 2. P4: Auto-detected regional market & daily shelf rotation
const marketMod = loadTsModule('frontend-mobile-preview/src/services/musicMarket.ts');
const { detectDefaultMusicMarket, resolveEffectiveMusicMarket, rotateShelfItemsDaily } = marketMod;

assert.equal(detectDefaultMusicMarket({ languages: ['en-US'], timeZone: 'America/New_York', appLocale: 'en-US' }), 'US');
assert.equal(detectDefaultMusicMarket({ languages: ['pt-BR'], timeZone: 'America/Sao_Paulo', appLocale: 'pt-BR' }), 'BR');
assert.equal(detectDefaultMusicMarket({ languages: ['pt-PT'], timeZone: 'Europe/Lisbon', appLocale: 'pt-BR' }), 'PT');
assert.equal(detectDefaultMusicMarket({ languages: ['en'], timeZone: 'America/Sao_Paulo', appLocale: 'en-US' }), 'BR');
assert.equal(detectDefaultMusicMarket({ languages: ['pt'], timeZone: 'America/Chicago', appLocale: 'pt-BR' }), 'US');
assert.equal(resolveEffectiveMusicMarket('manual', 'JP', { languages: ['en-US'], timeZone: 'America/New_York' }), 'JP');
assert.equal(resolveEffectiveMusicMarket('auto', 'BR', { languages: ['en-US'], timeZone: 'America/New_York' }), 'US');

const sampleShelf = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const day1A = rotateShelfItemsDaily(sampleShelf, 'US:ytm_shelf_1', '2026-12-13');
const day1B = rotateShelfItemsDaily(sampleShelf, 'US:ytm_shelf_1', '2026-12-13');
const day2 = rotateShelfItemsDaily(sampleShelf, 'US:ytm_shelf_1', '2026-12-14');
assert.deepEqual(day1A, day1B, 'Daily rotation must be deterministic within the same day');
assert.equal(day1A.length, sampleShelf.length);
assert.deepEqual([...day1A].sort(), [...sampleShelf].sort(), 'Daily rotation must preserve exact items');
assert.notDeepEqual(day1A, day2, 'Daily rotation must vary across days');

// 3. P2: Home session SWR cache & Safe Mode cleanup
let cleanupFn = null;
const homeSessionMod = loadTsModule('frontend-mobile-preview/src/services/musicHomeSessionCache.ts', {
  './musicSafetyCleanup': { registerMusicSafetyCleanup: (fn) => { cleanupFn = fn; } },
});

homeSessionMod.writeHomeRemoteCache('en-US', 'US', [{ id: 's1', title: 'S1', items: [{}] }], false, 1000);
const snap = homeSessionMod.readHomeSessionCache('en-US', 'US');
assert.ok(snap && snap.remoteShelves.length === 1);
assert.equal(homeSessionMod.isHomeRemoteFresh(snap, 1000 + 60_000), true);
assert.equal(homeSessionMod.isHomeRemoteFresh(snap, 1000 + 11 * 60_000), false);
assert.equal(typeof cleanupFn, 'function', 'musicHomeSessionCache must register Safe Mode cleanup');
cleanupFn();
assert.equal(homeSessionMod.readHomeSessionCache('en-US', 'US'), null, 'Safe Mode cleanup must clear Home RAM cache');

console.log('PASS: test_music_home_phase1_unit.cjs (zero-overlap R1, auto-market detection, daily rotation, Home SWR cache)');
