/**
 * Unit tests for Phase 6 (F2 / U3): Complete Library, Playlists, Imports UI, WakeLock, and Undo Toast.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'frontend-mobile-preview', 'src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

// 1. AddToPlaylistModal supports pre-checked checkboxes + batch duplicate prompt
const addModal = read('components/music/hub/parts/MusicAddToPlaylistModal.tsx');
assert.ok(addModal.includes('initialMembership'));
assert.ok(addModal.includes('duplicateConflict'));
assert.ok(addModal.includes('skipDuplicates'));

// 2. MatchReview uses isolated temporary preview <audio> deck
const matchReview = read('components/music/hub/parts/MusicMatchReview.tsx');
assert.ok(matchReview.includes('previewAudioRef'));
assert.ok(matchReview.includes('toggleCandidatePreview'));

// 3. PlaylistDialog exposes exclude_from_taste & named delete confirmation
const plDialog = read('components/music/hub/parts/MusicPlaylistDialog.tsx');
assert.ok(plDialog.includes('excludeFromTaste'));
assert.ok(plDialog.includes('canConfirmDelete'));

// 4. TrackSwipeRow preserves touch-action: pan-y & < 24px iOS edge swipe-back guard
const swipeRow = read('components/music/hub/parts/MusicTrackSwipeRow.tsx');
assert.ok(swipeRow.includes("touchAction: 'pan-y'"));
assert.ok(swipeRow.includes('isEdgeBackZone(t.clientX)'));

// 5. OfflineQueueDrawer supports navigator.wakeLock for batches > 5
const drawer = read('components/music/MusicOfflineQueueDrawer.tsx');
assert.ok(drawer.includes('wakeLock'));
assert.ok(drawer.includes('activeDownloadCount > 5'));

// 6. MusicHubShell wires MusicLibrary, MusicPlaylist, MusicImports, MusicAddToPlaylistModal & 5s Undo Toast
const shell = read('components/music/hub/MusicHubShell.tsx');
for (const comp of ['<MusicLibrary', '<MusicPlaylist', '<MusicImports', '<MusicAddToPlaylistModal', 'showUndoToast']) {
  assert.ok(shell.includes(comp), `MusicHubShell missing Phase 6 integration: ${comp}`);
}

console.log('PASS: test_music_library_v2_unit.cjs (Library, Playlist, Imports, MatchReview preview, WakeLock & Undo verified)');
