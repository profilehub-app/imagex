'use strict';

/**
 * Unit & structural verification suite (U1–U17) for:
 * - Problem 1: "Save queue as playlist" + MusicGlobalAddToPlaylistHost + legacy playlist recovery
 * - Problem 2: "Reproduzir relacionados" button in MusicNowPlaying (Mobile + Desktop)
 *
 * Transpiles and executes the REAL TypeScript module `musicQueueRecording.ts` via TypeScript compiler.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend-mobile-preview');
const SRC = path.join(FRONTEND, 'src');
const PUBLIC = path.join(FRONTEND, 'public');
const ts = require(path.join(FRONTEND, 'node_modules/typescript'));

function loadTsModule(relPathFromSrc) {
  const fullPath = path.join(SRC, relPathFromSrc);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      isolatedModules: true,
    },
  });
  const mod = { exports: {} };
  const wrapped = vm.runInThisContext(
    `(function(exports, require, module) { ${transpiled.outputText}\n})`,
    { filename: fullPath },
  );
  wrapped(mod.exports, () => ({}), mod);
  return mod.exports;
}

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const qRec = loadTsModule('services/musicQueueRecording.ts');

const tests = [];
function test(id, name, fn) {
  tests.push({ id, name, fn });
}

test('U1', 'resolveRecordingIdFromQueueEntry resolves canonical IDs and ignores non-song', () => {
  assert.strictEqual(
    qRec.resolveRecordingIdFromQueueEntry({ kind: 'song', recording_id: 'rec:youtube_music:31mfABCdef1' }),
    'rec:youtube_music:31mfABCdef1',
  );
  assert.strictEqual(
    qRec.resolveRecordingIdFromQueueEntry({
      kind: 'song',
      recording_id: null,
      ref: { provider: 'youtube_music', kind: 'song', id: 'IM4vXYZ1234' },
    }),
    'rec:youtube_music:IM4vXYZ1234',
  );
  assert.strictEqual(qRec.resolveRecordingIdFromQueueEntry({ kind: 'episode', recording_id: 'ep1' }), null);
  assert.strictEqual(qRec.resolveRecordingIdFromQueueEntry(null), null);
});

test('U2', 'buildRecordingFromQueueEntry enforces MusicRecording schema & provider URL isolation', () => {
  const yt = qRec.buildRecordingFromQueueEntry({
    kind: 'song',
    entry_id: 'e1',
    recording_id: 'rec:youtube_music:31mfABCdef1',
    release_id: null,
    ref: { provider: 'youtube_music', kind: 'song', id: '31mfABCdef1' },
    title: 'MONTAGEM BATCHI',
    version_tag: null,
    artist_display: 'MXZI, Rushex, Montagem',
    album_title: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/31mfABCdef1' },
    duration_ms: 145000,
    explicit: false,
  });
  assert.strictEqual(yt.recording_id, 'rec:youtube_music:31mfABCdef1');
  assert.strictEqual(yt.source_ref.provider, 'youtube_music');
  assert.strictEqual(yt.source_ref.external_id, '31mfABCdef1');
  assert.ok(yt.source_ref.source_url && yt.source_ref.source_url.endsWith('31mfABCdef1'));
  assert.deepStrictEqual(yt.track_artists, ['MXZI', 'Rushex', 'Montagem']);
  assert.strictEqual(yt.cover_url, '/api/music/catalog/v1/youtube_music/art/31mfABCdef1');
  assert.strictEqual('art_path' in yt, false);
  assert.strictEqual('id' in yt.source_ref, false);

  const nonYt = qRec.buildRecordingFromQueueEntry({
    kind: 'song',
    entry_id: 'e2',
    recording_id: 'rec:deezer:99887766',
    release_id: null,
    ref: { provider: 'deezer', kind: 'song', id: '99887766' },
    title: 'Other Track',
    version_tag: null,
    artist_display: 'Unknown Artist',
    album_title: null,
    art: null,
    duration_ms: 180000,
    explicit: false,
  });
  assert.strictEqual(nonYt.source_ref.source_url, null);
  assert.deepStrictEqual(nonYt.track_artists, []);
});

test('U3', 'sanitizePersistableCoverUrl rejects blob:/data: and keeps idb-cover: local-only', () => {
  assert.strictEqual(qRec.sanitizePersistableCoverUrl('blob:null/abc', { allowLocalIdb: true }), null);
  assert.strictEqual(qRec.sanitizePersistableCoverUrl('data:image/jpeg;base64,/9j/', { allowLocalIdb: true }), null);
  assert.strictEqual(qRec.sanitizePersistableCoverUrl('idb-cover:rec123', { allowLocalIdb: true }), 'idb-cover:rec123');
  assert.strictEqual(qRec.sanitizePersistableCoverUrl('idb-cover:rec123', { allowLocalIdb: false }), null);
  assert.strictEqual(
    qRec.sanitizePersistableCoverUrl('/api/music/catalog/v1/youtube_music/art/31mfABCdef1'),
    '/api/music/catalog/v1/youtube_music/art/31mfABCdef1',
  );
  const stripped = qRec.stripLocalOnlyCoverForSync({ recording_id: 'r1', cover_url: 'idb-cover:r1' });
  assert.strictEqual(stripped.cover_url, null);
});

test('U4', 'queueEntryToPlaylistRef validates CATALOG_ART_PATH_RE and merge locks manual_override_fields', () => {
  const validRef = qRec.queueEntryToPlaylistRef({
    kind: 'song',
    entry_id: 'e1',
    recording_id: 'rec:youtube_music:31mfABCdef1',
    release_id: 'rel1',
    ref: { provider: 'youtube_music', kind: 'song', id: '31mfABCdef1' },
    title: 'A',
    version_tag: null,
    artist_display: 'Art',
    album_title: null,
    art: { path: '/api/music/catalog/v1/youtube_music/art/31mfABCdef1' },
    duration_ms: 1000,
    explicit: false,
  });
  assert.strictEqual(validRef.art_path, '/api/music/catalog/v1/youtube_music/art/31mfABCdef1');

  const invalidArtRef = qRec.queueEntryToPlaylistRef({
    kind: 'song',
    entry_id: 'e2',
    recording_id: 'rec:youtube_music:31mfABCdef2',
    release_id: null,
    ref: { provider: 'youtube_music', kind: 'song', id: '31mfABCdef2' },
    title: 'B',
    version_tag: null,
    artist_display: 'Art',
    album_title: null,
    art: { path: '/api/music/other/path?v=1' },
    duration_ms: 1000,
    explicit: false,
  });
  assert.strictEqual(invalidArtRef.art_path, undefined);

  const existing = {
    recording_id: 'rec:youtube_music:31mfABCdef1',
    track_id: 'local_1',
    title: 'Custom Title',
    version_tag: null,
    recording_type: 'studio',
    track_artists: ['Custom Artist'],
    featuring_artists: [],
    duration_ms: 200000,
    recording_year: 2025,
    isrc: 'BR123',
    source_ref: { provider: 'youtube_music', external_id: '31mfABCdef1', source_url: null },
    cover_url: '/api/music/catalog/v1/youtube_music/art/custom1',
    manual_override_fields: ['title', 'track_artists'],
  };
  const incoming = {
    ...existing,
    track_id: null,
    title: 'Overwrite Attempt',
    track_artists: ['Other'],
    recording_type: 'unknown',
    cover_url: undefined,
    manual_override_fields: [],
  };
  const { merged, changed } = qRec.mergeRecordingPreservingLocal(existing, incoming);
  assert.strictEqual(merged.title, 'Custom Title');
  assert.deepStrictEqual(merged.track_artists, ['Custom Artist']);
  assert.strictEqual(merged.track_id, 'local_1');
  assert.strictEqual(merged.recording_type, 'studio');
  assert.strictEqual(merged.cover_url, '/api/music/catalog/v1/youtube_music/art/custom1');
  assert.strictEqual(changed, false);
});

test('U5', 'sanitizeCorruptedRecording heals MusicGlobalAddToPlaylistHost bug & repairCorruptedRecordings is Safari/SafeMode-safe', () => {
  const { recording, repaired } = qRec.sanitizeCorruptedRecording({
    recording_id: 'rec:youtube_music:31mfABCdef1',
    title: 'MONTAGEM BATCHI',
    recording_type: 'original',
    track_artists: ['MXZI'],
    featuring_artists: [],
    artist_display: 'MXZI',
    explicit: false,
    local_track_id: null,
    source_ref: { provider: 'youtube_music', id: '31mfABCdef1', url: null },
    art_path: '/api/music/catalog/v1/youtube_music/art/31mfABCdef1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  });
  assert.strictEqual(repaired, true);
  assert.strictEqual(recording.recording_type, 'unknown');
  assert.strictEqual(recording.source_ref.external_id, '31mfABCdef1');
  assert.strictEqual(recording.cover_url, '/api/music/catalog/v1/youtube_music/art/31mfABCdef1');
  assert.strictEqual('art_path' in recording, false);
  assert.strictEqual('artist_display' in recording, false);
  assert.strictEqual('id' in recording.source_ref, false);

  const dbSrc = readSrc('services/musicOfflineDb.ts');
  assert.ok(dbSrc.includes('imagex_music_recordings_sanitized_v1'));
  assert.ok(dbSrc.includes('requestIdleCallback') && dbSrc.includes('setTimeout(resolve, 16)'));
  assert.ok(dbSrc.includes('opts?.isSafeModeActive?.()'));
});

test('U6', 'collectQueueEntriesForPlaylist filters episodes/null, excludes autoplay by default, dedupes & merges art', () => {
  const res = qRec.collectQueueEntriesForPlaylist({
    currentEntry: {
      kind: 'song',
      entry_id: 'c1',
      recording_id: 'rec:youtube_music:s1',
      release_id: null,
      ref: { provider: 'youtube_music', kind: 'song', id: 's1' },
      title: 'Song 1',
      version_tag: null,
      artist_display: 'Artist 1',
      album_title: null,
      art: null,
      duration_ms: 1000,
      explicit: false,
    },
    userQueue: [
      { kind: 'episode', entry_id: 'ep1', recording_id: 'ep1', release_id: null, ref: null, title: 'Ep', version_tag: null, artist_display: '', album_title: null, art: null, duration_ms: null, explicit: null },
    ],
    contextQueue: [
      {
        kind: 'song',
        entry_id: 'c2',
        recording_id: 'rec:youtube_music:s1',
        release_id: null,
        ref: { provider: 'youtube_music', kind: 'song', id: 's1' },
        title: 'Song 1',
        version_tag: null,
        artist_display: 'Artist 1',
        album_title: null,
        art: { path: '/api/music/catalog/v1/youtube_music/art/s1' },
        duration_ms: 1000,
        explicit: false,
      },
      {
        kind: 'song',
        entry_id: 'c3',
        recording_id: null,
        release_id: null,
        ref: { provider: 'youtube_music', kind: 'song', id: 's2' },
        title: 'Song 2',
        version_tag: null,
        artist_display: 'Artist 2',
        album_title: null,
        art: { path: '/api/music/catalog/v1/youtube_music/art/s2' },
        duration_ms: 1200,
        explicit: false,
      },
    ],
    autoplayQueue: [
      { kind: 'song', entry_id: 'a1', recording_id: 'rec:youtube_music:auto1', release_id: null, ref: null, title: 'Auto', version_tag: null, artist_display: 'A', album_title: null, art: null, duration_ms: null, explicit: null },
    ],
  });
  assert.deepStrictEqual(res.orderedRefs.map((r) => r.recording_id), ['rec:youtube_music:s1', 'rec:youtube_music:s2']);
  assert.strictEqual(res.orderedRefs[0].art_path, '/api/music/catalog/v1/youtube_music/art/s1');
  assert.strictEqual(res.recordingsToUpsert[0].cover_url, '/api/music/catalog/v1/youtube_music/art/s1');

  const fallback = qRec.collectQueueEntriesForPlaylist({
    currentEntry: null,
    userQueue: [],
    contextQueue: [],
    autoplayQueue: [
      { kind: 'song', entry_id: 'a1', recording_id: 'rec:youtube_music:auto1', release_id: null, ref: { provider: 'youtube_music', kind: 'song', id: 'auto1' }, title: 'Auto', version_tag: null, artist_display: 'A', album_title: null, art: null, duration_ms: null, explicit: null },
    ],
  });
  assert.deepStrictEqual(fallback.orderedRefs.map((r) => r.recording_id), ['rec:youtube_music:auto1']);
});

test('U7', 'No unsafe MusicRecording casts; 3-arg enqueueUpsert; atomic createPlaylistWithTracks; numeric added_at', () => {
  for (const rel of [
    'services/musicQueueRecording.ts',
    'components/music/player/MusicQueue.tsx',
    'components/music/player/MusicGlobalAddToPlaylistHost.tsx',
  ]) {
    assert.ok(!readSrc(rel).includes('as unknown as MusicRecording'), `${rel} still has unsafe cast`);
  }
  const storeSrc = readSrc('store/useMusicStore.ts');
  assert.ok(storeSrc.includes("enqueueUpsert('recording', rec.recording_id, stripLocalOnlyCoverForSync(rec))"));
  assert.ok(storeSrc.includes("enqueueUpsert('playlist', playlist.playlist_id, playlist)"));
  assert.ok(storeSrc.includes('repairCorruptedRecordingsDb'));
  const dbSrc = readSrc('services/musicOfflineDb.ts');
  assert.ok(dbSrc.includes('export async function createPlaylistWithTracks('));
  assert.ok(dbSrc.includes('export async function bulkImportPlaylistTracksWithReport('));
});

test('U8', 'Safe Mode gates enforced on MusicQueue, MusicGlobalAddToPlaylistHost, and useMusicStore sync', () => {
  assert.ok(readSrc('components/music/player/MusicQueue.tsx').includes('selectIsMusicLockedBySafeMode'));
  assert.ok(readSrc('components/music/player/MusicGlobalAddToPlaylistHost.tsx').includes('selectIsMusicLockedBySafeMode'));
  assert.ok(readSrc('store/useMusicStore.ts').includes('selectIsMusicLockedBySafeMode'));
});

test('U9', 'REC_PROVIDER_ID_RE and MusicPlaylist legacy orphan hydration guards', () => {
  assert.strictEqual(qRec.REC_PROVIDER_ID_RE.test('rec:youtube_music:31mfABCdef1'), true);
  assert.strictEqual(qRec.REC_PROVIDER_ID_RE.test('rec:youtube_music:'), false);
  assert.strictEqual(qRec.REC_PROVIDER_ID_RE.test('rec:UPPER:abc123'), false);
  const plSrc = readSrc('components/music/hub/screens/MusicPlaylist.tsx');
  assert.ok(plSrc.includes('LEGACY_ORPHAN_NEGATIVE_CACHE_TTL_MS = 15 * 60 * 1000'));
  assert.ok(plSrc.includes('LEGACY_ORPHAN_MAX_PER_VISIT = 20'));
  assert.ok(plSrc.includes('LEGACY_ORPHAN_CONCURRENCY = 2'));
  assert.ok(plSrc.includes('status === 429'));
  assert.ok(plSrc.includes('getCatalogSong'));
  assert.ok(plSrc.includes('selectIsMusicLockedBySafeMode'));
});

test('U10', 'useMusicPlayerStore exposes setRepeat', () => {
  const playerSrc = readSrc('store/useMusicPlayerStore.ts');
  assert.ok(playerSrc.includes("setRepeat: (repeat: 'off' | 'all' | 'one') => void;"));
  assert.ok(playerSrc.includes('setRepeat: (repeat) => {'));
});

test('U11', 'MusicNowPlaying wires offlineIndex and selectIsMusicLockedBySafeMode', () => {
  const npSrc = readSrc('components/music/player/MusicNowPlaying.tsx');
  assert.ok(npSrc.includes('useMusicStore((s) => s.offlineIndex)'));
  assert.ok(npSrc.includes('useContentSafetyStore(selectIsMusicLockedBySafeMode)'));
});

test('U12', 'MusicNowPlaying coordinates fetchedRelatedSeedRef and activeContextRelatedSeed', () => {
  const npSrc = readSrc('components/music/player/MusicNowPlaying.tsx');
  assert.ok(npSrc.includes('fetchedRelatedSeedRef'));
  assert.ok(npSrc.includes('activeContextRelatedSeed'));
  assert.ok(npSrc.includes('activeRelatedSeedRecordingId'));
});

test('U13', 'MusicNowPlaying renders RELATED header with MusicPlayButton above loading ternary', () => {
  const npSrc = readSrc('components/music/player/MusicNowPlaying.tsx');
  const btnIdx = npSrc.indexOf('onClick={handlePlayRelated}');
  const spinnerIdx = npSrc.indexOf('{relatedLoading ? (', btnIdx);
  assert.ok(btnIdx !== -1 && spinnerIdx !== -1 && btnIdx < spinnerIdx, 'MusicPlayButton must be above relatedLoading ternary');
});

test('U14', 'handlePlayRelated is 100% synchronous (0 await before playEntries) with 250ms guard, Resume, Repeat One & Shuffle', () => {
  const npSrc = readSrc('components/music/player/MusicNowPlaying.tsx');
  const start = npSrc.indexOf('const handlePlayRelated = () => {');
  const end = npSrc.indexOf('const handlePlayRelatedTrack =', start);
  assert.ok(start !== -1 && end !== -1);
  const body = npSrc.slice(start, end);
  const playIdx = body.indexOf('playEntries(');
  assert.ok(playIdx !== -1);
  const codeBeforePlay = body.slice(0, playIdx).replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/\bawait\b/.test(codeBeforePlay), 'No await allowed before playEntries');
  assert.ok(body.includes('250'));
  assert.ok(body.includes('setPlaying(true)'));
  assert.ok(body.includes("repeat === 'one'") && body.includes("setRepeat('off')"));
  assert.ok(body.includes('Math.random()'));
});

test('U15', 'musicHubTranslations.ts has 1:1 parity for all 11 new relatedPlay* keys in pt-BR and en-US', () => {
  const i18nSrc = readSrc('i18n/musicHubTranslations.ts');
  const keys = [
    'relatedPlayShort',
    'relatedPauseShort',
    'relatedResumeShort',
    'relatedPlayAria',
    'relatedPlayTooltip',
    'relatedPlayEmpty',
    'relatedPlayOfflineEmpty',
    'relatedQueueContextTitle',
    'relatedPlayToast',
    'relatedPlayToastSingle',
    'relatedPlayUserQueueHint',
  ];
  for (const key of keys) {
    const matches = i18nSrc.match(new RegExp(`\\b${key}\\s*:`, 'g')) || [];
    assert.strictEqual(matches.length, 2, `Expected exactly 2 occurrences (pt-BR + en-US) for ${key}, got ${matches.length}`);
  }
});

test('U16', 'public/sw.js bumped to imagex-app-shell-v64', () => {
  const sw = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  assert.ok(sw.includes("const APP_SHELL_CACHE = 'imagex-app-shell-v64';"));
});

test('U17', 'Synergy P2->P1 produces 0 rec: titles, 0 Unknown Artist, 0 Unavailable, 100% valid covers', () => {
  const entries = [
    {
      kind: 'song',
      entry_id: 'r1',
      recording_id: 'rec:youtube_music:track000001',
      release_id: null,
      ref: { provider: 'youtube_music', kind: 'song', id: 'track000001' },
      title: 'MONTAGEM PASA (Slowed)',
      version_tag: null,
      artist_display: 'ANDROMEDA, Pheyx, elysian.',
      album_title: null,
      art: { path: '/api/music/catalog/v1/youtube_music/art/track000001' },
      duration_ms: 142000,
      explicit: false,
    },
    {
      kind: 'song',
      entry_id: 'r2',
      recording_id: 'rec:youtube_music:track000002',
      release_id: null,
      ref: { provider: 'youtube_music', kind: 'song', id: 'track000002' },
      title: 'PASSO BEM SOLTO',
      version_tag: null,
      artist_display: 'ATLXS',
      album_title: null,
      art: { path: '/api/music/catalog/v1/youtube_music/art/track000002' },
      duration_ms: 158000,
      explicit: false,
    },
  ];
  const { recordingsToUpsert, orderedRefs } = qRec.collectQueueEntriesForPlaylist({
    currentEntry: entries[0],
    userQueue: [],
    contextQueue: [entries[1]],
    autoplayQueue: [],
  });
  assert.strictEqual(recordingsToUpsert.length, 2);
  assert.strictEqual(orderedRefs.length, 2);
  const recMap = Object.fromEntries(recordingsToUpsert.map((r) => [r.recording_id, r]));
  for (const ref of orderedRefs) {
    const rec = recMap[ref.recording_id];
    assert.ok(rec, `Missing recording for ${ref.recording_id}`);
    assert.ok(!rec.title.startsWith('rec:'), `Raw rec: title leaked: ${rec.title}`);
    assert.ok(rec.track_artists.length > 0, 'Missing artists');
    assert.ok(Boolean(rec.source_ref && rec.source_ref.external_id), 'Missing external_id -> would show Unavailable');
    assert.ok(qRec.CATALOG_ART_PATH_RE.test(ref.art_path), 'Invalid art_path');
  }
});

test('U18', 'Offline/device-ref YouTube track still resolves youtube_music radio seed via recording_id', () => {
  const parsed = qRec.parseProviderExternalIdFromRecordingId('rec:youtube_music:seedTrack001');
  assert.deepStrictEqual(parsed, { provider: 'youtube_music', external_id: 'seedTrack001' });
  const npSrc = fs.readFileSync(
    path.join(SRC, 'components', 'music', 'player', 'MusicNowPlaying.tsx'),
    'utf8',
  );
  assert.ok(
    npSrc.includes('parseProviderExternalIdFromRecordingId(currentEntry.recording_id)'),
    'MusicNowPlaying must resolve radioSongId fallback from recording_id for device-ref offline tracks',
  );
  assert.ok(
    npSrc.includes("const activeRelatedProvider = resolvedRadioTarget?.provider || 'youtube_music';"),
    'activeRelatedProvider must normalize to youtube_music so seed exclusion matches songToEntry',
  );
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    passed += 1;
    console.log(`[PASS] ${t.id} — ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${t.id} — ${t.name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}
console.log(`\nUnit Summary: ${passed}/${tests.length} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
