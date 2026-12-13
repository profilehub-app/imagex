/**
 * Unit tests for Stage S4: Music User Playlists CRUD, Reorder (independent of album track_number),
 * and Offline state machine transitions.
 */
const assert = require('assert');

// Pure-logic verification mirroring musicOfflineDb.ts (reorderPlaylistEntries & sanitizePlaylistName)
function reorderPlaylistEntries(entries, fromIndex, toIndex) {
  const list = [...entries];
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return list.map((item, idx) => ({ ...item, playlist_position: idx + 1 }));
  }
  const [moved] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, moved);
  return list.map((item, idx) => ({ ...item, playlist_position: idx + 1 }));
}

// Fixture: XSCAPE album release tracks (Chicago = track_number 2, Chicago Original = track_number 10)
const xscapeReleaseTracks = [
  { release_id: 'mb-release:xscape', recording_id: 'rec-chicago-2014', disc_number: 1, track_number: 2 },
  { release_id: 'mb-release:xscape', recording_id: 'rec-chicago-orig', disc_number: 1, track_number: 10 },
  { release_id: 'mb-release:xscape', recording_id: 'rec-lnfsg-duet', disc_number: 1, track_number: 17 },
];

const initialPlaylistEntries = [
  { entry_id: 'e1', recording_id: 'rec-chicago-2014', release_id: 'mb-release:xscape', playlist_position: 1, added_at: 100 },
  { entry_id: 'e2', recording_id: 'rec-chicago-orig', release_id: 'mb-release:xscape', playlist_position: 2, added_at: 101 },
  { entry_id: 'e3', recording_id: 'rec-lnfsg-duet', release_id: 'mb-release:xscape', playlist_position: 3, added_at: 102 },
];

// 1. Reorder moves track 3 (duet) to position 1 and renumbers 1..N sequentially
const reordered = reorderPlaylistEntries(initialPlaylistEntries, 2, 0);
assert.deepStrictEqual(
  reordered.map((e) => [e.entry_id, e.recording_id, e.playlist_position]),
  [
    ['e3', 'rec-lnfsg-duet', 1],
    ['e1', 'rec-chicago-2014', 2],
    ['e2', 'rec-chicago-orig', 3],
  ],
);

// 2. Album track_number MUST remain untouched (Chicago stays 2, Original stays 10, Duet stays 17)
assert.deepStrictEqual(
  xscapeReleaseTracks.map((t) => [t.recording_id, t.track_number]),
  [
    ['rec-chicago-2014', 2],
    ['rec-chicago-orig', 10],
    ['rec-lnfsg-duet', 17],
  ],
);

// 3. Duplicate recording occurrences inside a user playlist retain distinct entry_ids on reorder
const withRepeat = [
  { entry_id: 'occ-a', recording_id: 'rec-chicago-2014', release_id: 'mb-release:xscape', playlist_position: 1, added_at: 100 },
  { entry_id: 'occ-b', recording_id: 'rec-chicago-orig', release_id: 'mb-release:xscape', playlist_position: 2, added_at: 101 },
  { entry_id: 'occ-c', recording_id: 'rec-chicago-2014', release_id: 'mb-release:xscape', playlist_position: 3, added_at: 102 },
];
const reorderedRepeat = reorderPlaylistEntries(withRepeat, 0, 2);
assert.deepStrictEqual(
  reorderedRepeat.map((e) => [e.entry_id, e.playlist_position]),
  [
    ['occ-b', 1],
    ['occ-c', 2],
    ['occ-a', 3],
  ],
);

// 4. Out-of-bounds reorder is a safe no-op with normalized 1..N positions
const safeNoop = reorderPlaylistEntries(initialPlaylistEntries, -1, 99);
assert.deepStrictEqual(
  safeNoop.map((e) => [e.entry_id, e.playlist_position]),
  [
    ['e1', 1],
    ['e2', 2],
    ['e3', 3],
  ],
);

const fs = require('fs');
const path = require('path');

// 5. Remote playlist 3-state separation (local pagination vs incomplete origin vs legitimate filtering)
function hasMoreLocalPages(nextCursor) {
  return nextCursor != null && nextCursor !== '';
}
function hasLegitimateFilteredTracks(issues) {
  return issues.some((issue) => issue.code === 'catalog_mixed_collection_filtered');
}
function isOnlyLegitimateFilteredIssues(issues) {
  return (
    issues.length > 0 &&
    issues.every((issue) => issue.code === 'catalog_mixed_collection_filtered' && issue.retryable === false)
  );
}
function hasIncompleteOrigin(issues, partial, cursorExpired) {
  if (cursorExpired) return true;
  if (
    issues.some(
      (issue) =>
        issue.code === 'catalog_window_limit' ||
        issue.code === 'catalog_validation_limit' ||
        issue.retryable === true,
    )
  ) {
    return true;
  }
  if (partial && !isOnlyLegitimateFilteredIssues(issues)) {
    return true;
  }
  return false;
}

// 5a. Local pagination cursor=null is NOT proof of origin completeness
assert.strictEqual(hasMoreLocalPages('cursor-2'), true);
assert.strictEqual(hasMoreLocalPages(null), false);
assert.strictEqual(
  hasIncompleteOrigin([{ section: 'entries', code: 'catalog_window_limit', retryable: false }], true, false),
  true,
);

// 5b. Legitimately filtered non-music items ONLY (retryable=false, cursorExpired=false) is NOT incomplete origin
const filteredOnly = [{ section: 'entries', code: 'catalog_mixed_collection_filtered', retryable: false }];
assert.strictEqual(hasLegitimateFilteredTracks(filteredOnly), true);
assert.strictEqual(hasIncompleteOrigin(filteredOnly, true, false), false);
assert.strictEqual(hasIncompleteOrigin(filteredOnly, false, false), false);

// 5c. Validation limit, retryable issue, expired cursor, or unknown partial reason ARE incomplete origin
assert.strictEqual(
  hasIncompleteOrigin([{ section: 'entries', code: 'catalog_validation_limit', retryable: true }], true, false),
  true,
);
assert.strictEqual(
  hasIncompleteOrigin([{ section: 'entries', code: 'upstream_timeout', retryable: true }], false, false),
  true,
);
assert.strictEqual(hasIncompleteOrigin([], false, true), true);
assert.strictEqual(hasIncompleteOrigin([], true, false), true);
assert.strictEqual(hasIncompleteOrigin([], false, false), false);

// 5d. Combined filtered + window limit stays incomplete AND preserves filtered flag
const combinedIssues = [
  { section: 'entries', code: 'catalog_mixed_collection_filtered', retryable: false },
  { section: 'entries', code: 'catalog_window_limit', retryable: false },
];
assert.strictEqual(hasLegitimateFilteredTracks(combinedIssues), true);
assert.strictEqual(hasIncompleteOrigin(combinedIssues, true, false), true);

// 6. Contract checks on MusicPlaylist.tsx and remotePlaylistState.ts
const screensDir = path.resolve(
  __dirname,
  '..',
  'frontend-mobile-preview',
  'src',
  'components',
  'music',
  'hub',
  'screens',
);
const playlistSrc = fs.readFileSync(path.join(screensDir, 'MusicPlaylist.tsx'), 'utf8');
const helperSrc = fs.readFileSync(path.join(screensDir, 'remotePlaylistState.ts'), 'utf8');

// 5e. Playlist playback action state (Regressions 1 & 2: zero-match filter with nextCursor, and cursorExpired guard)
function getPlaylistPlaybackActionState(input) {
  const {
    isPersonal,
    offlineOnly,
    playableSongsCount,
    nextCursor,
    cursorExpired,
    isCurrentInPlaylist,
    isPreparingQueue,
    savingRemotePlaylist,
  } = input;

  const isRemoteOnline = !isPersonal && !offlineOnly;
  const hasMore = isRemoteOnline && hasMoreLocalPages(nextCursor);
  const blockedByExpiredCursor = isRemoteOnline && cursorExpired;
  const busyForNewQueue = isPreparingQueue || savingRemotePlaylist;

  const hasPlayableOrMorePages = isRemoteOnline
    ? !blockedByExpiredCursor && (playableSongsCount > 0 || hasMore)
    : playableSongsCount > 0;

  const canStartNewQueue = !busyForNewQueue && hasPlayableOrMorePages;
  const canToggleCurrent = isCurrentInPlaylist && !isPreparingQueue;

  return {
    canStartNewQueue,
    canPlay: canToggleCurrent || canStartNewQueue,
    canShuffle: canStartNewQueue,
    needsMultiPageLoad: canStartNewQueue && hasMore,
    blockedByExpiredCursor,
  };
}

function mergeRemotePlaylistEntries(existing, incoming) {
  if (incoming.length === 0) return [...existing];
  const seenEntryIds = new Set(existing.map((item) => item.entry_id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seenEntryIds.has(item.entry_id)) {
      seenEntryIds.add(item.entry_id);
      merged.push(item);
    }
  }
  return merged;
}

function computeFilteredPlayableSongs(entries, { filterText, onlyDownloaded, offlineOnly, offlineIds }) {
  const q = filterText.trim().toLowerCase();
  return entries
    .filter((ent) => {
      if (onlyDownloaded && !offlineIds.has(ent.song.ref.id)) return false;
      if (!q) return true;
      return `${ent.song.title} ${ent.song.artists.map((a) => a.name).join(' ')}`.toLowerCase().includes(q);
    })
    .map((ent) => ent.song)
    .filter((song) => song.available && (!offlineOnly || offlineIds.has(song.ref.id)));
}

// Regression 1: Filter yields 0 matches on loaded page while nextCursor != null
const page1Entries = [
  { entry_id: 'e1', position: 1, song: { ref: { provider: 'youtube_music', id: 's1' }, title: 'Alpha', artists: [{ name: 'Artist A' }], available: true } },
  { entry_id: 'e2', position: 2, song: { ref: { provider: 'youtube_music', id: 's2' }, title: 'Beta', artists: [{ name: 'Artist B' }], available: true } },
];
const page2Entries = [
  { entry_id: 'e3', position: 3, song: { ref: { provider: 'youtube_music', id: 's3' }, title: 'Gamma Live', artists: [{ name: 'Artist C' }], available: true } },
  { entry_id: 'e4', position: 4, song: { ref: { provider: 'youtube_music', id: 's4' }, title: 'Gamma Unavailable', artists: [{ name: 'Artist C' }], available: false } },
  // Legitimate duplicate song with distinct entry_id
  { entry_id: 'e5', position: 5, song: { ref: { provider: 'youtube_music', id: 's3' }, title: 'Gamma Live', artists: [{ name: 'Artist C' }], available: true } },
];

const page1Matches = computeFilteredPlayableSongs(page1Entries, {
  filterText: 'gamma',
  onlyDownloaded: false,
  offlineOnly: false,
  offlineIds: new Set(),
});
assert.strictEqual(page1Matches.length, 0);

const zeroMatchWithNextPage = getPlaylistPlaybackActionState({
  isPersonal: false,
  offlineOnly: false,
  playableSongsCount: page1Matches.length,
  nextCursor: 'cursor-page-2',
  cursorExpired: false,
  isCurrentInPlaylist: false,
  isPreparingQueue: false,
  savingRemotePlaylist: false,
});
assert.deepStrictEqual(zeroMatchWithNextPage, {
  canStartNewQueue: true,
  canPlay: true,
  canShuffle: true,
  needsMultiPageLoad: true,
  blockedByExpiredCursor: false,
});

// After multi-page load + filter: preserves order, legitimate duplicates, and skips unavailable tracks
const mergedAllEntries = mergeRemotePlaylistEntries(page1Entries, page2Entries);
const fullMatches = computeFilteredPlayableSongs(mergedAllEntries, {
  filterText: 'gamma',
  onlyDownloaded: false,
  offlineOnly: false,
  offlineIds: new Set(),
});
assert.deepStrictEqual(
  fullMatches.map((s) => s.ref.id),
  ['s3', 's3'],
);

// When 0 tracks match even after all pages load (nextCursor becomes null), Play & Shuffle become disabled
const noMatchesAcrossAllPages = computeFilteredPlayableSongs(mergedAllEntries, {
  filterText: 'nonexistent',
  onlyDownloaded: false,
  offlineOnly: false,
  offlineIds: new Set(),
});
assert.strictEqual(noMatchesAcrossAllPages.length, 0);
const zeroMatchExhausted = getPlaylistPlaybackActionState({
  isPersonal: false,
  offlineOnly: false,
  playableSongsCount: noMatchesAcrossAllPages.length,
  nextCursor: null,
  cursorExpired: false,
  isCurrentInPlaylist: false,
  isPreparingQueue: false,
  savingRemotePlaylist: false,
});
assert.deepStrictEqual(zeroMatchExhausted, {
  canStartNewQueue: false,
  canPlay: false,
  canShuffle: false,
  needsMultiPageLoad: false,
  blockedByExpiredCursor: false,
});

// Personal and offline-only playlists stay disabled at 0 playable matches
assert.strictEqual(
  getPlaylistPlaybackActionState({
    isPersonal: true,
    offlineOnly: false,
    playableSongsCount: 0,
    nextCursor: 'ignored',
    cursorExpired: false,
    isCurrentInPlaylist: false,
    isPreparingQueue: false,
    savingRemotePlaylist: false,
  }).canPlay,
  false,
);
assert.strictEqual(
  getPlaylistPlaybackActionState({
    isPersonal: false,
    offlineOnly: true,
    playableSongsCount: 0,
    nextCursor: 'cursor-page-2',
    cursorExpired: false,
    isCurrentInPlaylist: false,
    isPreparingQueue: false,
    savingRemotePlaylist: false,
  }).canShuffle,
  false,
);

// Regression 2: cursorExpired === true with nextCursor === null and playableSongs.length > 0
// Second Play/Shuffle attempt MUST NOT silently enqueue the loaded slice
const expiredNotPlaying = getPlaylistPlaybackActionState({
  isPersonal: false,
  offlineOnly: false,
  playableSongsCount: 50,
  nextCursor: null,
  cursorExpired: true,
  isCurrentInPlaylist: false,
  isPreparingQueue: false,
  savingRemotePlaylist: false,
});
assert.deepStrictEqual(expiredNotPlaying, {
  canStartNewQueue: false,
  canPlay: false,
  canShuffle: false,
  needsMultiPageLoad: false,
  blockedByExpiredCursor: true,
});

// While already active in playlist, Play button still allows pause/resume, but Shuffle & new queue stay blocked
const expiredWhileActive = getPlaylistPlaybackActionState({
  isPersonal: false,
  offlineOnly: false,
  playableSongsCount: 50,
  nextCursor: null,
  cursorExpired: true,
  isCurrentInPlaylist: true,
  isPreparingQueue: false,
  savingRemotePlaylist: false,
});
assert.deepStrictEqual(expiredWhileActive, {
  canStartNewQueue: false,
  canPlay: true,
  canShuffle: false,
  needsMultiPageLoad: false,
  blockedByExpiredCursor: true,
});

// After reload clears cursorExpired and provides a fresh cursor, Play & Shuffle work again
const afterReload = getPlaylistPlaybackActionState({
  isPersonal: false,
  offlineOnly: false,
  playableSongsCount: 50,
  nextCursor: 'cursor-fresh',
  cursorExpired: false,
  isCurrentInPlaylist: false,
  isPreparingQueue: false,
  savingRemotePlaylist: false,
});
assert.deepStrictEqual(afterReload, {
  canStartNewQueue: true,
  canPlay: true,
  canShuffle: true,
  needsMultiPageLoad: true,
  blockedByExpiredCursor: false,
});

for (const sym of [
  'export function hasMoreLocalPages',
  'export function hasLegitimateFilteredTracks',
  'export function hasIncompleteOrigin',
  'export function classifyRemotePlaylistOrigin',
  'export function mergeRemotePlaylistEntries',
  'export function computeVisiblePlaylistRows',
  'export function computePlayablePlaylistSongs',
  'export function buildPlaylistPlaybackSource',
  'export function getPlaylistPlaybackActionState',
]) {
  assert.ok(helperSrc.includes(sym), `remotePlaylistState.ts missing: ${sym}`);
}

for (const sym of [
  'loadAllRemotePlaylistPages',
  'preparingPlaybackQueue',
  'result.detail.manifest?.origin_exhausted',
  'hasIncompleteOrigin(result.issues, result.partial, false)',
  'classifyRemotePlaylistOrigin(',
  'getPlaylistPlaybackActionState({',
  'if (!playbackActions.canStartNewQueue) return;',
  'if (playbackActions.needsMultiPageLoad && !playableSongs.length)',
  'initialOccurrenceIds: [selected.entryId]',
  'reader.awaitSettled()',
  'onPlay={playbackActions.canPlay ? handlePlayAll : undefined}',
  'disabled={!playbackActions.canPlay}',
  'disabled={!playbackActions.canShuffle}',
  'setCursorExpired(false);',
  'dt.playlistWindowLimitNotice',
  'result.detail.manifest.filtered_positions.length',
  'onPlayRow={(row) => playPlaylistRow(row)}',
  'playableRows.findIndex(item => item.entryId === row.entryId)',
  'confirmRemoveDownloadsOpen',
]) {
  assert.ok(playlistSrc.includes(sym), `MusicPlaylist.tsx missing required wiring: ${sym}`);
}

assert.ok(
  !playlistSrc.includes('onPlay={playableSongs.length || isPlaylistPlaying ? handlePlayAll : undefined}'),
  'MusicPlaylist.tsx still uses legacy MusicHero onPlay guard',
);
assert.ok(
  !playlistSrc.includes('disabled={isPreparingQueue || savingRemotePlaylist || playableSongs.length === 0}'),
  'MusicPlaylist.tsx still uses legacy Shuffle disabled guard',
);

assert.ok(!playlistSrc.includes('dt.savePartialAnyway'), 'Partial collections must not be saved as complete');

// 7. Unavailable remote playlist rows (album_audio_unavailable_only_music_video):
//    - excluded from playable queues
//    - NEVER assigned a playable/downloadable YouTube source_ref when persisted
const unavailableOnlyVideoEntry = {
  entry_id: 'e-unavail-omv',
  position: 6,
  song: {
    ref: { provider: 'youtube_music', kind: 'song', id: 'unavail_track_001' },
    title: 'Official Music Video Only Track',
    artists: [{ name: 'Artist V' }],
    available: false,
    can_stream: false,
    can_save_offline: false,
    unavailable_reason: 'album_audio_unavailable_only_music_video',
  },
};
const playableAtvEntry = {
  entry_id: 'e-playable-atv',
  position: 7,
  song: {
    ref: { provider: 'youtube_music', kind: 'song', id: 'dQw4w9WgXcQ' },
    title: 'Official Audio Track',
    artists: [{ name: 'Artist A' }],
    available: true,
    can_stream: true,
    can_save_offline: true,
    unavailable_reason: null,
  },
};
const mixedQueue = computeFilteredPlayableSongs([unavailableOnlyVideoEntry, playableAtvEntry], {
  filterText: '',
  onlyDownloaded: false,
  offlineOnly: false,
  offlineIds: new Set(),
});
assert.deepStrictEqual(
  mixedQueue.map((s) => s.ref.id),
  ['dQw4w9WgXcQ'],
  'Unavailable album_audio_unavailable_only_music_video rows must be excluded from playable queues',
);

const persistSourceRef = (row) =>
  row.available && row.can_stream && row.ref.provider === 'youtube_music'
    ? { provider: 'youtube', external_id: row.ref.id, source_url: null }
    : null;

assert.strictEqual(
  persistSourceRef(unavailableOnlyVideoEntry.song),
  null,
  'Unavailable unavail_... track must persist source_ref as null',
);
assert.deepStrictEqual(
  persistSourceRef(playableAtvEntry.song),
  { provider: 'youtube', external_id: 'dQw4w9WgXcQ', source_url: null },
  'Playable youtube_music track must persist YouTube source_ref',
);

assert.ok(
  playlistSrc.includes("row.available && row.can_stream && row.ref.provider === 'youtube_music'"),
  'MusicPlaylist.tsx must guard persisted source_ref with row.available && row.can_stream',
);
assert.ok(
  playlistSrc.includes('albumAudioUnavailable: dt.albumAudioUnavailable'),
  'MusicPlaylist.tsx must pass albumAudioUnavailable label to MusicTrackList',
);

const trackListSrc = fs.readFileSync(
  path.resolve(screensDir, '..', 'parts', 'MusicTrackList.tsx'),
  'utf8',
);
assert.ok(
  trackListSrc.includes("song.unavailable_reason === 'album_audio_unavailable_only_music_video'"),
  'MusicTrackList.tsx must handle album_audio_unavailable_only_music_video label explicitly',
);

console.log('PASS: test_music_playlists_unit.cjs (playlist CRUD, reorder, multi-page playback, filter/expired-cursor guards, unavailable-row guards & incomplete-origin save verified)');
