/**
 * Music Hub N1 Notifications Client (Phase 8 / F4 — Plan 2 §8 N1).
 *
 * - Communicates with `/api/music/notifications/{feed,mark-read,preferences}` (works on both
 *   main server and private LAN HTTPS app without exposing global notifications endpoints)
 * - Emits local device-only offline download completion notifications (never leaks across devices)
 */

import { getOrCreateMusicDeviceId } from './musicCatalogApi';
import { useAppStore } from '../store/useAppStore';

export interface MusicNotificationPreferences {
  musicReleasesEnabled: boolean;
  musicPodcastsEnabled: boolean;
  musicImportsEnabled: boolean;
  musicQuietUntil: string | null;
}

export interface MusicArtistWatchRequest {
  artistKey: string;
  name: string;
  providerId?: string | null;
  providerArtistId?: string | null;
  enabled: boolean;
}

export interface MusicArtistWatchResponse {
  artistKey: string;
  name: string;
  providerId: string | null;
  providerArtistId: string | null;
  enabled: boolean;
  musicReleasesEnabled: boolean;
}

export interface MusicNotificationFeedItem {
  id: string;
  title: string;
  message: string;
  timestamp: string;
  createdAt?: string;
  type: 'info' | 'success' | 'warning' | 'error';
  category: 'music';
  isRead: boolean;
  linkViewId?: 'music-lab';
  musicRoute?: string;
  i18nKey?: string;
  i18nParams?: Record<string, unknown>;
}

const BASE = '/api/music/notifications';

function headers(): HeadersInit {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
  };
}

export async function fetchMusicNotificationFeed(): Promise<MusicNotificationFeedItem[]> {
  const res = await fetch(`${BASE}/feed`, { credentials: 'same-origin', headers: headers() });
  if (!res.ok) return [];
  const data = (await res.json()) as { items?: MusicNotificationFeedItem[] };
  return Array.isArray(data.items) ? data.items : [];
}

export async function markMusicNotificationsReadApi(): Promise<number> {
  const res = await fetch(`${BASE}/mark-read`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: headers(),
  });
  if (!res.ok) return 0;
  const data = (await res.json()) as { updated?: number };
  return typeof data.updated === 'number' ? data.updated : 0;
}

export async function fetchMusicNotificationPreferences(): Promise<MusicNotificationPreferences> {
  const res = await fetch(`${BASE}/preferences`, { credentials: 'same-origin', headers: headers() });
  if (!res.ok) {
    return {
      musicReleasesEnabled: false,
      musicPodcastsEnabled: false,
      musicImportsEnabled: true,
      musicQuietUntil: null,
    };
  }
  return (await res.json()) as MusicNotificationPreferences;
}

export async function updateMusicNotificationPreferences(
  updates: Partial<MusicNotificationPreferences>,
): Promise<MusicNotificationPreferences> {
  const res = await fetch(`${BASE}/preferences`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: headers(),
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    throw new Error(`music_notifications_prefs_${res.status}`);
  }
  return (await res.json()) as MusicNotificationPreferences;
}

export async function syncArtistNotificationWatch(
  payload: MusicArtistWatchRequest,
): Promise<MusicArtistWatchResponse | null> {
  try {
    const res = await fetch(`${BASE}/artists/watch`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers(),
      body: JSON.stringify({
        artistKey: payload.artistKey,
        name: payload.name,
        providerId: payload.providerId ?? null,
        providerArtistId: payload.providerArtistId ?? null,
        enabled: Boolean(payload.enabled),
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as MusicArtistWatchResponse;
  } catch {
    return null;
  }
}

/**
 * Emit a device-local notification after an IDB offline commit succeeds.
 * Strictly local to this browser/device — NEVER broadcast to other LAN devices.
 */
export function emitLocalOfflineDownloadNotification(opts: {
  title: string;
  message: string;
  musicRoute?: string;
}): void {
  const app = useAppStore.getState();
  app.addNotification({
    title: opts.title,
    message: opts.message,
    type: 'success',
    category: 'music',
    linkViewId: 'music-lab',
    musicRoute: opts.musicRoute || '#/music-lab?screen=library&tab=offline',
  });
}

export function getBrowserPushPermissionState(): 'unsupported' | NotificationPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

export async function requestBrowserPushPermission(): Promise<'unsupported' | NotificationPermission> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return 'denied';
  }
}
