/**
 * Centralized leak-free blob URL cache for `idb-cover:*` offline artwork URIs.
 * Deduplicates IndexedDB reads, notifies mounted image primitives when covers are saved,
 * and revokes all created object URLs on Safe Mode teardown.
 */

import type { OfflineIndexRecord, StoredCoverBlob } from '../types/musicLab';
import { extractIdbCoverKey, isIdbCoverUri } from './musicCoverArt';
import { getCoverBlob, putCoverBlob, saveCoverAndLinkReleaseOffline } from './musicOfflineDb';
import { registerMusicSafetyCleanup } from './musicSafetyCleanup';

const resolvedUrls = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();
const revisions = new Map<string, number>();
const listeners = new Set<() => void>();
let cacheVersion = 0;

function emitCacheChange(): void {
  cacheVersion += 1;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Never let a listener failure break others
    }
  }
}

export function subscribeCoverBlobCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCoverBlobCacheVersion(): number {
  return cacheVersion;
}

export function getCoverBlobRevision(uri: string | null | undefined): number {
  const key = uri && extractIdbCoverKey(uri);
  return key ? revisions.get(key) ?? 0 : 0;
}

export function getCachedResolvedCoverUrl(uri: string | null | undefined): string | null | undefined {
  if (!uri) return null;
  if (!isIdbCoverUri(uri)) return uri;
  const key = extractIdbCoverKey(uri);
  if (!key) return null;
  return resolvedUrls.get(key);
}

export async function resolveCoverUri(uri: string): Promise<string | null> {
  if (!isIdbCoverUri(uri)) return uri;
  const key = extractIdbCoverKey(uri);
  if (!key) return null;

  const cached = resolvedUrls.get(key);
  if (cached) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const task: Promise<string | null> = Promise.resolve().then(async () => {
    try {
      const record = await getCoverBlob(key);
      if (!record?.blob || inflight.get(key) !== task) return null;
      const again = resolvedUrls.get(key);
      if (again) return again;
      const objectUrl = URL.createObjectURL(record.blob);
      resolvedUrls.set(key, objectUrl);
      return objectUrl;
    } catch {
      return null;
    } finally {
      if (inflight.get(key) === task) inflight.delete(key);
    }
  });

  inflight.set(key, task);
  return task;
}

export function notifyCoverBlobSaved(coverKey: string): void {
  const key = coverKey.trim();
  if (!key) return;
  const staleUrl = resolvedUrls.get(key);
  if (staleUrl) {
    resolvedUrls.delete(key);
    try {
      URL.revokeObjectURL(staleUrl);
    } catch {
      // Ignore revoke failure
    }
  }
  inflight.delete(key);
  revisions.set(key, cacheVersion + 1);
  emitCacheChange();
}

export interface CachedCoverResult {
  coverKey: string;
  updatedOfflineRecords: OfflineIndexRecord[];
}

export async function cacheRemoteCoverBlob(
  path: string | null | undefined,
  coverKey: string,
  opts?: { releaseIdToLink?: string | null; signal?: AbortSignal },
): Promise<CachedCoverResult | null> {
  const key = coverKey.trim();
  if (!key) return null;

  const existing = await getCoverBlob(key).catch(() => undefined);
  if (existing?.blob) {
    let updatedOfflineRecords: OfflineIndexRecord[] = [];
    if (opts?.releaseIdToLink) {
      updatedOfflineRecords = await saveCoverAndLinkReleaseOffline(opts.releaseIdToLink, existing).catch(() => []);
    }
    notifyCoverBlobSaved(key);
    return { coverKey: key, updatedOfflineRecords };
  }

  if (!path || !path.startsWith('/api/music/') || path.startsWith('//')) return null;
  const response = await fetch(path, { cache: 'no-store', signal: opts?.signal, redirect: 'error' });
  if (response.status !== 200) return null;
  const cover = await response.blob();
  if (!cover.size || !/^image\/(jpeg|png|webp|avif)$/.test(cover.type)) return null;

  const url = URL.createObjectURL(cover);
  try {
    const probe = new Image();
    probe.src = url;
    await probe.decode();
    opts?.signal?.throwIfAborted();
    const payload: StoredCoverBlob = {
      cover_key: key,
      blob: cover,
      mime_type: cover.type,
      width: probe.naturalWidth,
      height: probe.naturalHeight,
    };
    let updatedOfflineRecords: OfflineIndexRecord[] = [];
    if (opts?.releaseIdToLink) {
      updatedOfflineRecords = await saveCoverAndLinkReleaseOffline(opts.releaseIdToLink, payload);
    } else {
      await putCoverBlob(payload);
    }
    notifyCoverBlobSaved(key);
    return { coverKey: key, updatedOfflineRecords };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function clearCoverBlobCache(): void {
  for (const url of resolvedUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke failure
    }
  }
  resolvedUrls.clear();
  inflight.clear();
  revisions.clear();
  emitCacheChange();
}

registerMusicSafetyCleanup(clearCoverBlobCache);
