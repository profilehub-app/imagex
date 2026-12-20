/**
 * Unit & performance proof for Recommendation Engine R2
 * (`musicRecommendationEngineV2.ts`):
 * - Strict audio-first filtering (zero unavailable / unavail_chart_* items)
 * - Anti-bubble discovery (sublinear saturation, fatigue penalty, bubble-artist exclusion)
 * - Dynamic Spotify-style rotating categories (time-of-day, regional, genre, radar, offline)
 * - Artist & genre hide feedback
 * - Audio-first multi-genre "Hits de hoje" with fingerprint dedup & MMR diversity caps
 * - Performance gate: p95 < 100ms for 500 candidates
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, cache = new Map()) {
  const fullPath = path.resolve(ROOT, relPath);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  cache.set(fullPath, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const candidate = path.resolve(path.dirname(fullPath), spec.endsWith('.ts') ? spec : `${spec}.ts`);
      return loadTsModule(path.relative(ROOT, candidate), cache);
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', transpiled.outputText)(localRequire, mod, mod.exports);
  return mod.exports;
}

const r2 = loadTsModule('frontend-mobile-preview/src/services/musicRecommendationEngineV2.ts');
const regionMod = loadTsModule('frontend-mobile-preview/src/services/musicRegionProfile.ts');

const {
  isPlayableAudioSong,
  inferGenresFromText,
  extractTimeOfDayContext,
  buildTasteProfileV2,
  pickAntiBubbleExplorationGenre,
  runRecommendationEngineV2,
  composeTodaysHitsShelf,
  composeDynamicMixes,
} = r2;

const { resolveMusicRegionProfile } = regionMod;

const NOW_MORNING = new Date(2026, 11, 19, 9, 0, 0).getTime();
const NOW_LATE = new Date(2026, 11, 19, 23, 30, 0).getTime();
const DAY = 86_400_000;

function makeCand(id, title, artist, opts = {}) {
  const song = {
    ref: { provider: opts.provider || 'youtube_music', kind: 'song', id },
    title,
    art: null,
    artists: [{ name: artist, artist: null }],
    featuring: [],
    version_tag: null,
    album: opts.releaseId ? { provider: opts.provider || 'youtube_music', kind: 'album', id: opts.releaseId } : null,
    duration_ms: 205_000,
    explicit: opts.explicit ?? false,
    available: opts.available ?? true,
    can_stream: opts.canStream ?? true,
    can_save_offline: opts.available ?? true,
    can_export: false,
    chart_rank: opts.chartRank ?? null,
  };
  return {
    id,
    refKey: `${song.ref.provider}:song:${id}`,
    kind: 'song',
    song,
    artistNames: [artist],
    genres: opts.genres || [],
    releaseId: opts.releaseId || null,
    explicit: song.explicit,
    fromLibrary: Boolean(opts.fromLibrary),
    sourceBucket: opts.sourceBucket || 'editorial',
    chartRank: opts.chartRank ?? null,
    chartCadence: opts.chartCadence ?? null,
    releaseYear: opts.releaseYear ?? null,
    releaseDate: opts.releaseDate ?? null,
    marketHint: opts.marketHint ?? null,
    editorialRankIndex: opts.rankIndex ?? 0,
    editorialTotal: 50,
  };
}

// 1. Strict audio-first gate rejects unavailable / music-video-only entries
assert.equal(isPlayableAudioSong(makeCand('unavail_chart_abc123', 'Clip Only', 'Artist X').song), false);
assert.equal(isPlayableAudioSong(makeCand('VidOnly1234', 'No Audio', 'Artist Y', { available: false }).song), false);
assert.equal(isPlayableAudioSong(makeCand('NoStream123', 'Locked', 'Artist Z', { canStream: false }).song), false);
assert.equal(isPlayableAudioSong({ ...makeCand('OmvOnly1234', 'Clip Track', 'Artist V').song, media_kind: 'music_video' }), false);
assert.equal(isPlayableAudioSong(makeCand('OfficialAtv', 'Real Song', 'Artist A').song), true);

// 2. Genre inference works on English & Portuguese cues
assert.ok(inferGenresFromText('Contemporary Jazz & Lo-Fi Beats').includes('jazz'));
assert.ok(inferGenresFromText('Contemporary Jazz & Lo-Fi Beats').includes('lofi'));
assert.ok(inferGenresFromText('Sertanejo & Modão').includes('country'));

// 3. Time-of-day dynamic contexts vary across day
assert.equal(extractTimeOfDayContext(NOW_MORNING).bucket, 'morning');
assert.equal(extractTimeOfDayContext(new Date(2026, 11, 19, 15, 0, 0).getTime()).bucket, 'afternoon');
assert.equal(extractTimeOfDayContext(new Date(2026, 11, 19, 20, 0, 0).getTime()).bucket, 'evening');
assert.equal(extractTimeOfDayContext(NOW_LATE).bucket, 'late_night');

// 4. Binge dampening + anti-bubble discovery profile
const bingeEvents = [
  ...Array.from({ length: 12 }, (_, i) => ({
    event_id: `b_${i}`,
    session_id: 's',
    local_entity_id: `bubble_track_${i}`,
    artist_names: ['Bubble Star'],
    genres: ['Pop'],
    kind: 'complete_listen',
    occurred_at: NOW_MORNING - i * DAY,
    played_ms: 200_000,
    duration_ms: 205_000,
    context: 'album',
  })),
  {
    event_id: 'e_other_1',
    session_id: 's',
    local_entity_id: 'other_1',
    artist_names: ['Second Fav'],
    genres: ['Rock'],
    kind: 'like',
    occurred_at: NOW_MORNING - 2 * DAY,
    played_ms: 0,
    duration_ms: 200_000,
    context: 'home',
  },
  {
    event_id: 'e_other_2',
    session_id: 's',
    local_entity_id: 'other_2',
    artist_names: ['Third Fav'],
    genres: ['Indie'],
    kind: 'follow_artist',
    occurred_at: NOW_MORNING - 3 * DAY,
    played_ms: 0,
    duration_ms: 200_000,
    context: 'home',
  },
  {
    event_id: 'e_other_3',
    session_id: 's',
    local_entity_id: 'other_3',
    artist_names: ['Fourth Artist'],
    genres: ['Pop'],
    kind: 'like',
    occurred_at: NOW_MORNING - 4 * DAY,
    played_ms: 0,
    duration_ms: 200_000,
    context: 'home',
  },
];

const profile = buildTasteProfileV2(bingeEvents, NOW_MORNING, ['Pop']);
assert.ok(profile.topArtistBubble.has('bubble star'), 'Most binged artist enters bubble exclusion set');
const exploreGenre = pickAntiBubbleExplorationGenre(profile, 'pt-BR', '2026-12-19');
assert.ok(!['pop', 'rock', 'indie'].includes(exploreGenre.slug), 'Exploration genre should lie outside top 3 comfort genres');

// 5. Build realistic mixed pool including unavailable videos, duplicates, regional, and fresh artists
const pool = [
  makeCand('unavail_chart_999', 'Video Only Chart Hit', 'Some Star', { available: false, chartRank: 1, sourceBucket: 'charts_hits' }),
  makeCand('bubble_new_1', 'Bubble Star B-Side', 'Bubble Star', { genres: ['pop'], sourceBucket: 'radio_seed', chartRank: 2 }),
  makeCand('bubble_new_2', 'Bubble Star Anthem', 'Bubble Star', { genres: ['pop'], sourceBucket: 'charts_hits', chartRank: 3 }),
  makeCand('bubble_dup_2', 'Bubble Star Anthem (Official Video)', 'Bubble Star', { genres: ['pop'], sourceBucket: 'charts_hits', chartRank: 4 }),
  makeCand('fresh_jazz_1', 'Midnight Brass', 'New Jazz Trio', { genres: ['jazz'], sourceBucket: 'genre_explore', releaseYear: 2026 }),
  makeCand('fresh_afro_1', 'Lagos Sunlight', 'Adaeze', { genres: ['afrobeats'], sourceBucket: 'charts_hits', chartRank: 5, marketHint: 'BR' }),
  makeCand('fresh_latin_1', 'Sol do Sertao', 'Maria Forro', { genres: ['latin'], sourceBucket: 'regional_scene', marketHint: 'BR', releaseYear: 2026 }),
  makeCand('fresh_lofi_1', 'Rain Window', 'Quiet Desk', { genres: ['lofi'], sourceBucket: 'genre_explore', releaseYear: 2026 }),
  makeCand('fresh_rock_1', 'Electric Bridge', 'Glass Wire', { genres: ['rock'], sourceBucket: 'charts_hits', chartRank: 6 }),
  makeCand('fresh_indie_1', 'Paper Lantern', 'North Harbor', { genres: ['indie'], sourceBucket: 'charts_hits', chartRank: 7 }),
  makeCand('fresh_rnb_1', 'Velvet Morning', 'Sora Kim', { genres: ['rnb_soul'], sourceBucket: 'new_releases', releaseYear: 2026 }),
  makeCand('fresh_elec_1', 'Neon Pulse', 'DJ Kairo', { genres: ['electronic'], sourceBucket: 'charts_hits', chartRank: 8 }),
  makeCand('hidden_art_1', 'Skip Me Forever', 'Banned Artist', { genres: ['pop'], sourceBucket: 'charts_hits', chartRank: 9 }),
  makeCand('hidden_gen_1', 'Too Noisy', 'Noise Maker', { genres: ['noise_test'], sourceBucket: 'charts_hits', chartRank: 10 }),
];

const brNeRegion = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'auto',
  env: { languages: ['pt-BR'], timeZone: 'America/Fortaleza' },
});

const feedback = {
  'artist:banned artist': { entity_key: 'artist:banned artist', action: 'hide', updated_at: NOW_MORNING },
  'genre:noise_test': { entity_key: 'genre:noise_test', action: 'hide', updated_at: NOW_MORNING },
};

const mixes = composeDynamicMixes({
  locale: 'pt-BR',
  candidates: pool,
  profile,
  region: brNeRegion,
  feedback,
  knownTrackIds: new Set(['bubble_track_0']),
  recentHistoryIds: new Set(['fresh_rock_1']),
  nowMs: NOW_MORNING,
  dateKey: '2026-12-19',
});

assert.ok(mixes.length >= 4, `Expected >= 4 dynamic mixes, got ${mixes.length}`);
const antiBubbleMix = mixes.find((m) => m.id === 'mix_anti_bubble');
assert.ok(antiBubbleMix, 'Must generate anti-bubble discovery mix');
assert.ok(antiBubbleMix.songs.every((s) => isPlayableAudioSong(s)), 'All mix songs must be playable audio');
assert.ok(
  antiBubbleMix.songs.every((s) => s.artists[0]?.name !== 'Bubble Star'),
  'Anti-bubble mix MUST exclude top favorite bubble artist',
);
assert.ok(
  mixes.every((m) => m.songs.every((s) => s.artists[0]?.name !== 'Banned Artist' && s.ref.id !== 'hidden_gen_1')),
  'Artist/genre hide feedback must remove items from all mixes',
);
assert.ok(mixes.some((m) => m.kind === 'region' && m.title.includes('Nordeste')), 'BR-NE region creates soft regional mix');
assert.ok(mixes.some((m) => m.id === 'mix_moment_morning'), 'Time-of-day dynamic mix adapts to morning');

// Turning subRegion off cleanly removes the regional mix
const regionOff = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'off',
  env: { languages: ['pt-BR'], timeZone: 'America/Fortaleza' },
});
const mixesNoRegion = composeDynamicMixes({
  locale: 'pt-BR',
  candidates: pool,
  profile,
  region: regionOff,
  feedback,
  nowMs: NOW_MORNING,
  dateKey: '2026-12-19',
});
assert.ok(!mixesNoRegion.some((m) => m.kind === 'region'), 'Regional mix hides when subRegionMode is off');

// Offline mixes use local library without returning empty
const offlinePool = pool.slice(4, 11).map((c) => ({ ...c, fromLibrary: true, sourceBucket: 'local_library' }));
const offlineMixes = composeDynamicMixes({
  locale: 'pt-BR',
  candidates: offlinePool,
  profile,
  offlineOnly: true,
  nowMs: NOW_LATE,
  dateKey: '2026-12-19',
});
assert.ok(offlineMixes.length >= 1 && offlineMixes.every((m) => m.kind === 'offline'));

// 6. Audio-first Today's Hits shelf: zero unavailable videos, deduped, artist cap <= 2
const hits = composeTodaysHitsShelf({
  candidates: pool,
  profile,
  region: brNeRegion,
  feedback,
  limit: 10,
  dateKey: '2026-12-19',
});
assert.ok(hits.songs.every((s) => isPlayableAudioSong(s)), "Today's Hits must be 100% playable audio");
assert.ok(!hits.songs.some((s) => s.ref.id === 'unavail_chart_999'), 'Unavailable chart video never enters Hits');
assert.equal(
  hits.songs.filter((s) => s.title.toLowerCase().includes('bubble star anthem')).length,
  1,
  'Duplicate Official Video version must be deduplicated by normalized fingerprint',
);
assert.ok(hits.distinctGenres >= 4, `Expected multi-genre Hits shelf (>=4 genres), got ${hits.distinctGenres}`);

// 7. Performance gate: p95 < 100ms for 500 candidates
const bigPool = Array.from({ length: 500 }, (_, i) =>
  makeCand(`big_${i}`, `Song ${i}`, `Artist ${i % 120}`, {
    genres: [['pop', 'rock', 'jazz', 'indie', 'afrobeats', 'lofi'][i % 6]],
    sourceBucket: i % 3 === 0 ? 'charts_hits' : i % 3 === 1 ? 'genre_explore' : 'radio_seed',
    chartRank: i % 3 === 0 ? (i % 50) + 1 : null,
    releaseYear: 2024 + (i % 3),
  }),
);
const samples = [];
for (let r = 0; r < 10; r += 1) {
  const t0 = performance.now();
  runRecommendationEngineV2(bigPool, {
    intent: 'balanced',
    profile,
    region: brNeRegion,
    limit: 20,
    nowMs: NOW_MORNING,
    seedKey: `perf_${r}`,
  });
  samples.push(performance.now() - t0);
}
samples.sort((a, b) => a - b);
const p95 = samples[Math.floor(samples.length * 0.9)];
assert.ok(p95 < 100, `Expected p95 < 100ms for 500 candidates, got ${p95.toFixed(2)}ms`);

console.log(`PASS test_music_recommendation_engine_v2_unit (mixes=${mixes.length}, hitsGenres=${hits.distinctGenres}, p95=${p95.toFixed(2)}ms)`);
