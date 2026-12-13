/**
 * Streaming Resilience Engine (Phase 8 / U4 — Plan 3 §4.2).
 *
 * - T-15s pre-resolution of next track's MediaAccess (eliminating 2-3s inter-track pauses)
 * - 1 silent refresh on expired remote URL (MEDIA_ERR_NETWORK / MEDIA_ERR_SRC_NOT_SUPPORTED / 403 / 410)
 *   with 500ms backoff + generation check
 * - 300ms buffering debounce & 10s stall watchdog
 */

import type { MediaAccess } from '../types/musicCatalog';
import type { MusicQueueEntry } from '../types/musicHub';
import { getCatalogEpisodeActions, getCatalogSongActions } from './musicCatalogApi';

export const PRE_RESOLVE_LEAD_SECONDS = 15;
export const BUFFERING_DEBOUNCE_MS = 300;
export const STALL_WATCHDOG_MS = 10_000;
export const REFRESH_BACKOFF_MS = 500;

interface CachedMediaAccess {
  access: MediaAccess;
  resolvedAt: number;
}

const preResolvedCache = new Map<string, CachedMediaAccess>();
const PRE_RESOLVE_TTL_MS = 120_000;

function entryCacheKey(entry: MusicQueueEntry): string | null {
  if (!entry.ref || entry.catalogOccurrence) return null;
  return `${entry.ref.provider}:${entry.ref.kind}:${entry.ref.id}`;
}

export function clearPreResolvedMediaCache(): void {
  preResolvedCache.clear();
}

export function invalidatePreResolvedAccess(id: string): void {
  const needle = (id || '').trim();
  if (!needle) return;
  const encoded = encodeURIComponent(needle);
  for (const [key, hit] of Array.from(preResolvedCache.entries())) {
    const streamPath = hit.access.stream_path || '';
    if (
      key === needle ||
      key.endsWith(`:${needle}`) ||
      streamPath.includes(needle) ||
      streamPath.includes(encoded)
    ) {
      preResolvedCache.delete(key);
    }
  }
}

export function getCachedPreResolvedAccess(
  entry: MusicQueueEntry,
  currentExternalId?: string | null,
): MediaAccess | null {
  const key = entryCacheKey(entry);
  if (!key) return null;
  const hit = preResolvedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.resolvedAt > PRE_RESOLVE_TTL_MS) {
    preResolvedCache.delete(key);
    return null;
  }
  const expectedExternalId =
    (currentExternalId && currentExternalId.trim()) ||
    (entry.ref && entry.ref.provider !== 'device' ? entry.ref.id : null);
  const streamPath = hit.access.stream_path;
  if (entry.kind === 'song' && entry.ref?.provider === 'youtube_music' && streamPath) {
    const expectedPath = `/api/music/stream/${encodeURIComponent(entry.ref.id)}`;
    if (streamPath.split(/[?#]/, 1)[0] !== expectedPath) {
      preResolvedCache.delete(key);
      return null;
    }
  }
  if (
    expectedExternalId &&
    streamPath &&
    !streamPath.includes(expectedExternalId) &&
    !streamPath.includes(encodeURIComponent(expectedExternalId))
  ) {
    preResolvedCache.delete(key);
    return null;
  }
  return hit.access;
}

export async function preResolveQueueEntry(entry: MusicQueueEntry): Promise<MediaAccess | null> {
  if (!entry.ref || entry.ref.provider === 'device') return null;
  const key = entryCacheKey(entry);
  if (!key) return null;
  const existing = getCachedPreResolvedAccess(entry);
  if (existing) return existing;

  try {
    const res =
      entry.kind === 'episode'
        ? await getCatalogEpisodeActions(entry.ref.provider, entry.ref.id)
        : await getCatalogSongActions(entry.ref.provider, entry.ref.id);
    preResolvedCache.set(key, { access: res.data, resolvedAt: Date.now() });
    return getCachedPreResolvedAccess(entry);
  } catch {
    return null;
  }
}

export async function silentRefreshRemoteStream(
  entry: MusicQueueEntry,
  expectedGeneration: number,
  getCurrentGeneration: () => number,
): Promise<MediaAccess | null> {
  if (!entry.ref || entry.ref.provider === 'device') return null;
  const key = entryCacheKey(entry);
  if (key) preResolvedCache.delete(key);

  await new Promise((resolve) => setTimeout(resolve, REFRESH_BACKOFF_MS));
  if (getCurrentGeneration() !== expectedGeneration) return null;

  try {
    const res =
      entry.kind === 'episode'
        ? await getCatalogEpisodeActions(entry.ref.provider, entry.ref.id, { bypassCache: true })
        : await getCatalogSongActions(entry.ref.provider, entry.ref.id, { bypassCache: true });
    if (getCurrentGeneration() !== expectedGeneration) return null;
    if (key) preResolvedCache.set(key, { access: res.data, resolvedAt: Date.now() });
    return key ? getCachedPreResolvedAccess(entry) : null;
  } catch {
    return null;
  }
}
