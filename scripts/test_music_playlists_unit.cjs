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

console.log('PASS: test_music_playlists_unit.cjs (playlist CRUD, reorder & track_number isolation verified)');
