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

// Old history rows stored a raw browse id. Reopening must preserve the exact edition
// even if the previous artwork URL has expired or no release was saved locally.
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

// Guard against hardcoded empty mosaic arrays in MusicLibrary Playlists tab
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
assert.equal(coverArt.findReleaseForRecording(firstRecording, editions,
  { release_id: wrongReleaseId }, 'missing-edition'), undefined);
assert.equal(coverArt.findSavedAlbumForRelease(releases[releaseId], [{
  title: releases[releaseId].album_title, artist_display: releases[releaseId].album_artist,
  release_id: wrongReleaseId,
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
const savedCover = { path: '/api/music/catalog/v1/youtube_music/art/ea_saved', role: 'cover', width: 544, height: 544 };
assert.deepEqual(coverArt.shareableSavedAlbumArtwork(requestedEdition, [
  { release_id: wrongReleaseId, art: { ...savedCover, path: '/api/music/wrong-cover' } },
  { release_id: releaseId, art: { ...savedCover, path: 'idb-cover:private' } },
  { release_id: releaseId, art: savedCover },
]), savedCover);
assert.equal(
  coverArt.getQueueCoverEdition({ kind: 'song', album_ref: requestedEdition, recording_id: firstRecording }, editions),
  requestedEdition,
);
const legacyOffline = { release_id: requestedEdition.id, recording_id: 'rec:youtube_music:legacy-track', cover_blob_key: 'legacy-cover' };
assert.ok(coverArt.offlineCoverBelongsToEdition(requestedEdition, legacyOffline));
assert.deepEqual(coverArt.editionRefFromOfflineCover(legacyOffline), requestedEdition);
assert.ok(!coverArt.offlineCoverBelongsToEdition({ ...requestedEdition, provider: 'another_catalog' }, legacyOffline));
assert.deepEqual(coverArt.exactEditionCoverCandidates(requestedEdition, { offlineIndex: { legacy: legacyOffline } }), [
  `idb-cover:catalog-cover:${releaseId}`, 'idb-cover:legacy-cover',
]);
const localEditionId = '722a96a9-817f-455f-8749-a107d4fca315';
const localOnlyOffline = { ...legacyOffline, release_id: localEditionId };
const restoredEntry = { ref: { kind: 'song', provider: 'youtube_music', id: 'track' }, release_id: localEditionId };
const restoredEdition = coverArt.getQueueCoverEdition(restoredEntry, {}, localOnlyOffline);
assert.deepEqual(restoredEdition, { kind: 'album', provider: 'device', id: localEditionId });
assert.ok(coverArt.offlineCoverBelongsToEdition(restoredEdition, localOnlyOffline));

async function testEditionRecovery() {
  let catalogCalls = 0;
  let libraryReads = 0;
  let allowOnline = true;
  let flushSafety;
  let successfulRefresh = false;
  let cachedAlbum = null;
  let expiredArtworkReads = 0;
  let refreshEntered;
  let continueRefresh;
  const stored = new Map();
  const notified = [];
  globalThis.Image = class FixtureImage {
    naturalWidth = 500;
    naturalHeight = 500;
    async decode() { if (!this.src.startsWith('blob:') && !this.src.startsWith('https://')) throw new Error('bad image'); }
    removeAttribute() { this.src = ''; }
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
  const coordinator = loadTsModule('frontend-mobile-preview/src/services/musicEditionCover.ts', {
    '../store/useMusicStore': { useMusicStore: { getState: () => ({}) } },
    '../store/useMusicPreferencesStore': {
      useMusicPreferencesStore: { getState: () => ({ offlineModeManual: false }), subscribe: () => {} },
    },
    './musicApi': { getCoverUrl: (id) => id, isMusicAccessDenied: () => false, rememberMusicAccess: () => {} },
    './musicMarket': { resolveEffectiveMusicMarket: () => 'BR' },
    './musicCatalogApi': {
      MusicCatalogApiError: CatalogError,
      decodeCatalogErrorDetail: (_, status) => String(status),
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
      getCoverBlobRevision: () => 0,
      notifyCoverBlobSaved: (key) => notified.push(key),
      resolveCoverUri: async (uri) => stored.has(coverArt.extractIdbCoverKey(uri)) ? 'blob:cached-cover' : null,
    },
    './musicOfflineDb': {
      findLocalSiblingCoverKey: async () => null,
      getCoverBlob: async (key) => stored.get(key),
      putRecoveredCoverBlob: async (cover) => { stored.set(cover.cover_key, cover); return true; },
      saveCoverAndLinkRecordingOffline: async () => [],
      saveCoverAndLinkReleaseOffline: async () => [],
    },
    './musicServerHealth': {
      canAttemptNetwork: () => true,
      getServerHealthSnapshot: () => ({ status: 'reachable', lastFailureAt: 0, consecutiveFailures: 0, recoveryEpoch: 0 }),
      reportNetworkFailure: () => {},
      reportNetworkSuccess: () => {},
      subscribeServerHealth: () => () => {},
    },
    './musicSafetyCleanup': {
      getMusicSafetyGeneration: () => 0, registerMusicSafetyCleanup: (cleanup) => { flushSafety = cleanup; },
    },
  });
  const signal = new AbortController().signal;
  const coverKey = `catalog-cover:${releaseId}`;
  const coverUri = `idb-cover:${coverKey}`;

  stored.set(coverKey, {});
  stored.set('valid-track-cover', {});
  assert.equal(await coordinator.findUsableEditionCover([coverUri, 'idb-cover:valid-track-cover'], false, signal,
    'idb-cover:valid-track-cover'), 'idb-cover:valid-track-cover', 'a new candidate does not replace a valid displayed cover');
  assert.equal(await coordinator.findUsableEditionCover(['/api/music/broken.jpg', coverUri], true, signal), coverUri);
  const imported = 'https://i.scdn.co/image/' + 'a'.repeat(40);
  assert.equal(await coordinator.findUsableEditionCover([imported], true, signal), imported);
  assert.equal(await coordinator.findUsableEditionCover([imported], false, signal), null);
  for (const invalid of ['https://i.ytimg.com/vi/example/default.jpg', imported + '?redirect=1',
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
  assert.equal(await initialDemand, null, 'the original consumer can leave before the response');
  assert.equal(await lateDemand, coverUri, 'a consumer arriving during cooldown joins the active request');
  assert.equal(expiredArtworkReads, 1, 'the expired proxy URI is checked once before recovery');
  assert.deepEqual(notified, [coverKey], 'the validated blob publishes its exact same edition key');
  allowOnline = false;
  assert.equal(await coordinator.findUsableEditionCover([coverUri], false, signal), coverUri);
  assert.equal(await coordinator.requestEditionCover(requestedEdition, 'en-US', signal), null);
  assert.equal(catalogCalls, 2, 'offline uses the persisted cover without catalog calls');

  // Quick Access shortcuts must preserve idb-cover:catalog-cover:... in coverCandidates even when HTTP coverUrl exists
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
  assert.ok(albumShortcut, 'buildQuickAccessShortcuts must emit album shortcut');
  assert.ok(
    Array.isArray(albumShortcut.coverCandidates) &&
      albumShortcut.coverCandidates.includes(`idb-cover:catalog-cover:${releaseId}`),
    'album shortcut coverCandidates must keep idb-cover fallback alongside HTTP URL',
  );

  // Static contracts for offline album covers, redundant Home banner removal, and iPhone offline strip placement
  const entityCardSrc = fs.readFileSync(
    path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/parts/MusicEntityCard.tsx'),
    'utf8',
  );
  assert.ok(entityCardSrc.includes('exactEditionCoverCandidates'), 'MusicEntityCard must resolve offline album edition covers');
  assert.ok(entityCardSrc.includes('orderEditionCoverUrls'), 'MusicEntityCard must order edition covers for offline playback');

  const homeSrc = fs.readFileSync(
    path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicHome.tsx'),
    'utf8',
  );
  assert.ok(!homeSrc.includes('t.states.offlineDesc'), 'MusicHome must not render redundant offlineDesc banner');

  const mobileNavSrc = fs.readFileSync(
    path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/MusicMobileNav.tsx'),
    'utf8',
  );
  const tabsIdx = mobileNavSrc.indexOf('music-hub-mobile-nav-tabs');
  const stripIdx = mobileNavSrc.indexOf('data-testid="music-offline-strip"');
  assert.ok(tabsIdx !== -1 && stripIdx > tabsIdx, 'MusicMobileNav must render offline strip underneath nav tabs');

  const shellSrc = fs.readFileSync(
    path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx'),
    'utf8',
  );
  assert.ok(
    shellSrc.includes("showOfflineStrip\n        ? 'calc(68px") || /showOfflineStrip\s*\?\s*'calc\(68px/.test(shellSrc),
    'MusicHubShell must expand --music-nav-height when mobile offline strip is shown',
  );
}

testEditionRecovery().then(
  () => console.log('PASS: test_music_cover_resolver_unit.cjs (exact edition, cache, recovery and offline)'),
  (error) => { console.error(error); process.exitCode = 1; },
);
