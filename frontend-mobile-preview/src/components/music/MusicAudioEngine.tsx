/**
 * Backwards-compatible re-export of the Phase 8 headless MusicAudioEngine
 * (preserves legacy imports & `blobToDataUrl` iOS lockscreen contract).
 */
export {
  MusicAudioEngine,
  blobToDataUrl,
  getPlaybackTimeSec,
  subscribePlaybackTime,
} from './player/MusicAudioEngine';
