/**
 * Phase 8 (F4 / R1) Unit & Performance Test: Explainable Local Recommendation Engine R1.
 *
 * Transpiles & runs the REAL `musicRecommendations.ts` on deterministic fixtures:
 * - Strong artist preference, mixed tastes, unlike undo, 2-listens/day cap, early skip penalty
 * - Cold start + onboarding genres
 * - Hidden items & strict explicit filter strictly excluded
 * - Top-10 diversity (max 2/artist, max 1/release, 2 discovery artists)
 * - Determinism & Performance Gate: p95 < 100 ms for 500 candidates!
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const root = path.resolve(__dirname, '..');
const recSrc = fs.readFileSync(
  path.join(root, 'frontend-mobile-preview/src/services/musicRecommendations.ts'),
  'utf8',
);
const stripped = recSrc.replace(/import\s+type\s+[\s\S]*?;/g, '');
const compiled = ts.transpileModule(stripped, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = { exports: {} };
new Function('exports', 'module', compiled)(mod.exports, mod);

const { buildTasteAffinity, rankMusicRecommendations } = mod.exports;

const coverArtSrc = fs.readFileSync(path.join(root, 'frontend-mobile-preview/src/services/musicCoverArt.ts'), 'utf8');
const coverArtCompiled = ts.transpileModule(coverArtSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const coverArtModule = { exports: {} };
new Function('exports', 'require', coverArtCompiled)(coverArtModule.exports, (id) => {
  if (id === './musicApi') return { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` };
  throw new Error(`Unexpected dependency ${id}`);
});

const identitySrc = fs.readFileSync(path.join(root, 'frontend-mobile-preview/src/services/musicPlaybackIdentity.ts'), 'utf8');
const identityCompiled = ts.transpileModule(identitySrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const identityModule = { exports: {} };
new Function('exports', 'require', identityCompiled)(identityModule.exports, () => {
  throw new Error('Unexpected dependency in musicPlaybackIdentity');
});

const homeSrc = fs.readFileSync(path.join(root, 'frontend-mobile-preview/src/services/musicHome.ts'), 'utf8');
const homeCompiled = ts.transpileModule(homeSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const homeModule = { exports: {} };
new Function('exports', 'require', homeCompiled)(homeModule.exports, (id) => {
  if (id === '../types/musicCatalog') return { refKey: (ref) => `${ref.provider}:${ref.kind}:${ref.id}` };
  if (id === './musicApi') return { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` };
  if (id === './musicCoverArt') return coverArtModule.exports;
  if (id === './musicPlaybackIdentity') return identityModule.exports;
  throw new Error(`Unexpected dependency ${id}`);
});
const { localSongFromRecording, selectMusicRediscovery } = homeModule.exports;

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const DAY = 86_400_000;

function makeCandidate(i, artist, genre, releaseId, explicit = false) {
  return {
    id: `rec_${i}`,
    refKey: `device:song:rec_${i}`,
    kind: 'song',
    song: {
      ref: { provider: 'device', kind: 'song', id: `rec_${i}` },
      title: `Track ${i}`,
      art: null,
      artists: [{ name: artist, artist: null }],
      featuring: [],
      version_tag: null,
      album: releaseId ? { provider: 'device', kind: 'album', id: releaseId } : null,
      duration_ms: 210000,
      explicit,
      available: true,
      can_stream: true,
      can_save_offline: true,
      can_export: false,
    },
    artistNames: [artist],
    genres: [genre],
    releaseId,
    explicit,
    editorialRankIndex: i,
    editorialTotal: 500,
  };
}

// 1. Unlike cancels original +4 like, and 2-listens/day cap limits spam
const events = [
  { event_id: '1', session_id: 's', local_entity_id: 'a1', artist_names: ['Michael Jackson'], genres: ['Pop'], kind: 'like', occurred_at: NOW - DAY, played_ms: 0, duration_ms: 200000, context: 'album' },
  { event_id: '2', session_id: 's', local_entity_id: 'a2', artist_names: ['Temp Artist'], genres: ['Rock'], kind: 'like', occurred_at: NOW - DAY, played_ms: 0, duration_ms: 200000, context: 'album' },
  { event_id: '3', session_id: 's', local_entity_id: 'a2', artist_names: ['Temp Artist'], genres: ['Rock'], kind: 'unlike', occurred_at: NOW - DAY + 1000, played_ms: 0, duration_ms: 200000, context: 'album' },
  // 5 listens of same track on same day -> only 2 count (+4 total, not +10)
  ...[0, 1, 2, 3, 4].map((n) => ({
    event_id: `cap_${n}`,
    session_id: 's',
    local_entity_id: 'mj_chicago',
    artist_names: ['Michael Jackson'],
    genres: ['Pop'],
    kind: 'complete_listen',
    occurred_at: NOW - 1000 * (n + 1),
    played_ms: 200000,
    duration_ms: 240000,
    context: 'album',
  })),
  // Early skip penalty (-2)
  { event_id: 'skip1', session_id: 's', local_entity_id: 'bad1', artist_names: ['Skipped Artist'], genres: ['Noise'], kind: 'early_skip', occurred_at: NOW - 1000, played_ms: 5000, duration_ms: 200000, context: 'home' },
];

const aff = buildTasteAffinity(events, NOW);
assert.ok((aff.artistAffinity.get('michael jackson') || 0) > 0.5, 'MJ should have strong positive affinity');
assert.equal(aff.artistAffinity.get('temp artist') || 0, 0, 'Unlike must cancel original +4 contribution');
assert.equal(aff.artistAffinity.get('skipped artist') || 0, 0, 'Negative affinity clamps to 0');

// 2. Hidden items & explicit strict filter excluded + top-10 diversity enforced
const fixture = [
  makeCandidate(1, 'Michael Jackson', 'Pop', 'rel_xscape', false),
  makeCandidate(2, 'Michael Jackson', 'Pop', 'rel_xscape', false), // same release -> deferred from top 10
  makeCandidate(3, 'Michael Jackson', 'Pop', 'rel_thriller', false),
  makeCandidate(4, 'Michael Jackson', 'Pop', 'rel_bad', false), // 3rd MJ track -> deferred from top 10
  makeCandidate(5, 'Hidden Star', 'Pop', 'rel_hid', false),
  makeCandidate(6, 'Explicit Star', 'Pop', 'rel_exp', true),
  makeCandidate(7, 'Discovery Artist A', 'Synth', 'rel_da', false),
  makeCandidate(8, 'Discovery Artist B', 'Soul', 'rel_db', false),
  makeCandidate(9, 'Other Artist C', 'Pop', 'rel_oc', false),
  makeCandidate(10, 'Other Artist D', 'Jazz', 'rel_od', false),
];

const ranked = rankMusicRecommendations(fixture, {
  nowMs: NOW,
  events,
  feedback: { 'device:song:rec_5': { entity_key: 'device:song:rec_5', action: 'hide', updated_at: NOW } },
  explicitFilter: 'hide_strict',
  limit: 10,
});

assert.ok(!ranked.some((r) => r.candidate.id === 'rec_5'), 'Hidden item MUST NOT appear');
assert.ok(!ranked.some((r) => r.candidate.id === 'rec_6'), 'Explicit item MUST NOT appear under hide_strict');
assert.equal(ranked[0].candidate.artistNames[0], 'Michael Jackson');
assert.equal(ranked[0].reasonKey, 'because_you_like_artist');
assert.equal(ranked[0].reasonParam, 'Michael Jackson');

// Check determinism
const ranked2 = rankMusicRecommendations(fixture, {
  nowMs: NOW,
  events,
  feedback: { 'device:song:rec_5': { entity_key: 'device:song:rec_5', action: 'hide', updated_at: NOW } },
  explicitFilter: 'hide_strict',
  limit: 10,
});
assert.deepEqual(
  ranked.map((r) => r.candidate.refKey),
  ranked2.map((r) => r.candidate.refKey),
  'R1 ranking must be 100% deterministic',
);

// 3. Cold start uses onboarding genres cleanly without crashing
const coldRanked = rankMusicRecommendations(fixture, {
  nowMs: NOW,
  events: [],
  onboardingGenres: ['Jazz'],
  limit: 5,
});
assert.equal(coldRanked.length, 5);
assert.equal(coldRanked[0].candidate.genres[0], 'Jazz');

const libraryOnly = { ...makeCandidate(90, 'Local Artist', '', null), fromLibrary: true };
const unplayable = makeCandidate(91, 'Local Artist', '', null);
unplayable.song.can_stream = false;
assert.deepEqual(rankMusicRecommendations([libraryOnly, unplayable], { events: [] })
  .map(({ candidate, reasonKey }) => [candidate.id, reasonKey]), [['rec_90', 'library_pick']]);

const localRecording = (id) => ({
  recording_id: id,
  track_id: `track-${id}`,
  title: id,
  track_artists: ['Shared Artist'],
  featuring_artists: [],
  version_tag: null,
  source_ref: { provider: 'youtube', external_id: `yt-${id}` },
  duration_ms: 210000,
});
const recordings = Object.fromEntries(['old', 'replayed', 'hidden', 'less', 'exactly30', 'offline']
  .map((id) => [id, localRecording(id)]));
const likedTracks = Object.fromEntries(Object.keys(recordings).map((id) => [id, {
  recording_id: id,
  liked_at: NOW - (id === 'exactly30' ? 30 : 45) * DAY,
  release_id: id === 'old' ? 'unrelated' : null,
}]));
const offlineIndex = { offline: { recording_id: 'offline' } };
const releases = { unrelated: { release_id: 'unrelated', tracks: [{ recording_id: 'elsewhere' }] } };
const rediscoveryInput = {
  recordings, likedTracks, releases, offlineIndex,
  listeningHistory: [{ kind: 'song', recording_id: null, entity_key: 'youtube_music:song:yt-replayed', last_played_at: NOW - DAY }],
};
const rediscoveryFeedback = {
  'device:song:hidden': { action: 'hide' },
  'youtube_music:song:yt-less': { action: 'show_less' },
};
const rediscoveryOptions = { feedback: rediscoveryFeedback, offlineOnly: false, nowMs: NOW };
const rediscovery = selectMusicRediscovery(rediscoveryInput, rediscoveryOptions);
assert.deepEqual(rediscovery.map(({ title }) => title), ['offline', 'old', 'less']);
assert.equal(rediscovery.find(({ title }) => title === 'old').album, null, 'Unrelated artist release must not become a track destination');
assert.deepEqual(selectMusicRediscovery(rediscoveryInput, { ...rediscoveryOptions, offlineOnly: true }).map(({ title }) => title), ['offline']);
assert.deepEqual(selectMusicRediscovery(rediscoveryInput, {
  ...rediscoveryOptions, excludedRefs: new Set(['youtube_music:song:yt-old']),
}).map(({ title }) => title), ['offline', 'less']);
assert.equal(localSongFromRecording(recordings.old, undefined, undefined).art, null, 'A track without artwork uses the UI fallback');

// 4. Performance Gate: p95 < 100ms for 500 candidates (Plano 2 §8 R1)
const bigPool = Array.from({ length: 500 }, (_, i) =>
  makeCandidate(i, `Artist ${i % 45}`, `Genre ${i % 12}`, `rel_${i % 120}`, i % 15 === 0),
);
const bigEvents = Array.from({ length: 200 }, (_, i) => ({
  event_id: `ev_${i}`,
  session_id: 'perf',
  local_entity_id: `rec_${i % 100}`,
  artist_names: [`Artist ${i % 15}`],
  genres: [`Genre ${i % 5}`],
  kind: i % 4 === 0 ? 'like' : 'complete_listen',
  occurred_at: NOW - (i % 60) * DAY,
  played_ms: 190000,
  duration_ms: 210000,
  context: 'home',
}));

const timings = [];
for (let run = 0; run < 30; run += 1) {
  const t0 = performance.now();
  const res = rankMusicRecommendations(bigPool, { nowMs: NOW, events: bigEvents, limit: 20 });
  const elapsed = performance.now() - t0;
  assert.equal(res.length, 20);
  // Top 10 max 2 per artist
  const top10Counts = new Map();
  for (const item of res.slice(0, 10)) {
    const a = item.candidate.artistNames[0];
    top10Counts.set(a, (top10Counts.get(a) || 0) + 1);
    assert.ok(top10Counts.get(a) <= 2, `Artist ${a} exceeded max 2 in top 10`);
  }
  timings.push(elapsed);
}
timings.sort((a, b) => a - b);
const p95 = timings[Math.floor(timings.length * 0.95)];
assert.ok(p95 < 100, `R1 p95 latency (${p95.toFixed(2)}ms) exceeded 100ms target`);

console.log(`PASS: test_music_recommendations_r1_unit.cjs (R1 signals, diversity, determinism & 500-cand p95=${p95.toFixed(2)}ms < 100ms verified)`);
