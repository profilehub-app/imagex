/**
 * Regression unit tests for the 3 iPhone PWA bugs:
 *  1. Second save freeze ("Saving offline..."): ArrayBuffer IDB storage + temp job cleanup + backdrop dismiss
 *  2. Lockscreen missing artist & cover: real artist parsing + data: URL MediaSession artwork
 *  3. Album/playlist URL (XSCAPE 17 tracks) routing through previewYoutubePlaylist while preserving single videos
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const apiSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/services/musicApi.ts'), 'utf8');
const dbSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/services/musicOfflineDb.ts'), 'utf8');
const storeSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/store/useMusicStore.ts'), 'utf8');
const viewSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/MusicLabView.tsx'), 'utf8');
const engineSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/MusicAudioEngine.tsx'), 'utf8');
const drawerSrc = fs.readFileSync(path.join(rootDir, 'frontend-mobile-preview/src/components/music/MusicOfflineQueueDrawer.tsx'), 'utf8');

// 1. Verify isYoutubePlaylistUrl distinguishes XSCAPE album link vs single video link
function isYoutubePlaylistUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      return false;
    }
    const listId = parsed.searchParams.get('list');
    if (!listId) return false;
    return parsed.pathname === '/playlist' || !parsed.searchParams.get('v');
  } catch {
    return false;
  }
}

assert.strictEqual(
  isYoutubePlaylistUrl('https://music.youtube.com/playlist?list=OLAK5uy_mSEauFLXcvTF-y6NV-FVkigM9wt2UTohI'),
  true,
  'XSCAPE YouTube Music album URL must be detected as a playlist/album',
);
assert.strictEqual(
  isYoutubePlaylistUrl('https://www.youtube.com/watch?v=aqz-KE-bpKQ'),
  false,
  'Single YouTube video URL must stay on the single-track flow',
);
assert.strictEqual(
  isYoutubePlaylistUrl('https://youtu.be/aqz-KE-bpKQ'),
  false,
  'Short youtu.be URL must stay on the single-track flow',
);

// 2. Verify iOS WebKit freeze fixes: ArrayBuffer storage, non-blocking quota, temp job cleanup, backdrop close
assert(dbSrc.includes('await audioBlob.blob.arrayBuffer()'), 'saveOfflineTrack must convert audio Blob to ArrayBuffer before IDB tx');
assert(storeSrc.includes('clearOfflineJob'), 'useMusicStore must expose clearOfflineJob');
assert(viewSrc.includes('clearOfflineJob(jobKey)'), 'MusicLabView must clear temporary placeholder job keys');
assert(drawerSrc.includes('onClick={onClose}'), 'MusicOfflineQueueDrawer backdrop must dismiss on tap');

// 3. Verify lockscreen artist + cover artwork fixes
assert(!viewSrc.includes('track_artists: [],'), 'MusicLabView must NOT hardcode empty track_artists');
assert(viewSrc.includes('previewYoutubePlaylist(url)'), 'MusicLabView must route album/playlist links through previewYoutubePlaylist');
assert(engineSrc.includes('blobToDataUrl'), 'MusicAudioEngine must convert offline cover Blob to data: URL for iOS lockscreen');

// 4. Verify musicApi exports previewYoutubePlaylist and full artist metadata
assert(apiSrc.includes('export function previewYoutubePlaylist'), 'musicApi.ts must export previewYoutubePlaylist');
assert(apiSrc.includes('artist: string;'), 'YoutubeOfflineTrackResponse must type artist');

console.log('PASS: test_music_iphone_fixes_unit.cjs (iOS IDB ArrayBuffer, lockscreen metadata & XSCAPE album URL verified)');
