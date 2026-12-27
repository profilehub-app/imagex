/**
 * Unit & Contract Test: Unified Music Cover Resolution, Offline-First Priority,
 * decodeImage WebKit fallback, Layer 2 Persistent Cache integration, Backfill v3,
 * and useTrackCover without song.album.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, deps) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      jsx: relPath.endsWith('.tsx') ? ts.JsxEmit.React : undefined,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', compiled)(mod.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    throw new Error(`Unexpected dependency ${id} from ${relPath}`);
  }, mod);
  return mod.exports;
}

const coverArt = loadTsModule('frontend-mobile-preview/src/services/musicCoverArt.ts', {
  './musicApi': { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` },
});

// Similar names do not establish recording identity or the selected edition.
const identityRecording = {
  recording_id: 'rec:one', title: 'Same Song', track_artists: ['Artist'],
  source_ref: { provider: 'youtube_music', external_id: 'video-one' },
};
const otherHistory = { recording_id: 'rec:other', entity_key: 'other', title: 'Same Song',
  artist_display: 'Artist', art: { path: '/wrong', role: 'cover' }, ref: { provider: 'youtube_music', id: 'video-other' } };
assert.deepEqual(coverArt.resolveRecordingCoverCandidates(identityRecording, { listeningHistory: [otherHistory] }), []);
const sameHistory = { ...otherHistory, recording_id: 'rec:one', release_id: 'edition-two' };
const targetRelease = { release_id: 'edition-one', tracks: [{ recording_id: 'rec:one' }], cover_art: null };
assert.ok(!coverArt.resolveRecordingCoverCandidates(identityRecording, { release: targetRelease, listeningHistory: [sameHistory] }).includes('/wrong'));
const wrongOffline = { recording_id: 'rec:one', release_id: 'edition-two', cover_blob_key: 'wrong-cover' };
assert.ok(!coverArt.resolveReleaseCoverCandidates(targetRelease, { offlineIndex: [wrongOffline] }).includes('idb-cover:wrong-cover'));
assert.ok(!coverArt.resolveRecordingCoverCandidates(identityRecording, { release: targetRelease, offline: wrongOffline }).includes('idb-cover:wrong-cover'));

const playbackIdentity = loadTsModule('frontend-mobile-preview/src/services/musicPlaybackIdentity.ts', {});
const musicHome = loadTsModule('frontend-mobile-preview/src/services/musicHome.ts', {
  '../types/musicCatalog': { refKey: (ref) => `${ref.provider}:${ref.kind}:${ref.id}` },
  './musicApi': { getCoverUrl: (coverId) => `/api/music/metadata/covers/${coverId}` },
  './musicCoverArt': coverArt,
  './musicPlaybackIdentity': playbackIdentity,
});

// Old history rows stored a raw browse id. Reopening must preserve the exact edition.
const oldRow = { kind: 'song', recording_id: 'rec:one', entity_key: 'rec:one',
  ref: { provider: 'youtube_music', kind: 'song', id: 'AudioTrack1' },
  release_id: 'MPREb_target', art: { role: 'cover', path: '/expired' } };
for (const id of ['MPREb_target', 'catalog:youtube_music:MPREb_target']) {
  const restored = musicHome.localSongFromHistory({ ...oldRow, release_id: id }, {}, {}, {});
  assert.deepEqual(restored.album, { provider: 'youtube_music', kind: 'album', id: 'MPREb_target' });
}
const occurrence = { audio: { provider: 'youtube_music', id: 'AudioTrack1', edition_id: 'MPREb_target', version: 'Live' } };
const checkpoint = JSON.parse(JSON.stringify({ ...oldRow, release_id: 'MPREb_other', catalogOccurrence: occurrence,
  artOwner: { provider: 'youtube_music', kind: 'edition', id: 'MPREb_target', edition_id: 'MPREb_target' } }));
const resumed = musicHome.localSongFromHistory(checkpoint, {}, {}, {});
assert.equal(resumed.album.id, 'MPREb_target');
assert.equal(resumed.version_tag, 'Live');
assert.deepEqual(resumed.catalogOccurrence, occurrence);
assert.deepEqual(resumed.artOwner, checkpoint.artOwner);

// 1. Offline track & catalog release prioritize idb-cover:* over HTTP URLs!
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
    cover_url: '/api/music/catalog/art/bg.jpg',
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

// Case A: Known idb-cover:* MUST precede HTTP artwork in release, recording, and playlist resolvers
const relCandidates = coverArt.resolveReleaseCoverCandidates(releases[releaseId], {
  savedAlbums,
  recordings,
  offlineIndex,
});
assert.equal(relCandidates[0], `idb-cover:catalog-cover:${releaseId}`, 'Release must prioritize known idb-cover:* before HTTP artwork');
assert.ok(relCandidates.includes('/api/music/catalog/art/xscape.jpg'), 'Release must retain HTTP artwork as fallback');

const recCandidates = coverArt.resolveRecordingCoverCandidates(recordings['rec:yt:blue_gangsta'], {
  release: releases[releaseId],
  offline: offlineIndex['rec:yt:blue_gangsta'],
  savedAlbums,
});
assert.equal(recCandidates[0], `idb-cover:catalog-cover:${releaseId}`, 'Recording must prioritize known idb-cover:* before HTTP cover_url');

const playlistDisplay = coverArt.resolvePlaylistCoverDisplay({
  playlist_id: 'pl-1',
  title: 'My Playlist',
  cover_url: '/api/music/catalog/art/playlist.jpg',
  cover_blob_key: 'playlist-cover-1',
  entries: [],
});
assert.equal(playlistDisplay.covers[0], 'idb-cover:playlist-cover-1', 'Playlist must prioritize pl.cover_blob_key before pl.cover_url');
assert.equal(playlistDisplay.covers[1], '/api/music/catalog/art/playlist.jpg');

// orderEditionCoverUrls must normalize trusted external music CDN URLs to /api/music/metadata/external-cover?url=...
// and keep them eligible offline while blocking untrusted/ytimg URLs.
const spotifyCoverUrl = 'https://i.scdn.co/image/' + 'a'.repeat(40);
const spotifyCdnUrl = 'https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da841234';
const expectedSpotifyProxy = `/api/music/metadata/external-cover?url=${encodeURIComponent(spotifyCoverUrl)}`;
const expectedSpotifyCdnProxy = `/api/music/metadata/external-cover?url=${encodeURIComponent(spotifyCdnUrl)}`;
assert.equal(coverArt.toCacheableCoverProxyUrl(spotifyCoverUrl), expectedSpotifyProxy);
assert.equal(coverArt.toCacheableCoverProxyUrl(spotifyCdnUrl), expectedSpotifyCdnProxy);
assert.equal(coverArt.toCacheableCoverProxyUrl('https://i.ytimg.com/vi/abc123/default.jpg'), null);
assert.equal(coverArt.toCacheableCoverProxyUrl('http://i.scdn.co/image/' + 'a'.repeat(40)), null);
assert.equal(coverArt.toCacheableCoverProxyUrl('https://evil.example.org/cover.jpg'), null);
assert.equal(coverArt.normalizeMusicCoverUrl(spotifyCoverUrl), expectedSpotifyProxy);
assert.equal(coverArt.normalizeMusicCoverUrl('idb-cover:local-1'), 'idb-cover:local-1');

const orderedOffline = coverArt.orderEditionCoverUrls([
  spotifyCoverUrl,
  'https://i.ytimg.com/vi/abc123/default.jpg',
  'https://evil.example.org/cover.jpg',
  '/api/music/metadata/covers/' + 'b'.repeat(64) + '.jpg',
  'idb-cover:local-1',
], false);
assert.deepEqual(orderedOffline, [
  'idb-cover:local-1',
  expectedSpotifyProxy,
  '/api/music/metadata/covers/' + 'b'.repeat(64) + '.jpg?local_only=1',
]);

// Case B: Completely offline (no savedAlbums HTTP URL), IDB cover_blob_key takes over immediately
const idbOnlyRelCandidates = coverArt.resolveReleaseCoverCandidates(releases[releaseId], {
  recordings,
  offlineIndex,
});
assert.equal(idbOnlyRelCandidates[0], `idb-cover:catalog-cover:${releaseId}`);

// Case C: Saved Offline shelf gets local idb-cover:* artwork for BOTH release card AND linked track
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
assert.equal(savedOfflineShelf.items[0].art?.path, `idb-cover:catalog-cover:${releaseId}`);
assert.equal(savedOfflineShelf.items[1].title, 'Chicago');
assert.equal(savedOfflineShelf.items[1].art?.path, '/api/music/catalog/art/xscape.jpg', 'Track without own cover_blob_key inherits release HTTP artwork (and MusicTrackCover resolves offline edition cover)');

// Case D: Offline track with NO release entry still preserves track-cover IDB fallback
const standaloneSong = musicHome.localSongFromRecording(
  recordings['rec:yt:chicago'],
  undefined,
  offlineIndex['rec:yt:chicago'],
);
assert.equal(standaloneSong.art?.path, 'idb-cover:track-cover:rec:yt:chicago');

// Case E: Non-offline track with no cover returns null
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
  ['frontend-mobile-preview/src/store/useMusicStore.ts', 'findUnambiguousCoverRelease'],
  ['frontend-mobile-preview/src/components/music/hub/MusicLibraryRail.tsx', 'exactEditionCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx', 'resolvePlaylistCoverDisplay'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicRelease.tsx', 'useMusicEditionCover'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicPlaylist.tsx', 'resolvePlaylistCoverDisplay'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicArtist.tsx', 'resolveReleaseCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/screens/MusicSearch.tsx', 'resolveRecordingCoverCandidates'],
  ['frontend-mobile-preview/src/components/music/hub/parts/MusicContextPanel.tsx', 'toIdbCoverUri'],
  ...['MusicPlayerBar', 'MusicNowPlaying', 'MusicDriveMode', 'MusicQueue', 'MusicPopoutMiniPlayer', 'MusicAudioEngine']
    .map((player) => [`frontend-mobile-preview/src/components/music/player/${player}.tsx`, 'useMusicPlayerCover']),
];
for (const [relPath, token] of mustContain) {
  const txt = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  assert.ok(txt.includes(token), `Expected ${relPath} to reference ${token}`);
}
const libSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicLibrary.tsx'), 'utf8');
assert.ok(!libSrc.includes('covers={[]}'), 'MusicLibrary must not hardcode covers={[]}');

const requestedEdition = { kind: 'album', provider: 'youtube_music', id: 'MPREb_xscape' };
assert.ok(coverArt.sameCoverEdition(requestedEdition, { ...requestedEdition, id: releaseId }));
assert.ok(!coverArt.sameCoverEdition(requestedEdition, { ...requestedEdition, provider: 'another_catalog' }));

const wrongReleaseId = 'catalog:another_catalog:MPREb_xscape';
const firstRecording = releases[releaseId].tracks[0].recording_id;
const editions = {
  [wrongReleaseId]: { ...releases[releaseId], release_id: wrongReleaseId },
  ...releases,
};
assert.equal(coverArt.findUnambiguousCoverRelease(firstRecording, editions), undefined);
assert.equal(coverArt.findReleaseForRecording(firstRecording, editions), undefined);
assert.equal(coverArt.findReleaseForRecording(firstRecording, editions, { release_id: wrongReleaseId }, 'missing-edition'), undefined);
assert.equal(coverArt.findSavedAlbumForRelease(releases[releaseId], [{
  title: releases[releaseId].album_title, artist_display: releases[releaseId].album_artist, release_id: wrongReleaseId,
}]), undefined);
assert.deepEqual(coverArt.resolveRecordingCoverCandidates({
  ...recordings[firstRecording], cover_url: '/unscoped-cover',
}, {
  requestedReleaseId: releaseId, release: editions[wrongReleaseId],
  offline: { release_id: wrongReleaseId, cover_blob_key: 'other-cover' },
  listeningHistory: [{ recording_id: firstRecording, release_id: wrongReleaseId, art: { path: '/other' } }],
}), [`idb-cover:catalog-cover:${releaseId}`]);

const exact = coverArt.exactEditionCoverCandidates(requestedEdition, {
  releases: editions,
  savedAlbums: [{
    ref: { ...requestedEdition, provider: 'another_catalog' },
    release_id: wrongReleaseId,
    artist_display: releases[releaseId].album_artist,
    title: releases[releaseId].album_title,
    cover_blob_key: 'from-different-edition',
  }],
  offlineIndex: {
    [firstRecording]: { ...offlineIndex[firstRecording], release_id: wrongReleaseId, cover_blob_key: 'from-different-edition' },
  },
});
assert.deepEqual(exact, [`idb-cover:catalog-cover:${releaseId}`]);

// 3. Behavioral test: useTrackCover consults offlineIndex even when song.album === null
function testUseTrackCoverWithoutAlbum() {
  let capturedOptions = null;
  const fakeReact = {
    memo: (fn) => fn,
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
  };
  const fakeState = {
    offlineIndex: {
      'rec:youtube_music:single123': {
        recording_id: 'rec:youtube_music:single123',
        release_id: null,
        cover_blob_key: 'single-cover-key',
      },
    },
    recordings: {},
    entityAliases: {},
  };
  const trackCoverMod = loadTsModule('frontend-mobile-preview/src/components/music/hub/parts/MusicTrackCover.tsx', {
    react: fakeReact,
    '../../../../services/musicCoverArt': coverArt,
    '../../../../services/musicActions': { findLocalRecordingIdForSong: () => null },
    '../../../../hooks/useMusicEditionCover': {
      useMusicEditionCover: (opts) => { capturedOptions = opts; return opts.candidates[0] || null; },
      useMusicPlayerCover: () => null,
    },
    '../../../../store/useAppStore': { useAppStore: (sel) => sel({ settings: { language: 'en-US' } }) },
    '../../../../store/useMusicStore': { useMusicStore: (sel) => sel(fakeState) },
    './MusicCoverMosaic': { MusicCoverMosaic: () => null },
  });

  const resolved = trackCoverMod.useTrackCover({
    ref: { provider: 'youtube_music', kind: 'song', id: 'single123' },
    title: 'Offline Single',
    album: null,
    art: { role: 'cover', path: '/api/music/catalog/art/remote.jpg' },
  }, false);

  assert.ok(capturedOptions.candidates.includes('idb-cover:single-cover-key'), 'useTrackCover must include offline cover_blob_key with song.album === null');
  assert.ok(capturedOptions.candidates.includes('idb-cover:track-cover:rec:youtube_music:single123'), 'useTrackCover must include track-cover:<recording_id> with song.album === null');
  assert.equal(resolved, 'idb-cover:single-cover-key', 'useTrackCover must prioritize offline cover over remote art.path');
}
testUseTrackCoverWithoutAlbum();

// 4. Behavioral tests: musicCoverBlobCache (RAM -> Layer 2 -> network, stale-while-offline, no remoteFailedUntil offline)
async function testBlobCacheOfflineFirst() {
  let online = false;
  let serverCanAttempt = false;
  let fetchCalls = 0;
  let networkFailuresReported = 0;
  const persistent = new Map();
  let epoch = 1;
  const prevNav = globalThis.navigator;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  const prevImage = globalThis.Image;
  let objSeq = 0;
  URL.createObjectURL = () => `blob:test-${++objSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.Image = class MockBlobImage {
    constructor() { this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; }
    set src(v) {
      if (!v) return;
      queueMicrotask(() => { this.naturalWidth = 512; this.naturalHeight = 512; this.onload && this.onload(); });
    }
    decode() { return Promise.resolve(); }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return online; } },
  });
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(new Blob(['remote'], { type: 'image/jpeg' }), { status: 200 });
  };

  try {
    const blobCache = loadTsModule('frontend-mobile-preview/src/services/musicCoverBlobCache.ts', {
      './apiBase': { resolveApiUrl: (p) => p },
      './musicCoverArt': coverArt,
      './musicOfflineDb': {
        getCoverBlob: async () => undefined,
        putCoverBlob: async () => true,
        saveCoverAndLinkReleaseOffline: async () => [],
      },
      './musicPersistentCoverCache': {
        getPersistentCoverBlob: async (u) => persistent.get(u) || null,
        getPersistentCoverCacheEpoch: () => epoch,
        putPersistentCoverBlob: async (u, blob) => { persistent.set(u, { blob, stale: false }); return true; },
      },
      './musicSafetyCleanup': { getMusicSafetyGeneration: () => 0, registerMusicSafetyCleanup: () => {} },
      './musicServerHealth': {
        canAttemptNetwork: () => serverCanAttempt,
        reportNetworkFailure: () => { networkFailuresReported += 1; },
        reportNetworkSuccess: () => {},
      },
    });

    const missUrl = '/api/music/catalog/v1/youtube_music/art/miss-offline';
    const missResult = await blobCache.resolveSessionCoverUrl(missUrl);
    assert.equal(missResult, null);
    assert.equal(fetchCalls, 0, 'Offline miss must never fetch');
    assert.equal(networkFailuresReported, 0, 'Offline miss must never call reportNetworkFailure');

    // Now go online -> MUST succeed immediately (proving remoteFailedUntil was NOT poisoned!)
    online = true;
    serverCanAttempt = true;
    const recoveredUrl = await blobCache.resolveSessionCoverUrl(missUrl);
    assert.ok(recoveredUrl && recoveredUrl.startsWith('blob:test-'), 'Going online after offline miss must NOT hit a 30s remoteFailedUntil cooldown');
    assert.equal(fetchCalls, 1);

    // Go offline again with stale Layer 2 entry -> MUST serve immediately without fetch
    const staleUrl = '/api/music/catalog/v1/youtube_music/art/stale-offline';
    persistent.set(staleUrl, { blob: new Blob(['stale-data'], { type: 'image/jpeg' }), stale: true });
    online = false;
    serverCanAttempt = false;
    const staleResult = await blobCache.resolveSessionCoverUrl(staleUrl);
    assert.ok(staleResult && staleResult.startsWith('blob:test-'));
    assert.equal(fetchCalls, 1, 'Stale-while-offline must serve Layer 2 without fetching');

    // Trusted Spotify CDN URL passed raw -> normalized to /api/music/metadata/external-cover?url=...
    assert.equal(blobCache.isCacheableMusicCoverUrl(spotifyCoverUrl), true);
    assert.equal(blobCache.isCacheableMusicCoverUrl(expectedSpotifyProxy), true);
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    persistent.set(expectedSpotifyProxy, { blob: new Blob([jpegBytes], { type: 'image/jpeg' }), stale: false });
    const spotifyOfflineUrl = await blobCache.resolveSessionCoverUrl(spotifyCoverUrl);
    assert.ok(spotifyOfflineUrl && spotifyOfflineUrl.startsWith('blob:test-'), 'Spotify CDN URL must resolve from Layer 2 offline via external-cover proxy key');
    assert.equal(fetchCalls, 1, 'Layer 2 Spotify cover hit must not fetch');
    const cachedSpotifyBlob = blobCache.getCachedRemoteCoverBlob(spotifyCoverUrl);
    assert.ok(cachedSpotifyBlob && cachedSpotifyBlob.size > 0, 'getCachedRemoteCoverBlob must accept raw Spotify CDN URL');

    // cacheRemoteCoverBlob must reuse Layer 2 external-cover proxy without issuing a network fetch
    const savedSpotify = await blobCache.cacheRemoteCoverBlob(spotifyCoverUrl, 'track-cover:spotify-1');
    assert.ok(savedSpotify && savedSpotify.coverKey === 'track-cover:spotify-1');
    assert.equal(fetchCalls, 1, 'cacheRemoteCoverBlob must reuse Layer 2 external-cover hit without fetching');
  } finally {
    globalThis.Image = prevImage;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
  }
}

// 5. Behavioral tests: decodeImage() WebKit fallback (decode() rejects, onload succeeds, NO 60s cooldown on blob:),
//    getImmediateEditionCover/findUsableEditionCover Layer 2 offline hits, AND Backfill v3 ignoring lying 'healed' + >440KB renormalization
async function testEditionRecoveryAndBackfillV3() {
  let catalogCalls = 0;
  let libraryReads = 0;
  let allowOnline = true;
  let serverReachable = true;
  let flushSafety;
  let successfulRefresh = false;
  let cachedAlbum = null;
  let expiredArtworkReads = 0;
  let refreshEntered;
  let continueRefresh;
  let rejectDecodeOnceForBlob = true;
  let imageCreateCount = 0;
  let renormalizedCalls = 0;
  const stored = new Map();
  const notified = [];
  const persistent = new Map();
  const fakeLocalStorage = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => fakeLocalStorage.has(k) ? fakeLocalStorage.get(k) : null,
    setItem: (k, v) => { fakeLocalStorage.set(k, String(v)); },
    removeItem: (k) => { fakeLocalStorage.delete(k); },
  };

  globalThis.Image = class FixtureImage {
    constructor() {
      imageCreateCount += 1;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.complete = false;
      this.onload = null;
      this.onerror = null;
      this._src = '';
    }
    set src(val) {
      this._src = val;
      if (!val) return;
      queueMicrotask(() => {
        if (val.startsWith('blob:') || val.startsWith('https://i.scdn.co/')) {
          this.naturalWidth = 500;
          this.naturalHeight = 500;
          this.complete = true;
          if (val === 'blob:flaky-first' && rejectDecodeOnceForBlob) {
            rejectDecodeOnceForBlob = false;
            // First call: fails both onload & decode -> must NOT record 60s negative cooldown for blob:
            this.naturalWidth = 0;
            this.naturalHeight = 0;
            this.onerror && this.onerror();
            return;
          }
          this.onload && this.onload();
        } else {
          this.naturalWidth = 0;
          this.naturalHeight = 0;
          this.complete = true;
          this.onerror && this.onerror();
        }
      });
    }
    get src() { return this._src; }
    async decode() {
      // Simulate iOS WebKit rejecting decode() on blob: URLs even when onload succeeds!
      if (this._src.startsWith('blob:')) throw new Error('The source image cannot be decoded.');
      if (!this._src.startsWith('https://i.scdn.co/')) throw new Error('bad image');
    }
    removeAttribute() { this._src = ''; }
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { get onLine() { return allowOnline; } },
  });
  globalThis.fetch = async (url) => {
    if (url.includes('/metadata/releases/')) {
      libraryReads += 1;
      return new Response(null, { status: 404 });
    }
    if (url.endsWith('/art/ea_expired')) {
      expiredArtworkReads += 1;
      return Response.json({ detail: 'catalog_upstream_invalid' }, { status: 502 });
    }
    return new Response(new Blob(['recovered'], { type: 'image/png' }));
  };
  class CatalogError extends Error {
    constructor(status) { super(String(status)); this.status = status; }
  }
  const fakeMusicStoreState = {
    offlineIndex: {},
    recordings: {},
    releases: {},
    savedAlbums: [],
    likedTracks: {},
    playlists: {},
  };
  const coordinator = loadTsModule('frontend-mobile-preview/src/services/musicEditionCover.ts', {
    '../store/useMusicStore': { useMusicStore: { getState: () => fakeMusicStoreState, setState: () => {} } },
    '../store/useMusicPreferencesStore': {
      useMusicPreferencesStore: { getState: () => ({ offlineModeManual: false }), subscribe: () => {} },
    },
    './musicApi': { getCoverUrl: (id) => id, isMusicAccessDenied: () => false, rememberMusicAccess: () => {} },
    './musicMarket': { resolveEffectiveMusicMarket: () => 'BR' },
    './musicCatalogApi': {
      MusicCatalogApiError: CatalogError,
      decodeCatalogErrorDetail: (_, status) => String(status),
      getCatalogSong: async () => null,
      readCachedCatalogAlbum: async () => cachedAlbum,
      getCollectionManifest: async (kind, provider, id) => {
        assert.strictEqual(kind, 'album');
        catalogCalls += 1;
        if (!successfulRefresh) throw new CatalogError(503);
        if (refreshEntered) {
          await new Promise((resolve) => {
            continueRefresh = resolve;
            refreshEntered();
          });
        }
        return { freshness: 'fresh', data: { album: {
          ref: { kind: 'album', provider, id },
          art: { role: 'cover', path: '/api/music/catalog/v1/youtube_music/art/ea_recovered' },
        } } };
      },
    },
    './musicCoverArt': coverArt,
    './musicCoverBlobCache': {
      getCachedSessionCoverUrl: (u) => persistent.has(u) && persistent.get(u).ram ? 'blob:cached-ram' : null,
      getCachedResolvedCoverUrl: (u) => stored.has(coverArt.extractIdbCoverKey(u)) ? 'blob:cached-cover' : null,
      getCoverBlobRevision: () => 0,
      isCacheableMusicCoverUrl: (u) => Boolean(u && /^\/api\/music\/(?:catalog\/v1\/|metadata\/(?:covers\/|external-cover\?url=))/.test(u)),
      notifyCoverBlobSaved: (key) => notified.push(key),
      registerCoverOfflineModeReader: () => {},
      resolveCoverUri: async (uri) => {
        const k = coverArt.extractIdbCoverKey(uri);
        if (k === 'flaky-blob') return 'blob:flaky-first';
        return stored.has(k) ? 'blob:cached-cover' : null;
      },
      resolveSessionCoverUrl: async (u) => persistent.has(u) ? 'blob:layer2-hit' : null,
    },
    './musicOfflineDb': {
      findLocalSiblingCoverKey: async () => null,
      getCoverBlob: async (key) => stored.get(key),
      normalizeCoverBlobForStorage: async (blob) => {
        renormalizedCalls += 1;
        return new Blob([new Uint8Array(64 * 1024)], { type: 'image/jpeg' });
      },
      putRecording: async () => {},
      putRecoveredCoverBlob: async (cover) => { stored.set(cover.cover_key, cover); return true; },
      saveCoverAndLinkRecordingOffline: async (recId, cover) => { stored.set(cover.cover_key, cover); return []; },
      saveCoverAndLinkReleaseOffline: async (relId, cover) => { stored.set(cover.cover_key, cover); return []; },
    },
    './musicPersistentCoverCache': {
      getPersistentCoverBlob: async (u) => persistent.get(u) || null,
      hasPersistentCoverHitSync: (u) => persistent.has(u),
    },
    './musicServerHealth': {
      canAttemptNetwork: () => serverReachable,
      getServerHealthSnapshot: () => ({ status: serverReachable ? 'reachable' : 'unreachable', lastFailureAt: 0, consecutiveFailures: 0, recoveryEpoch: 0 }),
      reportNetworkFailure: () => {},
      reportNetworkSuccess: () => {},
      subscribeServerHealth: () => () => {},
    },
    './musicSafetyCleanup': {
      getMusicSafetyGeneration: () => 0, registerMusicSafetyCleanup: (cleanup) => { flushSafety = cleanup; },
    },
  });

  try {
    const signal = new AbortController().signal;
    const coverKey = `catalog-cover:${releaseId}`;
    const coverUri = `idb-cover:${coverKey}`;

    // Test decodeImage WebKit fallback: decode() throws on blob: URLs, yet onload succeeds!
    stored.set(coverKey, { cover_key: coverKey, blob: new Blob(['ok'], { type: 'image/jpeg' }) });
    stored.set('valid-track-cover', { cover_key: 'valid-track-cover', blob: new Blob(['ok'], { type: 'image/jpeg' }) });
    assert.equal(
      await coordinator.findUsableEditionCover([coverUri, 'idb-cover:valid-track-cover'], false, signal, 'idb-cover:valid-track-cover'),
      'idb-cover:valid-track-cover',
      'decodeImage must succeed via onload even when image.decode() rejects on blob:',
    );

    // Test NO 60s negative cooldown on blob: URLs!
    const flakyFirst = await coordinator.findUsableEditionCover(['idb-cover:flaky-blob'], false, signal);
    assert.equal(flakyFirst, null);
    const flakySecond = await coordinator.findUsableEditionCover(['idb-cover:flaky-blob'], false, signal);
    assert.equal(flakySecond, 'idb-cover:flaky-blob', 'blob: URL must NOT be poisoned by a 60s negative cooldown');

    // Test Layer 2 offline hit in getImmediateEditionCover & findUsableEditionCover
    const layer2Url = '/api/music/catalog/v1/youtube_music/art/cached-l2';
    persistent.set(layer2Url, { blob: new Blob(['l2'], { type: 'image/jpeg' }), stale: true });
    assert.equal(coordinator.getImmediateEditionCover([layer2Url], false), layer2Url, 'getImmediateEditionCover must return Layer 2 hit even offline');
    assert.equal(await coordinator.findUsableEditionCover([layer2Url], false, signal), layer2Url, 'findUsableEditionCover must return Layer 2 hit even offline');

    // Test imported art (now routed through same-origin /api/music/metadata/external-cover proxy!) & exact edition recovery
    assert.equal(await coordinator.findUsableEditionCover(['/api/music/broken.jpg', coverUri], true, signal), coverUri);
    const imported = 'https://i.scdn.co/image/' + 'a'.repeat(40);
    const importedProxy = `/api/music/metadata/external-cover?url=${encodeURIComponent(imported)}`;
    persistent.set(importedProxy, { blob: new Blob(['sp'], { type: 'image/jpeg' }), stale: false });
    assert.equal(await coordinator.findUsableEditionCover([imported], true, signal), importedProxy);
    assert.equal(await coordinator.findUsableEditionCover([imported], false, signal), importedProxy, 'Cached Spotify proxy cover must remain usable offline');
    persistent.delete(importedProxy);
    assert.equal(await coordinator.findUsableEditionCover([imported], false, signal), null);
    for (const invalid of ['https://i.ytimg.com/vi/example/default.jpg',
      imported.replace('i.scdn.co', 'i.scdn.co.example.org')]) {
      assert.equal(await coordinator.findUsableEditionCover([invalid], true, signal), null);
    }
    assert.equal(await coordinator.requestEditionCover(requestedEdition, 'en-US', signal), coverUri);
    assert.equal(catalogCalls + libraryReads, 0, 'a usable IDB cover needs zero lookups');
    stored.clear();

    await Promise.all([
      coordinator.requestEditionCover(requestedEdition, 'en-US', signal),
      coordinator.requestEditionCover(requestedEdition, 'en-US', signal),
    ]);
    assert.equal(await coordinator.requestEditionCover(requestedEdition, 'en-US', signal), null);
    assert.equal(catalogCalls, 1, 'player, album and remount share the failed attempt and its cooldown');
    flushSafety();

    successfulRefresh = true;
    cachedAlbum = {
      ref: requestedEdition,
      art: { role: 'cover', path: '/api/music/catalog/v1/youtube_music/art/ea_expired' },
    };
    const started = new Promise((resolve) => { refreshEntered = resolve; });
    const owner = new AbortController();
    const initialDemand = coordinator.requestEditionCover(requestedEdition, 'en-US', owner.signal);
    await started;
    const lateDemand = coordinator.requestEditionCover(requestedEdition, 'en-US', signal);
    owner.abort();
    continueRefresh();
    assert.equal(await initialDemand, null);
    assert.equal(await lateDemand, coverUri);
    assert.equal(expiredArtworkReads, 1);
    assert.deepEqual(notified, [coverKey]);

    allowOnline = false;
    serverReachable = false;
    assert.equal(await coordinator.findUsableEditionCover([coverUri], false, signal), coverUri);
    assert.equal(await coordinator.requestEditionCover(requestedEdition, 'en-US', signal), null);
    assert.equal(catalogCalls, 2);

    // Test Backfill v4 on a FRESH module instance (simulating cold upgrade from v1/v2/v3 -> v4):
    // ignores lying 'healed' in localStorage when blob missing in IDB,
    // cleans up v1/v2/v3 keys, recovers Spotify CDN via external-cover proxy,
    // resolves cover_url: null via getCatalogSong, re-normalizes > 440 KB cover,
    // AND runs Pass C to resolve + warm liked tracks!
    fakeLocalStorage.set('imagex_music_cover_heal_v1', JSON.stringify({ old: true }));
    fakeLocalStorage.set('imagex_music_cover_heal_v2', JSON.stringify({ old: true }));
    fakeLocalStorage.set('imagex_music_cover_heal_v3', JSON.stringify({ old: true }));
    fakeLocalStorage.set('imagex_music_cover_heal_v4', JSON.stringify({
      'orphan:rec-missing-idb': { status: 'healed', updatedAt: Date.now(), nextRetryAt: -1, attempts: 1, v: 4 },
      'orphan:rec-oversized': { status: 'healed', updatedAt: Date.now(), nextRetryAt: -1, attempts: 1, v: 4 },
    }));
    const l2OrphanUrl = '/api/music/catalog/v1/youtube_music/art/orphan-l2';
    persistent.set(l2OrphanUrl, { blob: new Blob(['l2-bytes'], { type: 'image/jpeg' }), stale: false });
    stored.set('track-cover:rec-oversized', {
      cover_key: 'track-cover:rec-oversized',
      blob: new Blob([new Uint8Array(500 * 1024)], { type: 'image/jpeg' }),
      mime_type: 'image/jpeg',
      width: 1000,
      height: 1000,
    });
    const spotifyOrphanUrl = 'https://i.scdn.co/image/' + 'c'.repeat(40);
    const spotifyOrphanProxy = `/api/music/metadata/external-cover?url=${encodeURIComponent(spotifyOrphanUrl)}`;
    const ytNullResolvedArt = '/api/music/catalog/v1/youtube_music/art/ea_yt_null_resolved';
    const likedWarmUrl = '/api/music/catalog/v1/youtube_music/art/ea_liked_warm';
    const catalogSongCalls = [];
    const warmedUrls = [];
    const putRecordings = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (url === spotifyOrphanProxy || url === ytNullResolvedArt) {
        return new Response(new Blob(['proxy-bytes'], { type: 'image/jpeg' }), { status: 200 });
      }
      return prevFetch(url);
    };
    fakeMusicStoreState.offlineIndex = {
      'rec-missing-idb': { recording_id: 'rec-missing-idb', release_id: null, cover_blob_key: null },
      'rec-oversized': { recording_id: 'rec-oversized', release_id: null, cover_blob_key: 'track-cover:rec-oversized' },
      'rec-spotify-orphan': { recording_id: 'rec-spotify-orphan', release_id: null, cover_blob_key: null },
      'rec:yt:ytNull999': { recording_id: 'rec:yt:ytNull999', release_id: null, cover_blob_key: null },
    };
    fakeMusicStoreState.recordings = {
      'rec-missing-idb': { recording_id: 'rec-missing-idb', cover_url: l2OrphanUrl },
      'rec-oversized': { recording_id: 'rec-oversized', cover_url: null },
      'rec-spotify-orphan': { recording_id: 'rec-spotify-orphan', cover_url: spotifyOrphanUrl },
      'rec:yt:ytNull999': { recording_id: 'rec:yt:ytNull999', cover_url: null, source_ref: { provider: 'youtube_music', external_id: 'ytNull999' } },
      'rec-liked-warm': { recording_id: 'rec-liked-warm', cover_url: likedWarmUrl },
    };
    fakeMusicStoreState.likedTracks = {
      'rec-liked-warm': { recording_id: 'rec-liked-warm', liked_at: Date.now() },
    };
    allowOnline = true;
    serverReachable = true;

    const freshCoordinator = loadTsModule('frontend-mobile-preview/src/services/musicEditionCover.ts', {
      '../store/useMusicStore': {
        useMusicStore: {
          getState: () => fakeMusicStoreState,
          setState: (updater) => {
            const patch = typeof updater === 'function' ? updater(fakeMusicStoreState) : updater;
            Object.assign(fakeMusicStoreState, patch);
          },
        },
      },
      '../store/useMusicPreferencesStore': {
        useMusicPreferencesStore: { getState: () => ({ offlineModeManual: false }), subscribe: () => {} },
      },
      './musicApi': { getCoverUrl: (id) => id, isMusicAccessDenied: () => false, rememberMusicAccess: () => {} },
      './musicMarket': { resolveEffectiveMusicMarket: () => 'BR' },
      './musicCatalogApi': {
        MusicCatalogApiError: CatalogError,
        decodeCatalogErrorDetail: (_, status) => String(status),
        getCatalogSong: async (_provider, videoId) => {
          catalogSongCalls.push(videoId);
          return { data: { art: { role: 'cover', path: ytNullResolvedArt } } };
        },
        readCachedCatalogAlbum: async () => cachedAlbum,
        getCollectionManifest: async () => ({ freshness: 'fresh', data: { album: null } }),
      },
      './musicCoverArt': coverArt,
      './musicCoverBlobCache': {
        getCachedSessionCoverUrl: () => null,
        getCachedResolvedCoverUrl: () => null,
        getCoverBlobRevision: () => 0,
        isCacheableMusicCoverUrl: (u) => Boolean(u && /^\/api\/music\/(?:catalog\/v1\/|metadata\/(?:covers\/|external-cover\?url=))/.test(u)),
        notifyCoverBlobSaved: (key) => notified.push(key),
        registerCoverOfflineModeReader: () => {},
        resolveCoverUri: async () => null,
        resolveSessionCoverUrl: async (u) => { warmedUrls.push(u); return 'blob:warmed'; },
      },
      './musicOfflineDb': {
        findLocalSiblingCoverKey: async () => null,
        getCoverBlob: async (key) => stored.get(key),
        normalizeCoverBlobForStorage: async () => {
          renormalizedCalls += 1;
          return new Blob([new Uint8Array(64 * 1024)], { type: 'image/jpeg' });
        },
        putRecording: async (rec) => { putRecordings.push(rec); },
        putRecoveredCoverBlob: async (cover) => { stored.set(cover.cover_key, cover); return true; },
        saveCoverAndLinkRecordingOffline: async (recId, cover) => { stored.set(cover.cover_key, cover); return []; },
        saveCoverAndLinkReleaseOffline: async (relId, cover) => { stored.set(cover.cover_key, cover); return []; },
      },
      './musicPersistentCoverCache': {
        getPersistentCoverBlob: async (u) => persistent.get(u) || null,
        hasPersistentCoverHitSync: (u) => persistent.has(u),
      },
      './musicServerHealth': {
        canAttemptNetwork: () => serverReachable,
        getServerHealthSnapshot: () => ({ status: serverReachable ? 'reachable' : 'unreachable', lastFailureAt: 0, consecutiveFailures: 0, recoveryEpoch: 0 }),
        reportNetworkFailure: () => {},
        reportNetworkSuccess: () => {},
        subscribeServerHealth: () => () => {},
      },
      './musicSafetyCleanup': {
        getMusicSafetyGeneration: () => 0, registerMusicSafetyCleanup: () => {},
      },
    });

    const repairRes = await freshCoordinator.repairOfflineCoversNow('en-US');
    globalThis.fetch = prevFetch;
    assert.equal(fakeLocalStorage.has('imagex_music_cover_heal_v1'), false, 'v1 heal journal must be removed');
    assert.equal(fakeLocalStorage.has('imagex_music_cover_heal_v2'), false, 'v2 heal journal must be removed');
    assert.equal(fakeLocalStorage.has('imagex_music_cover_heal_v3'), false, 'v3 heal journal must be removed');
    assert.equal(repairRes.checkedOrphans, 4);
    assert.equal(repairRes.healedLocal, 1, 'Lying healed entry missing from IDB must be repaired from Layer 2');
    assert.equal(repairRes.healedNetwork, 2, 'Pass B must heal both Spotify CDN orphan and null cover_url YouTube orphan');
    assert.equal(repairRes.renormalized, 1, 'Oversized >440KB cover must be renormalized locally');
    assert.equal(renormalizedCalls, 1);
    assert.equal(repairRes.remainingMissing, 0);
    assert.ok(stored.has('track-cover:rec-missing-idb'), 'Recovered orphan blob must be persisted to IDB');
    assert.ok(stored.has('track-cover:rec-spotify-orphan'), 'Spotify CDN orphan blob must be persisted to IDB via proxy');
    assert.ok(stored.has('track-cover:rec:yt:ytNull999'), 'Null cover_url YouTube orphan must be persisted via getCatalogSong');
    assert.deepEqual(catalogSongCalls, ['ytNull999']);
    assert.ok(putRecordings.some((r) => r.recording_id === 'rec:yt:ytNull999' && r.cover_url === ytNullResolvedArt), 'Discovered cover_url must be persisted to IDB recording');
    assert.ok(warmedUrls.includes(likedWarmUrl), 'Pass C must warm liked track cover in Layer 2');
    assert.equal(stored.get('track-cover:rec-oversized').blob.size, 64 * 1024);

    // Quick Access shortcuts preserve idb-cover:catalog-cover:...
    const shortcuts = musicHome.buildQuickAccessShortcuts({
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
    const albumShortcut = shortcuts.find((s) => s.kind === 'album' && s.entityId === releaseId);
    assert.ok(albumShortcut);
    assert.ok(
      Array.isArray(albumShortcut.coverCandidates) &&
      albumShortcut.coverCandidates.includes(`idb-cover:catalog-cover:${releaseId}`),
    );

    // Static UI contracts
    const entityCardSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicEntityCard.tsx'), 'utf8');
    assert.ok(entityCardSrc.includes('exactEditionCoverCandidates'));
    assert.ok(entityCardSrc.includes('orderEditionCoverUrls'));

    const homeSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicHome.tsx'), 'utf8');
    assert.ok(!homeSrc.includes('t.states.offlineDesc'));

    const mobileNavSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/MusicMobileNav.tsx'), 'utf8');
    const tabsIdx = mobileNavSrc.indexOf('music-hub-mobile-nav-tabs');
    const stripIdx = mobileNavSrc.indexOf('data-testid="music-offline-strip"');
    assert.ok(tabsIdx !== -1 && stripIdx > tabsIdx);

    const shellSrc = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx'), 'utf8');
    assert.ok(shellSrc.includes("showOfflineStrip\n        ? 'calc(68px") || /showOfflineStrip\s*\?\s*'calc\(68px/.test(shellSrc));
  } finally {
    globalThis.localStorage = prevLS;
  }
}

(async () => {
  await testBlobCacheOfflineFirst();
  await testEditionRecoveryAndBackfillV3();
})().then(
  () => console.log('PASS: test_music_cover_resolver_unit.cjs (offline-first, Layer 2, decodeImage WebKit fallback, useTrackCover, backfill v3)'),
  (error) => { console.error(error); process.exitCode = 1; },
);
