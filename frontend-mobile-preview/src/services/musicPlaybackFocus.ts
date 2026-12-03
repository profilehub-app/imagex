/**
 * Audio Focus Exclusivity Coordinator (Phase 8 / U4 — Plan 3 §4.3).
 *
 * Enforces strictly ONE audible media output across IMAGEX WITHOUT editing any
 * `video-player/*` files:
 * - Captures `play` / `playing` / `volumechange` on `document` (and optional Document PiP window)
 * - Audible `<video>` starting or unmuting pauses music immediately
 * - Muted Timeline previews NEVER interrupt music
 * - Starting music pauses any audible `<video>` (preserving PiP / scroll position)
 */

const MUSIC_AUDIO_ATTR = 'data-imagex-music-audio';

export interface MusicPlaybackFocusCallbacks {
  onExternalAudibleMedia: () => void;
}

export function isMusicAudioElement(el: EventTarget | null): el is HTMLAudioElement {
  return Boolean(
    el &&
      el instanceof HTMLMediaElement &&
      el.getAttribute(MUSIC_AUDIO_ATTR) === 'true',
  );
}

export function isAudibleExternalVideo(el: EventTarget | null): el is HTMLVideoElement {
  if (!el || !(el instanceof HTMLVideoElement)) return false;
  if (el.getAttribute(MUSIC_AUDIO_ATTR) === 'true') return false;
  return !el.paused && !el.muted && el.volume > 0;
}

/**
 * Pause any currently audible external `<video>` elements (preserving muted Timeline previews).
 */
export function claimAudioFocusForMusic(extraDocs: Document[] = []): void {
  if (typeof document === 'undefined') return;
  const docs = [document, ...extraDocs];
  for (const doc of docs) {
    const videos = doc.querySelectorAll('video');
    videos.forEach((video) => {
      if (!video.paused && !video.muted && video.volume > 0) {
        try {
          video.pause();
        } catch {
          // Ignore media pause error
        }
      }
    });
  }
}

/**
 * Attach capture-phase listeners so audible video playback pauses Music Hub automatically.
 */
export function attachMusicPlaybackFocusCoordinator(
  callbacks: MusicPlaybackFocusCallbacks,
  targetDoc: Document | null = typeof document !== 'undefined' ? document : null,
): () => void {
  if (!targetDoc) return () => undefined;

  const handleMediaEvent = (event: Event) => {
    const target = event.target;
    if (isMusicAudioElement(target)) return;
    if (isAudibleExternalVideo(target)) {
      callbacks.onExternalAudibleMedia();
    }
  };

  targetDoc.addEventListener('play', handleMediaEvent, true);
  targetDoc.addEventListener('playing', handleMediaEvent, true);
  targetDoc.addEventListener('volumechange', handleMediaEvent, true);

  return () => {
    targetDoc.removeEventListener('play', handleMediaEvent, true);
    targetDoc.removeEventListener('playing', handleMediaEvent, true);
    targetDoc.removeEventListener('volumechange', handleMediaEvent, true);
  };
}

export { MUSIC_AUDIO_ATTR };
