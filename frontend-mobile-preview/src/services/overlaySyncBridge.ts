import type { NotificationItem } from '../types';

export const OVERLAY_SYNC_CHANNEL = 'imagex-overlay-sync-v1';

export interface OverlayMusicSnapshot {
  hasTrack: boolean;
  title: string;
  artist: string;
  coverUrl: string | null;
  isPlaying: boolean;
  playPending: boolean;
  currentTimeSec: number;
  durationSec: number | null;
  volume: number;
  muted: boolean;
}

export interface OverlayStateSnapshot {
  language: 'pt-BR' | 'en-US';
  theme: string;
  disableAllAnimations: boolean;
  safeModeLocked: boolean;
  notifications: NotificationItem[];
  music: OverlayMusicSnapshot;
}

export type OverlayCommandMessage =
  | { type: 'request-state' }
  | { type: 'toggle-play' }
  | { type: 'next-track' }
  | { type: 'prev-track'; currentTimeSec: number }
  | { type: 'seek'; sec: number }
  | { type: 'set-volume'; volume: number }
  | { type: 'toggle-mute' }
  | { type: 'stop-music' }
  | { type: 'mark-all-read' }
  | { type: 'clear-all-notifications' }
  | { type: 'dismiss-notification'; id: string };

export type OverlayBridgeMessage =
  | { type: 'state-snapshot'; payload: OverlayStateSnapshot }
  | OverlayCommandMessage;

export function createOverlayChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    return new BroadcastChannel(OVERLAY_SYNC_CHANNEL);
  } catch {
    return null;
  }
}
