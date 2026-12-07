/**
 * Unit & Contract Test: Unified Music Cover Resolution, Offline IDB Blob URIs & Write-Side Persistence.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, deps) {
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

const coverArt = loadTsModule('frontend-mobile-preview/src/services/musicCoverArt.ts', {
  './musicApi': { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` },
});

const musicHome = loadTsModule('frontend-mobile-preview/src/services/musicHome.ts', {
  '../types/musicCatalog': { refKey: (ref) => `${ref.provider}:${ref.kind}:${ref.id}` },
  './musicApi': { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` },
  './musicCoverArt': coverArt,
});

// 1. Offline track & catalog release WITHOUT rel.cover_art or rec.cover_url still resolve covers retroactively!
const releaseId = 'catalog:youtube_music:MPREb_xscape';
const releases = {
  [releaseId]: {
    release_id: releaseId,
    album_title: 'XSCAPE',
    edition_label: null,
    album_artist: 'Michael Jackson',
    release_year: 2014,
    release_date: null,
    total_tracks: 2,
    total_discs: 1,
    cover_art: null,
    match_confidence: 0,
    verification_status: 'unmatched',
    manual_override_fields: [],
    tracks: [
      { release_id: releaseId, recording_id: 'rec:yt:blue_gangsta', disc_number: 1, track_number: 1 },
      { release_id: releaseId, recording_id: 'rec:yt:chicago', disc_number: 1, track_number: 2 },
    ],
  },
};

const recordings = {
  'rec:yt:blue_gangsta': {
    recording_id: 'rec:yt:blue_gangsta',
    track_id: null,
    title: 'Blue Gangsta',
    version_tag: null,
    recording_type: 'unknown',
    track_artists: ['Michael Jackson'],
    featuring_artists: [],
    duration_ms: 256000,
    recording_year: null,
    isrc: null,
    source_ref: { provider: 'youtube_music', external_id: 'yt_bg', source_url: null },
    manual_override_fields: [],
  },
  'rec:yt:chicago': {
    recording_id: 'rec:yt:chicago',
    track_id: null,
    title: 'Chicago',
    version_tag: null,
    recording_type: 'unknown',
    track_artists: ['Michael Jackson'],
    featuring_artists: [],
    duration_ms: 245000,
    recording_year: null,
    isrc: null,
    source_ref: { provider: 'youtube_music', external_id: 'yt_chi', source_url: null },
    manual_override_fields: [],
  },
};

const offlineIndex = {
  'rec:yt:blue_gangsta': {
    recording_id: 'rec:yt:blue_gangsta',
    release_id: releaseId,
    quality_profile: 'high',
    blob_key: 'blob:bg',
    cover_blob_key: `catalog-cover:${releaseId}`,
    telemetry: {},
    saved_at: 2000,
    byte_size: 1000,
    integrity_sha256: 'a'.repeat(64),
  },
  'rec:yt:chicago': {
    recording_id: 'rec:yt:chicago',
    release_id: null,
    quality_profile: 'high',
    blob_key: 'blob:chi',
    cover_blob_key: null,
    telemetry: {},
    saved_at: 1000,
    byte_size: 1000,
    integrity_sha256: 'b'.repeat(64),
  },
};

const savedAlbums = [
  {
    album_key: 'youtube_music:MPREb_xscape',
    ref: { provider: 'youtube_music', kind: 'album', id: 'MPREb_xscape' },
    release_id: releaseId,
    title: 'XSCAPE',
    artist_display: 'Michael Jackson',
    year: 2014,
    art: { path: '/api/music/catalog/art/xscape.jpg', role: 'cover', width: 544, height: 544 },
    cover_blob_key: null,
    saved_at: 1500,
  },
];

// Case A: SavedAlbums + offlineIndex + track-cover fallback
const relCandidates = coverArt.resolveReleaseCoverCandidates(releases[releaseId], {
  savedAlbums,
  recordings,
  offlineIndex,
});
assert.equal(relCandidates[0], '/api/music/catalog/art/xscape.jpg', 'Catalog release must pick savedAlbums HTTP artwork first');
assert.ok(relCandidates.includes(`idb-cover:catalog-cover:${releaseId}`), 'Catalog release must include IDB offline blob fallback');

// Case B: Completely offline (no savedAlbums HTTP URL), IDB cover_blob_key takes over immediately
const idbOnlyRelCandidates = coverArt.resolveReleaseCoverCandidates(releases[releaseId], {
  recordings,
  offlineIndex,
});
assert.equal(idbOnlyRelCandidates[0], `idb-cover:catalog-cover:${releaseId}`, 'Release must resolve IDB cover blob even without savedAlbums');

// Case C: Saved Offline shelf in composeMusicHome gets artwork for BOTH release card AND individual tracks
const composed = musicHome.composeMusicHome({
  locale: 'en-US',
  listeningHistory: [],
  recordings,
  releases,
  likedTracks: {},
  playlists: [],
  offlineIndex,
  savedAlbums,
  pinnedItems: [],
});
const savedOfflineShelf = composed.shelves.find((s) => s.id === 'local_saved_offline');
assert.ok(savedOfflineShelf, 'local_saved_offline shelf must be composed');
assert.equal(savedOfflineShelf.items[0].title, 'XSCAPE');
assert.equal(savedOfflineShelf.items[0].art?.path, '/api/music/catalog/art/xscape.jpg', 'Saved offline album card must have resolved artwork');
assert.equal(savedOfflineShelf.items[1].title, 'Chicago');
assert.equal(savedOfflineShelf.items[1].art?.path, '/api/music/catalog/art/xscape.jpg', 'Saved offline track linked to release via tracks[] must also inherit artwork');

// Case D: Offline track with NO release entry still preserves track-cover IDB fallback
const standaloneSong = musicHome.localSongFromRecording(
  recordings['rec:yt:chicago'],
  undefined,
  {
    recording_id: 'rec:yt:chicago',
    release_id: null,
    quality_profile: 'high',
    blob_key: 'blob:chi',
    cover_blob_key: null,
    telemetry: {},
    saved_at: 1000,
    byte_size: 1000,
    integrity_sha256: 'b'.repeat(64),
  },
);
assert.equal(standaloneSong.art?.path, 'idb-cover:track-cover:rec:yt:chicago');

// Case E: Non-offline track with no cover returns null (never emits spurious idb-cover URI)
assert.equal(musicHome.localSongFromRecording(recordings['rec:yt:chicago'], undefined, undefined).art, null);

// Case F: findReleaseForRecording matches unprefixed release_id against catalog:youtube_music: keys
assert.equal(
  coverArt.findReleaseForRecording('rec:yt:blue_gangsta', releases, { release_id: 'MPREb_xscape' })?.release_id,
  releaseId,
);

// 2. Static integration contracts across image primitives, write paths, Hub screens, and Player views
const mustContain = [
  ['frontend-mobile-preview/src/components/music/hub/parts/MusicCoverMosaic.tsx', 'resolveCoverUri'],
  ['frontend-mobile-preview/src/components/music/hub/parts/MusicSafeImage.tsx', 'fallbackSrc'],
  ['frontend-mobile-preview/src/services/musicAlbumDownload.ts', 'cacheRemoteCoverBlob'],
  ['frontend-mobile-preview/src/services/musicActions.ts', 'cacheRemoteCoverBlob'],
  ['frontend-mobile-preview/src/store/useMusicStore.ts', 'resolveRecordingCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/MusicLibraryRail.tsx', 'resolveReleaseCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx', 'resolvePlaylistCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicRelease.tsx', 'resolveReleaseCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx', 'resolvePlaylistCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicArtist.tsx', 'resolveReleaseCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicSearch.tsx', 'resolveRecordingCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/parts/MusicContextPanel.tsx', 'toIdbCoverUri'],
  ['frontend-mobile-preview/src/components/music/player/MusicPlayerBar.tsx', 'toIdbCoverUri'],
  ['frontend-mobile-preview/src/components/music/player/MusicNowPlaying.tsx', 'fallbackSrc={toIdbCoverUri'],
  ['frontend-mobile-preview/src/components/music/player/MusicDriveMode.tsx', 'fallbackSrc={toIdbCoverUri'],
  ['frontend-mobile-preview/src/components/music/player/MusicQueue.tsx', 'fallbackSrc={toIdbCoverUri'],
  ['frontend-mobile-preview/src/components/music/player/MusicPopoutMiniPlayer.tsx', 'fallbackSrc={toIdbCoverUri'],
];

for (const [relPath, token] of mustContain) {
  const txt = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  assert.ok(txt.includes(token), `Expected ${relPath} to reference ${token}`);
}

// Guard against hardcoded empty mosaic arrays in MusicLibrary Playlists tab
const libSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx'), 'utf8');
assert.ok(!libSrc.includes('covers={[]}'), 'MusicLibrary must not hardcode covers={[]}');

console.log('PASS: test_music_cover_resolver_unit.cjs (unified cover resolver, IDB blobs & all screen/player wiring verified)');
