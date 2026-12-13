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

// RAM-only session cache for same-origin /api/music/ cover URLs (Safe Mode wipes synchronously)
const MAX_REMOTE_COVER_BLOBS = 240;
const NEGATIVE_COVER_COOLDOWN_MS = 30_000;
const CACHEABLE_COVER_URL_RE = /^\/api\/music\/(?:catalog\/v1\/[a-z0-9_-]+\/art\/[^/?#]+|metadata\/covers\/[a-f0-9]{64}\.(?:jpg|png))(?:\?local_only=1)?$/i;
const remoteBlobUrls = new Map<string, string>();
const remoteInflight = new Map<string, Promise<string | null>>();
const remoteFailedUntil = new Map<string, number>();

export function isCacheableMusicCoverUrl(url: string | null | undefined): url is string {
  return Boolean(url && CACHEABLE_COVER_URL_RE.test(url.trim()));
}

export function getCachedSessionCoverUrl(url: string | null | undefined): string | null {
  const cleaned = url?.trim();
  if (!cleaned || !isCacheableMusicCoverUrl(cleaned)) return null;
  const hit = remoteBlobUrls.get(cleaned);
  if (!hit) return null;
  // Promote to MRU
  remoteBlobUrls.delete(cleaned);
  remoteBlobUrls.set(cleaned, hit);
  return hit;
}

export function resolveSessionCoverUrl(url: string): Promise<string | null> {
  const cleaned = url?.trim();
  if (!cleaned || !isCacheableMusicCoverUrl(cleaned)) return Promise.resolve(null);

  const cached = getCachedSessionCoverUrl(cleaned);
  if (cached) return Promise.resolve(cached);

  const failedUntil = remoteFailedUntil.get(cleaned) ?? 0;
  if (failedUntil > Date.now()) return Promise.resolve(null);

  const existing = remoteInflight.get(cleaned);
  if (existing) return existing;

  let task!: Promise<string | null>;
  task = (async (): Promise<string | null> => {
    try {
      const response = await fetch(cleaned, { credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) {
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return null;
      }
      const blob = await response.blob();
      if (!blob.size || !/^image\/(?:jpeg|png|webp|avif)$/i.test(blob.type)) {
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return null;
      }
      // If cleared while fetch was in-flight, do not publish stale entry
      if (remoteInflight.get(cleaned) !== task) return null;
      const again = getCachedSessionCoverUrl(cleaned);
      if (again) return again;

      const objectUrl = URL.createObjectURL(blob);
      remoteFailedUntil.delete(cleaned);
      remoteBlobUrls.set(cleaned, objectUrl);
      while (remoteBlobUrls.size > MAX_REMOTE_COVER_BLOBS) {
        const oldestKey = remoteBlobUrls.keys().next().value;
        if (!oldestKey) break;
        const evictedUrl = remoteBlobUrls.get(oldestKey);
        remoteBlobUrls.delete(oldestKey);
        if (evictedUrl) {
          try {
            URL.revokeObjectURL(evictedUrl);
          } catch {
            // Ignore revoke failure
          }
        }
      }
      return objectUrl;
    } catch {
      remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
      return null;
    } finally {
      if (remoteInflight.get(cleaned) === task) {
        remoteInflight.delete(cleaned);
      }
    }
  })();

  remoteInflight.set(cleaned, task);
  return task;
}

export function prefetchSessionCoverUrls(urls: readonly (string | null | undefined)[], concurrency = 6): void {
  const queue: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const cleaned = raw?.trim();
    if (!cleaned || seen.has(cleaned) || !isCacheableMusicCoverUrl(cleaned)) continue;
    if (getCachedSessionCoverUrl(cleaned)) continue;
    const failedUntil = remoteFailedUntil.get(cleaned) ?? 0;
    if (failedUntil > Date.now()) continue;
    seen.add(cleaned);
    queue.push(cleaned);
  }
  if (!queue.length) return;
  const workers = Math.min(Math.max(1, concurrency), queue.length);
  for (let w = 0; w < workers; w += 1) {
    void (async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        await resolveSessionCoverUrl(next).catch(() => null);
      }
    })();
  }
}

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
  if (isIdbCoverUri(uri)) {
    const key = extractIdbCoverKey(uri);
    if (!key) return null;
    return resolvedUrls.get(key);
  }
  if (isCacheableMusicCoverUrl(uri)) {
    return getCachedSessionCoverUrl(uri) ?? undefined;
  }
  return uri;
}

export async function resolveCoverUri(uri: string): Promise<string | null> {
  if (!isIdbCoverUri(uri)) {
    if (isCacheableMusicCoverUrl(uri)) {
      return resolveSessionCoverUrl(uri);
    }
    return uri;
  }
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
  for (const url of remoteBlobUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke failure
    }
  }
  resolvedUrls.clear();
  inflight.clear();
  revisions.clear();
  remoteBlobUrls.clear();
  remoteInflight.clear();
  remoteFailedUntil.clear();
  emitCacheChange();
}

registerMusicSafetyCleanup(clearCoverBlobCache);
