/**
 * Centralized leak-free blob URL cache for `idb-cover:*` offline artwork URIs.
 * Deduplicates IndexedDB reads, notifies mounted image primitives when covers are saved,
 * and revokes all created object URLs on Safe Mode teardown.
 */

import type { OfflineIndexRecord, StoredCoverBlob } from '../types/musicLab';
import { resolveApiUrl } from './apiBase';
import { extractIdbCoverKey, isIdbCoverUri, localCoverReadUrl, normalizeMusicCoverUrl } from './musicCoverArt';
import { getCoverBlob, putCoverBlob, saveCoverAndLinkReleaseOffline } from './musicOfflineDb';
import {
  getPersistentCoverBlob,
  getPersistentCoverCacheEpoch,
  putPersistentCoverBlob,
} from './musicPersistentCoverCache';
import { getMusicSafetyGeneration, registerMusicSafetyCleanup } from './musicSafetyCleanup';
import { canAttemptNetwork, reportNetworkFailure, reportNetworkSuccess } from './musicServerHealth';

const resolvedUrls = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();
const revisions = new Map<string, number>();
const listeners = new Set<() => void>();
let cacheVersion = 0;

// RAM-only session cache for same-origin /api/music/ cover URLs (Safe Mode wipes synchronously)
const MAX_REMOTE_COVER_BLOBS = 240;
const MAX_REMOTE_RAW_BLOB_ENTRIES = 36;
const MAX_REMOTE_RAW_BLOB_BYTES = 16 * 1024 * 1024; // 16MB cap for iOS PWA RAM safety
const NEGATIVE_COVER_COOLDOWN_MS = 30_000;
const CACHEABLE_COVER_URL_RE = /^\/api\/music\/(?:catalog\/v1\/[a-z0-9_-]+\/art\/[^/?#]+|metadata\/covers\/[a-f0-9]{64}\.(?:jpg|png)(?:\?local_only=1)?|metadata\/external-cover\?url=https%3a%2f%2f[^&#]+)$/i;
const remoteBlobUrls = new Map<string, string>();
const remoteRawBlobs = new Map<string, { blob: Blob; byteSize: number }>();
let remoteRawBlobTotalBytes = 0;
const remoteInflight = new Map<string, Promise<string | null>>();
const remoteFailedUntil = new Map<string, number>();
const remoteRevalidating = new Set<string>();
let offlineModeReader: (() => boolean) | null = null;

/**
 * Registers a lazy reader for manual offline mode without creating a TDZ import cycle
 * between `musicCoverBlobCache` and `useMusicPreferencesStore`.
 */
export function registerCoverOfflineModeReader(reader: () => boolean): void {
  offlineModeReader = reader;
}

function isOfflineModeManual(): boolean {
  if (offlineModeReader) {
    try {
      return Boolean(offlineModeReader());
    } catch {
      // Fall through to storage fallback.
    }
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('imagex_music_preferences_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { state?: { offlineModeManual?: unknown } } | null;
        return parsed?.state?.offlineModeManual === true;
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return false;
}

function isNavigatorOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function canFetchCoverNetwork(): boolean {
  return isNavigatorOnline() && canAttemptNetwork() && !isOfflineModeManual();
}

function storeRemoteBlobUrl(url: string, blob: Blob): string {
  setCachedRemoteCoverBlob(url, blob);
  const existing = remoteBlobUrls.get(url);
  if (existing) {
    remoteBlobUrls.delete(url);
    remoteBlobUrls.set(url, existing);
    return existing;
  }
  const objectUrl = URL.createObjectURL(blob);
  remoteFailedUntil.delete(url);
  remoteBlobUrls.set(url, objectUrl);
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
}

function revalidateSessionCoverInBackground(cleaned: string, expectedEpoch: number): void {
  if (!canFetchCoverNetwork() || remoteRevalidating.has(cleaned)) return;
  const failedUntil = remoteFailedUntil.get(cleaned) ?? 0;
  if (failedUntil > Date.now()) return;
  const safetyGen = getMusicSafetyGeneration();
  remoteRevalidating.add(cleaned);
  void (async () => {
    try {
      const response = await fetch(cleaned, { credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) {
        reportNetworkFailure(response.status, {
          isProxyEndpoint: true,
          streamErrorHeader: response.headers.get('X-ImageX-Stream-Error'),
        });
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return;
      }
      const blob = await response.blob();
      reportNetworkSuccess();
      if (!blob.size || !/^image\/(?:jpeg|png|webp|avif)$/i.test(blob.type)) {
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return;
      }
      if (
        expectedEpoch !== getPersistentCoverCacheEpoch() ||
        safetyGen !== getMusicSafetyGeneration()
      ) {
        return;
      }
      await putPersistentCoverBlob(cleaned, blob, expectedEpoch).catch(() => false);
      if (
        expectedEpoch === getPersistentCoverCacheEpoch() &&
        safetyGen === getMusicSafetyGeneration()
      ) {
        setCachedRemoteCoverBlob(cleaned, blob);
        remoteFailedUntil.delete(cleaned);
      }
    } catch (err) {
      reportNetworkFailure(err, { isProxyEndpoint: true });
      remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
    } finally {
      remoteRevalidating.delete(cleaned);
    }
  })();
}

function setCachedRemoteCoverBlob(url: string, blob: Blob): void {
  if (!url || !blob.size || blob.size > MAX_REMOTE_RAW_BLOB_BYTES) return;
  const existing = remoteRawBlobs.get(url);
  if (existing) {
    remoteRawBlobTotalBytes = Math.max(0, remoteRawBlobTotalBytes - existing.byteSize);
    remoteRawBlobs.delete(url);
  }
  remoteRawBlobs.set(url, { blob, byteSize: blob.size });
  remoteRawBlobTotalBytes += blob.size;
  while (
    remoteRawBlobs.size > MAX_REMOTE_RAW_BLOB_ENTRIES ||
    remoteRawBlobTotalBytes > MAX_REMOTE_RAW_BLOB_BYTES
  ) {
    const oldest = remoteRawBlobs.entries().next();
    if (oldest.done) break;
    const [oldestKey, oldestVal] = oldest.value;
    remoteRawBlobs.delete(oldestKey);
    remoteRawBlobTotalBytes = Math.max(0, remoteRawBlobTotalBytes - oldestVal.byteSize);
  }
}

export function getCachedRemoteCoverBlob(url: string | null | undefined): Blob | null {
  const cleaned = normalizeMusicCoverUrl(url);
  if (!cleaned) return null;
  const hit = remoteRawBlobs.get(cleaned);
  if (!hit) return null;
  remoteRawBlobs.delete(cleaned);
  remoteRawBlobs.set(cleaned, hit);
  return hit.blob;
}

export function isCacheableMusicCoverUrl(url: string | null | undefined): url is string {
  const normalized = normalizeMusicCoverUrl(url);
  return Boolean(normalized && CACHEABLE_COVER_URL_RE.test(normalized));
}

export function getCachedSessionCoverUrl(url: string | null | undefined): string | null {
  const cleaned = normalizeMusicCoverUrl(url);
  if (!cleaned || !isCacheableMusicCoverUrl(cleaned)) return null;
  const hit = remoteBlobUrls.get(cleaned);
  if (!hit) return null;
  // Promote to MRU
  remoteBlobUrls.delete(cleaned);
  remoteBlobUrls.set(cleaned, hit);
  return hit;
}

function getCoverUrlAlias(cleaned: string): string | null {
  const withLocal = localCoverReadUrl(cleaned);
  if (withLocal && withLocal !== cleaned) return withLocal;
  const stripped = cleaned.replace(/\?local_only=1$/, '');
  return stripped !== cleaned ? stripped : null;
}

export function resolveSessionCoverUrl(url: string): Promise<string | null> {
  const cleaned = normalizeMusicCoverUrl(url);
  if (!cleaned || !isCacheableMusicCoverUrl(cleaned)) return Promise.resolve(null);

  // 1. RAM session cache (exact URL or ?local_only=1 alias)
  const alias = getCoverUrlAlias(cleaned);
  const cached = getCachedSessionCoverUrl(cleaned) ?? (alias ? getCachedSessionCoverUrl(alias) : null);
  if (cached) return Promise.resolve(cached);

  const existing = remoteInflight.get(cleaned);
  if (existing) return existing;

  const expectedEpoch = getPersistentCoverCacheEpoch();
  const safetyGen = getMusicSafetyGeneration();

  let task!: Promise<string | null>;
  task = (async (): Promise<string | null> => {
    try {
      // 2. Layer 2 persistent LRU cache (stale-while-offline, exact URL or ?local_only=1 alias)
      const persisted =
        (await getPersistentCoverBlob(cleaned).catch(() => null)) ??
        (alias ? await getPersistentCoverBlob(alias).catch(() => null) : null);
      if (
        persisted?.blob &&
        persisted.blob.size > 0 &&
        remoteInflight.get(cleaned) === task &&
        expectedEpoch === getPersistentCoverCacheEpoch() &&
        safetyGen === getMusicSafetyGeneration()
      ) {
        const again = getCachedSessionCoverUrl(cleaned);
        const objectUrl = again ?? storeRemoteBlobUrl(cleaned, persisted.blob);
        if (persisted.stale && canFetchCoverNetwork()) {
          revalidateSessionCoverInBackground(cleaned, expectedEpoch);
        }
        return objectUrl;
      }

      // 3. Network ONLY when online, server is reachable, and manual offline mode is off.
      // On offline/unreachable miss, never poison remoteFailedUntil or reportNetworkFailure.
      if (!canFetchCoverNetwork()) return null;

      const failedUntil = remoteFailedUntil.get(cleaned) ?? 0;
      if (failedUntil > Date.now()) return null;

      const response = await fetch(cleaned, { credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) {
        reportNetworkFailure(response.status, {
          isProxyEndpoint: true,
          streamErrorHeader: response.headers.get('X-ImageX-Stream-Error'),
        });
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return null;
      }
      const blob = await response.blob();
      reportNetworkSuccess();
      if (!blob.size || !/^image\/(?:jpeg|png|webp|avif)$/i.test(blob.type)) {
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
        return null;
      }
      // If cleared while fetch was in-flight, do not publish stale entry
      if (
        remoteInflight.get(cleaned) !== task ||
        expectedEpoch !== getPersistentCoverCacheEpoch() ||
        safetyGen !== getMusicSafetyGeneration()
      ) {
        return null;
      }
      const again = getCachedSessionCoverUrl(cleaned);
      if (again) return again;

      await putPersistentCoverBlob(cleaned, blob, expectedEpoch).catch(() => false);
      if (
        remoteInflight.get(cleaned) !== task ||
        expectedEpoch !== getPersistentCoverCacheEpoch() ||
        safetyGen !== getMusicSafetyGeneration()
      ) {
        return null;
      }
      return storeRemoteBlobUrl(cleaned, blob);
    } catch (err) {
      if (canFetchCoverNetwork()) {
        reportNetworkFailure(err, { isProxyEndpoint: true });
        remoteFailedUntil.set(cleaned, Date.now() + NEGATIVE_COVER_COOLDOWN_MS);
      }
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
  if (!canFetchCoverNetwork()) return;
  const queue: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const cleaned = normalizeMusicCoverUrl(raw);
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

async function normalizeImageBlob(blob: Blob): Promise<Blob | null> {
  if (!blob.size) return null;
  const rawMime = (blob.type || '').split(';')[0].trim().toLowerCase();
  let mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!/^image\/(?:jpeg|png|webp|avif)$/.test(mime) && (!mime || mime === 'application/octet-stream')) {
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      mime = 'image/jpeg';
    } else if (
      header.length >= 8 &&
      header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
      header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
    ) {
      mime = 'image/png';
    } else if (
      header.length >= 12 &&
      header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
      header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50
    ) {
      mime = 'image/webp';
    } else if (
      header.length >= 12 &&
      header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70
    ) {
      const brand = String.fromCharCode(header[8], header[9], header[10], header[11]).toLowerCase();
      if (brand === 'avif' || brand === 'avis') {
        mime = 'image/avif';
      }
    }
  }
  if (!/^image\/(?:jpeg|png|webp|avif)$/.test(mime)) return null;
  return blob.type === mime ? blob : new Blob([blob], { type: mime });
}

async function decodeImageDimensions(url: string, signal?: AbortSignal): Promise<{ width: number; height: number }> {
  const probe = new Image();
  probe.src = url;
  try {
    await probe.decode();
    if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
      return { width: probe.naturalWidth, height: probe.naturalHeight };
    }
  } catch {
    // iOS WebKit can reject decode() even when the image loads cleanly via onload.
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (probe.complete && probe.naturalWidth > 0 && probe.naturalHeight > 0) {
    return { width: probe.naturalWidth, height: probe.naturalHeight };
  }
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const cleanup = () => {
      probe.onload = null;
      probe.onerror = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    probe.onload = () => {
      cleanup();
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        resolve({ width: probe.naturalWidth, height: probe.naturalHeight });
      } else {
        reject(new Error('invalid_cover_dimensions'));
      }
    };
    probe.onerror = () => {
      cleanup();
      reject(new Error('cover_image_load_failed'));
    };
    probe.src = url;
  });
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

  if (path && isIdbCoverUri(path)) {
    const sourceKey = extractIdbCoverKey(path);
    if (!sourceKey) return null;
    const sourceRecord = await getCoverBlob(sourceKey).catch(() => undefined);
    if (!sourceRecord?.blob) return null;
    const payload: StoredCoverBlob = {
      cover_key: key,
      blob: sourceRecord.blob,
      mime_type: sourceRecord.mime_type,
      width: sourceRecord.width,
      height: sourceRecord.height,
    };
    let updatedOfflineRecords: OfflineIndexRecord[] = [];
    if (opts?.releaseIdToLink) {
      updatedOfflineRecords = await saveCoverAndLinkReleaseOffline(opts.releaseIdToLink, payload);
    } else {
      await putCoverBlob(payload);
    }
    notifyCoverBlobSaved(key);
    return { coverKey: key, updatedOfflineRecords };
  }

  const normalizedPath = path ? normalizeMusicCoverUrl(path) : null;
  if (!normalizedPath || !normalizedPath.startsWith('/api/music/') || normalizedPath.startsWith('//')) return null;

  // Reuse RAM session Blob and Layer 2 persistent cache before issuing a network fetch.
  const localReadAlias = localCoverReadUrl(normalizedPath);
  const ramBlob =
    getCachedRemoteCoverBlob(normalizedPath) ??
    (localReadAlias ? getCachedRemoteCoverBlob(localReadAlias) : null);
  let cover: Blob | null = ramBlob ? await normalizeImageBlob(ramBlob) : null;
  if (!cover) {
    const persisted =
      (await getPersistentCoverBlob(normalizedPath).catch(() => null)) ??
      (localReadAlias ? await getPersistentCoverBlob(localReadAlias).catch(() => null) : null);
    if (persisted?.blob) {
      cover = await normalizeImageBlob(persisted.blob);
    }
  }
  if (!cover) {
    const response = await fetch(resolveApiUrl(normalizedPath), {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: opts?.signal,
      redirect: 'error',
    });
    if (response.status !== 200) return null;
    cover = await normalizeImageBlob(await response.blob());
  }
  if (!cover) return null;

  const url = URL.createObjectURL(cover);
  try {
    const { width, height } = await decodeImageDimensions(url, opts?.signal);
    opts?.signal?.throwIfAborted();
    const payload: StoredCoverBlob = {
      cover_key: key,
      blob: cover,
      mime_type: cover.type,
      width,
      height,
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
  remoteRawBlobs.clear();
  remoteRawBlobTotalBytes = 0;
  remoteInflight.clear();
  remoteFailedUntil.clear();
  remoteRevalidating.clear();
  emitCacheChange();
}

registerMusicSafetyCleanup(clearCoverBlobCache);
