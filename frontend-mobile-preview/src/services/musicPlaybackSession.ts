/**
 * Music MediaSession Bridge (Phase 8 / U4 — Plan 3 §4.3).
 *
 * Consumes the public stack of `components/video-player/engine/useMediaSession.ts`
 * with `id: 'music'` (NEVER edits `useMediaSession.ts`).
 *
 * Critical iOS Lockscreen Rule (§4.3):
 * - For `kind === 'song'`: register `previoustrack` & `nexttrack`.
 * - For `kind === 'episode' | 'chapter'` (podcasts/audiobooks): register `seekbackward` (-15s)
 *   & `seekforward` (+30s) and OMIT `previoustrack` / `nexttrack` so iOS Safari displays
 *   the time-skip buttons on the lockscreen instead of hiding them.
 */

import { useEffect, useRef } from 'react';
import {
  useMediaSession,
  type UseMediaSessionOptions,
} from '../components/video-player/engine/useMediaSession';
import type { MusicQueueEntry } from '../types/musicHub';

export const MUSIC_MEDIA_SESSION_OWNER_ID = 'music';

export interface MusicMediaSessionInput {
  entry: MusicQueueEntry | null;
  active: boolean;
  isPlaying: boolean;
  artworkSrc: string | null;
  artworkMime?: string;
  currentTimeSec?: number;
  durationSec?: number | null;
  playbackRate?: number;
  onPlay: () => void;
  onPause: () => void;
  onSeekTo: (sec: number) => void;
  onPreviousTrack: () => void;
  onNextTrack: () => void;
  onSeekOffset: (deltaSec: number) => void;
}

const DATA_URL_IMAGE_MIME_RE = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[a-zA-Z0-9=.-]+)*,/i;

function normalizeArtworkMime(mime?: string | null): string {
  const cleaned = (mime || '').trim().toLowerCase().split(';')[0];
  if (!cleaned) return 'image/jpeg';
  return cleaned === 'image/jpg' ? 'image/jpeg' : cleaned;
}

export function buildMediaArtworkList(
  artworkSrc: string | null,
  artworkMime?: string,
): MediaImage[] {
  if (!artworkSrc) return [];
  if (artworkSrc.startsWith('data:')) {
    const match = DATA_URL_IMAGE_MIME_RE.exec(artworkSrc);
    const normalizedMime = normalizeArtworkMime(match?.[1] || artworkMime);
    // Omit `sizes` on data: URLs to avoid Safari 16-26 parser bug 179523057 while remaining spec-valid on iOS 27+.
    return [{ src: artworkSrc, type: normalizedMime }];
  }
  return [
    {
      src: artworkSrc,
      sizes: '512x512',
      type: normalizeArtworkMime(artworkMime),
    },
  ];
}

/**
 * Pure builder exported for deterministic unit testing of the iOS Lockscreen spoken rule.
 */
export function buildMusicMediaSessionOptions(input: MusicMediaSessionInput): UseMediaSessionOptions {
  const { entry } = input;
  const isSpoken = entry?.kind === 'episode' || entry?.kind === 'chapter';
  const title = entry
    ? entry.version_tag
      ? `${entry.title} (${entry.version_tag})`
      : entry.title
    : '';

  return {
    id: MUSIC_MEDIA_SESSION_OWNER_ID,
    active: Boolean(input.active && entry),
    priority: 10,
    isPlaying: input.isPlaying,
    currentTime: input.currentTimeSec,
    duration: input.durationSec ?? undefined,
    playbackRate: input.playbackRate ?? 1,
    defaultSeekOffsetSeconds: isSpoken ? 15 : 5,
    metadata: entry
      ? {
          title,
          artist: entry.artist_display || '',
          album: entry.album_title || '',
          artwork: buildMediaArtworkList(input.artworkSrc, input.artworkMime),
        }
      : null,
    onPlay: input.onPlay,
    onPause: input.onPause,
    onSeekTo: (sec) => input.onSeekTo(sec),
    // Spoken audio rule: expose -15s / +30s and strictly omit prev/next track handlers!
    onSeekBackward: isSpoken ? () => input.onSeekOffset(-15) : undefined,
    onSeekForward: isSpoken ? () => input.onSeekOffset(30) : undefined,
    onPreviousTrack: isSpoken ? undefined : input.onPreviousTrack,
    onNextTrack: isSpoken ? undefined : input.onNextTrack,
  };
}

export function enforceMusicLockscreenHandlers(handlers: {
  onPreviousTrack: () => void;
  onNextTrack: () => void;
  isPlaying?: boolean;
}): void {
  if (typeof navigator === 'undefined') return;
  const ms = (navigator as unknown as { mediaSession?: MediaSession }).mediaSession;
  if (!ms || typeof ms.setActionHandler !== 'function') return;
  try {
    ms.setActionHandler('seekbackward', null);
  } catch {
    // Unsupported action in current runtime
  }
  try {
    ms.setActionHandler('seekforward', null);
  } catch {
    // Unsupported action in current runtime
  }
  try {
    ms.setActionHandler('previoustrack', () => handlers.onPreviousTrack());
  } catch {
    // Unsupported action in current runtime
  }
  try {
    ms.setActionHandler('nexttrack', () => handlers.onNextTrack());
  } catch {
    // Unsupported action in current runtime
  }
  if (typeof handlers.isPlaying === 'boolean') {
    try {
      ms.playbackState = handlers.isPlaying ? 'playing' : 'paused';
    } catch {
      // Ignore read-only playbackState errors
    }
  }
}

export function useMusicMediaSession(input: MusicMediaSessionInput): void {
  const opts = buildMusicMediaSessionOptions(input);
  useMediaSession(opts);

  // iOS Lock Screen prioritizes `seekbackward` / `seekforward` (±10s) over `previoustrack` /
  // `nexttrack` whenever both are registered. Because the shared `useMediaSession` hook
  // auto-registers ±10s whenever `onSeekTo` is passed, explicitly clear them AND re-assert
  // `previoustrack` / `nexttrack` for music tracks (`kind === 'song'`) without touching
  // `components/video-player/engine/useMediaSession.ts`.
  const isMusicActive = Boolean(
    input.active && input.entry && input.entry.kind !== 'episode' && input.entry.kind !== 'chapter',
  );
  const entryId = input.entry?.entry_id ?? null;
  const onPrevRef = useRef(input.onPreviousTrack);
  const onNextRef = useRef(input.onNextTrack);
  onPrevRef.current = input.onPreviousTrack;
  onNextRef.current = input.onNextTrack;

  useEffect(() => {
    if (!isMusicActive) return;
    const apply = () =>
      enforceMusicLockscreenHandlers({
        onPreviousTrack: () => onPrevRef.current(),
        onNextTrack: () => onNextRef.current(),
        isPlaying: input.isPlaying,
      });
    apply();
    // iOS Safari WebKit (especially offline blob: handoffs) can revert to ±10s right after
    // metadata/artwork settles; re-assert once after a short tick.
    const t = typeof window !== 'undefined' ? window.setTimeout(apply, 180) : null;
    return () => {
      if (t !== null && typeof window !== 'undefined') window.clearTimeout(t);
    };
  }, [isMusicActive, entryId, input.isPlaying, input.artworkSrc, input.durationSec]);
}
