/**
 * Bounded persistent LRU cover cache (Layer 2) backed by the dedicated Cache API bucket
 * `imagex-music-cover-cache-v1`.
 *
 * Isolation & Safety Contracts:
 * - Strictly separate from `imagex-app-shell-*` (preserved across SW updates, INV-016)
 *   and from `imagex_music_offline_v1` (Layer 1 pinned offline downloads, never touched).
 * - Stale-while-offline: the 14-day TTL only marks entries `stale: true` for silent online
 *   revalidation; entries are NEVER evicted or hidden just because the device is offline.
 * - Strict LRU eviction ONLY when exceeding 250 entries or 25 MB (or 25% oldest on QuotaExceededError).
 * - 120Hz fluidity (INV-024): LRU index lives in RAM and flushes debounced (2.5s + hide/pagehide).
 * - Safe Mode synchronous teardown: increments `cacheEpoch`, clears RAM index, and fires
 *   `caches.delete('imagex-music-cover-cache-v1')` without touching Layer 1.
 */

import { registerMusicSafetyCleanup } from './musicSafetyCleanup';

export const MUSIC_PERSISTENT_COVER_CACHE_NAME = 'imagex-music-cover-cache-v1';
export const PERSISTENT_COVER_MAX_ENTRIES = 250;
export const PERSISTENT_COVER_MAX_BYTES = 25 * 1024 * 1024;
export const PERSISTENT_COVER_REVALIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const INDEX_CACHE_KEY = '/__imagex_persistent_cover_index_v1__';
const INDEX_SCHEMA_VERSION = 1;
const FLUSH_DEBOUNCE_MS = 2500;
const QUOTA_EVICT_FRACTION = 0.25;

const HEADER_BYTES = 'X-ImageX-Cover-Bytes';
const HEADER_CREATED_AT = 'X-ImageX-Cover-Created-At';
const HEADER_LAST_ACCESSED = 'X-ImageX-Cover-Last-Accessed';

interface PersistentCoverIndexEntry {
  key: string;
  byteSize: number;
  createdAt: number;
  lastAccessedAt: number;
  accessSeq: number;
}

interface PersistentCoverIndexPayload {
  version: number;
  entries: PersistentCoverIndexEntry[];
}

// Insertion order represents LRU order: oldest entry first, MRU entry last.
const indexMap = new Map<string, PersistentCoverIndexEntry>();
let totalBytes = 0;
let accessSeqCounter = 0;
let cacheEpoch = 0;
let hydratedEpoch = -1;
let hydrationEpoch = -1;
let hydrationPromise: Promise<void> | null = null;
let pendingDelete: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let indexDirty = false;
let listenersAttached = false;

function getCachesApi(): CacheStorage | null {
  if (typeof caches === 'undefined' || !caches || typeof caches.open !== 'function') {
    return null;
  }
  return caches;
}

function getCurrentOrigin(): string | null {
  if (typeof globalThis === 'undefined') return null;
  const loc = (globalThis as { location?: { origin?: string } }).location;
  if (!loc || typeof loc.origin !== 'string') return null;
  return /^https?:\/\//i.test(loc.origin) ? loc.origin : null;
}

function normalizeCoverCacheKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hashIdx = trimmed.indexOf('#');
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  if (!withoutHash || withoutHash === INDEX_CACHE_KEY) return null;

  if (withoutHash.startsWith('/')) {
    return withoutHash;
  }

  try {
    const parsed = new URL(withoutHash);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const origin = getCurrentOrigin();
    const pathAndSearch = `${parsed.pathname}${parsed.search}`;
    if (pathAndSearch === INDEX_CACHE_KEY) return null;
    if (origin && parsed.origin === origin) {
      return pathAndSearch;
    }
    return `${parsed.origin}${pathAndSearch}`;
  } catch {
    return null;
  }
}

function normalizeMimeType(mime: string | null | undefined): string {
  const cleaned = (mime || '').trim().toLowerCase().split(';')[0];
  if (!cleaned) return 'image/jpeg';
  if (cleaned === 'image/jpg') return 'image/jpeg';
  return cleaned;
}

function nextAccessSeq(): number {
  accessSeqCounter += 1;
  return accessSeqCounter;
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { name?: string; code?: number; message?: string };
  if (record.name === 'QuotaExceededError' || record.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  if (record.code === 22 || record.code === 1014) {
    return true;
  }
  return typeof record.message === 'string' && /quota/i.test(record.message);
}

function clearFlushTimer(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function removeIndexEntry(key: string): PersistentCoverIndexEntry | null {
  const existing = indexMap.get(key);
  if (!existing) return null;
  indexMap.delete(key);
  totalBytes = Math.max(0, totalBytes - existing.byteSize);
  return existing;
}

function setIndexEntryMru(entry: PersistentCoverIndexEntry): void {
  const existing = indexMap.get(entry.key);
  if (existing) {
    totalBytes = Math.max(0, totalBytes - existing.byteSize);
    indexMap.delete(entry.key);
  }
  indexMap.set(entry.key, entry);
  totalBytes += entry.byteSize;
}

function recomputeTotalBytes(): void {
  let sum = 0;
  for (const entry of indexMap.values()) {
    sum += entry.byteSize;
  }
  totalBytes = sum;
}

function parseFiniteNonNegative(raw: string | number | null | undefined, fallback: number): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }
  return fallback;
}

function parseCacheRequestKey(rawKey: string): string | null {
  return normalizeCoverCacheKey(rawKey);
}

function attachLifecycleListeners(): void {
  if (listenersAttached) return;
  if (typeof globalThis === 'undefined') return;

  const doc = (globalThis as { document?: Document }).document;
  const win = (globalThis as { window?: Window }).window;
  let attachedAny = false;

  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'hidden' && indexDirty) {
        void flushPersistentCoverIndex();
      }
    });
    attachedAny = true;
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('pagehide', () => {
      if (indexDirty) {
        void flushPersistentCoverIndex();
      }
    });
    attachedAny = true;
  }

  if (attachedAny) {
    listenersAttached = true;
  }
}

async function openCoverCache(): Promise<Cache | null> {
  if (pendingDelete) {
    await pendingDelete;
  }
  const cachesApi = getCachesApi();
  if (!cachesApi) return null;
  try {
    return await cachesApi.open(MUSIC_PERSISTENT_COVER_CACHE_NAME);
  } catch {
    return null;
  }
}

function scheduleIndexFlush(): void {
  indexDirty = true;
  if (flushTimer !== null) return;
  if (!getCachesApi()) return;

  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushPersistentCoverIndex();
  }, FLUSH_DEBOUNCE_MS);
}

async function flushPersistentCoverIndex(): Promise<void> {
  clearFlushTimer();
  if (!indexDirty) return;

  const opEpoch = cacheEpoch;
  const snapshot: PersistentCoverIndexPayload = {
    version: INDEX_SCHEMA_VERSION,
    entries: Array.from(indexMap.values()),
  };
  indexDirty = false;

  const cache = await openCoverCache();
  if (!cache || opEpoch !== cacheEpoch) return;

  try {
    const response = new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    await cache.put(INDEX_CACHE_KEY, response);
  } catch {
    if (opEpoch === cacheEpoch) {
      indexDirty = true;
    }
  }
}

function evictOverflowKeys(reserveBytes: number, isNewKey: boolean, excludeKey: string): string[] {
  const evicted: string[] = [];
  const projectedExtraCount = isNewKey ? 1 : 0;

  while (
    indexMap.size + projectedExtraCount > PERSISTENT_COVER_MAX_ENTRIES ||
    totalBytes + reserveBytes > PERSISTENT_COVER_MAX_BYTES
  ) {
    let victimKey: string | null = null;
    for (const candidateKey of indexMap.keys()) {
      if (candidateKey !== excludeKey) {
        victimKey = candidateKey;
        break;
      }
    }
    if (!victimKey) break;
    removeIndexEntry(victimKey);
    evicted.push(victimKey);
  }

  return evicted;
}

function evictOldestFractionKeys(fraction: number, excludeKey: string): string[] {
  const count = indexMap.size;
  if (count === 0) return [];
  const targetEvict = Math.max(1, Math.ceil(count * fraction));
  const evicted: string[] = [];

  for (const candidateKey of Array.from(indexMap.keys())) {
    if (evicted.length >= targetEvict) break;
    if (candidateKey === excludeKey) continue;
    removeIndexEntry(candidateKey);
    evicted.push(candidateKey);
  }

  return evicted;
}

async function deleteKeysBestEffort(cache: Cache, keys: string[], opEpoch: number): Promise<void> {
  if (!keys.length || opEpoch !== cacheEpoch) return;
  await Promise.allSettled(keys.map((k) => cache.delete(k)));
}

async function writeCoverResponse(
  cache: Cache,
  key: string,
  blob: Blob,
  mimeType: string,
  now: number,
): Promise<void> {
  const response = new Response(blob, {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      [HEADER_BYTES]: String(blob.size),
      [HEADER_CREATED_AT]: String(now),
      [HEADER_LAST_ACCESSED]: String(now),
    },
  });
  await cache.put(key, response);
}

function sortEntriesOldestFirst(entries: PersistentCoverIndexEntry[]): PersistentCoverIndexEntry[] {
  return entries.sort((a, b) => {
    if (a.lastAccessedAt !== b.lastAccessedAt) {
      return a.lastAccessedAt - b.lastAccessedAt;
    }
    return a.accessSeq - b.accessSeq;
  });
}

async function rebuildIndexFromCacheKeys(cache: Cache, opEpoch: number): Promise<PersistentCoverIndexEntry[] | null> {
  if (typeof cache.keys !== 'function') return [];
  let requestKeys: readonly Request[];
  try {
    requestKeys = await cache.keys();
  } catch {
    return null;
  }
  if (opEpoch !== cacheEpoch) return null;

  const rebuilt: PersistentCoverIndexEntry[] = [];
  const now = Date.now();

  for (const req of requestKeys) {
    if (opEpoch !== cacheEpoch) return null;
    const rawUrl = typeof req === 'string' ? req : req?.url;
    const normalized = parseCacheRequestKey(rawUrl);
    if (!normalized) continue;

    try {
      const res = await cache.match(req);
      if (opEpoch !== cacheEpoch) return null;
      if (!res) continue;

      let byteSize = parseFiniteNonNegative(res.headers?.get?.(HEADER_BYTES), -1);
      if (byteSize < 0) {
        const blob = await res.blob();
        if (opEpoch !== cacheEpoch) return null;
        byteSize = blob.size;
      }
      if (byteSize <= 0) continue;

      const createdAt = parseFiniteNonNegative(res.headers?.get?.(HEADER_CREATED_AT), now);
      const lastAccessedAt = parseFiniteNonNegative(res.headers?.get?.(HEADER_LAST_ACCESSED), createdAt);
      rebuilt.push({
        key: normalized,
        byteSize,
        createdAt,
        lastAccessedAt,
        accessSeq: 0,
      });
    } catch {
      // Skip unreadable entry during rebuild.
    }
  }

  return sortEntriesOldestFirst(rebuilt);
}

export function getPersistentCoverCacheEpoch(): number {
  return cacheEpoch;
}

export function hydratePersistentCoverIndex(): Promise<void> {
  attachLifecycleListeners();

  const currentEpoch = cacheEpoch;
  if (hydratedEpoch === currentEpoch) {
    return Promise.resolve();
  }
  if (hydrationPromise && hydrationEpoch === currentEpoch) {
    return hydrationPromise;
  }

  const cachesApi = getCachesApi();
  if (!cachesApi) {
    hydratedEpoch = currentEpoch;
    return Promise.resolve();
  }

  hydrationEpoch = currentEpoch;
  let task!: Promise<void>;
  task = (async (): Promise<void> => {
    try {
      const cache = await openCoverCache();
      if (!cache || currentEpoch !== cacheEpoch) return;

      let loadedEntries: PersistentCoverIndexEntry[] | null = null;
      let shouldFlushAfterHydrate = false;

      try {
        const indexRes = await cache.match(INDEX_CACHE_KEY);
        if (currentEpoch !== cacheEpoch) return;
        if (indexRes) {
          const parsed = (await indexRes.json()) as Partial<PersistentCoverIndexPayload> | null;
          if (currentEpoch !== cacheEpoch) return;
          if (parsed && parsed.version === INDEX_SCHEMA_VERSION && Array.isArray(parsed.entries)) {
            const valid: PersistentCoverIndexEntry[] = [];
            for (const rawEntry of parsed.entries) {
              if (!rawEntry || typeof rawEntry !== 'object') continue;
              const normalized = normalizeCoverCacheKey(rawEntry.key);
              const byteSize = parseFiniteNonNegative(rawEntry.byteSize, 0);
              if (!normalized || byteSize <= 0) continue;
              const now = Date.now();
              const createdAt = parseFiniteNonNegative(rawEntry.createdAt, now);
              const lastAccessedAt = parseFiniteNonNegative(rawEntry.lastAccessedAt, createdAt);
              const accessSeq = parseFiniteNonNegative(rawEntry.accessSeq, 0);
              valid.push({
                key: normalized,
                byteSize,
                createdAt,
                lastAccessedAt,
                accessSeq,
              });
            }
            loadedEntries = sortEntriesOldestFirst(valid);
          }
        }
      } catch {
        // Corrupt or missing index falls through to key rebuild.
      }

      if (loadedEntries === null) {
        loadedEntries = await rebuildIndexFromCacheKeys(cache, currentEpoch);
        if (loadedEntries === null || currentEpoch !== cacheEpoch) return;
        shouldFlushAfterHydrate = loadedEntries.length > 0;
      }

      // Preserve any entries written in RAM concurrently while hydration was in flight.
      const concurrentEntries = Array.from(indexMap.values());
      indexMap.clear();

      let maxSeq = accessSeqCounter;
      for (const entry of loadedEntries) {
        if (entry.accessSeq > maxSeq) maxSeq = entry.accessSeq;
        indexMap.set(entry.key, entry);
      }
      for (const liveEntry of concurrentEntries) {
        if (liveEntry.accessSeq > maxSeq) maxSeq = liveEntry.accessSeq;
        indexMap.delete(liveEntry.key);
        indexMap.set(liveEntry.key, liveEntry);
      }
      accessSeqCounter = maxSeq;
      recomputeTotalBytes();

      const evicted = evictOverflowKeys(0, false, '');
      if (evicted.length > 0) {
        shouldFlushAfterHydrate = true;
        void deleteKeysBestEffort(cache, evicted, currentEpoch);
      }

      hydratedEpoch = currentEpoch;
      if (shouldFlushAfterHydrate) {
        scheduleIndexFlush();
      }
    } finally {
      if (hydrationPromise === task) {
        hydrationPromise = null;
        hydrationEpoch = -1;
      }
    }
  })();

  hydrationPromise = task;
  return task;
}

export function hasPersistentCoverHitSync(url: string | null | undefined): boolean {
  const key = normalizeCoverCacheKey(url);
  if (!key) return false;
  return indexMap.has(key);
}

export async function getPersistentCoverBlob(url: string): Promise<{ blob: Blob; stale: boolean } | null> {
  const key = normalizeCoverCacheKey(url);
  if (!key) return null;
  if (!getCachesApi()) return null;

  const opEpoch = cacheEpoch;
  if (hydratedEpoch !== opEpoch) {
    await hydratePersistentCoverIndex();
    if (opEpoch !== cacheEpoch) return null;
  }

  const entry = indexMap.get(key);
  if (!entry) return null;

  const cache = await openCoverCache();
  if (!cache || opEpoch !== cacheEpoch) return null;

  try {
    const response = await cache.match(key);
    if (opEpoch !== cacheEpoch) return null;
    if (!response) {
      if (removeIndexEntry(key)) {
        scheduleIndexFlush();
      }
      return null;
    }

    const blob = await response.blob();
    if (opEpoch !== cacheEpoch) return null;
    if (!blob || blob.size <= 0) {
      removeIndexEntry(key);
      void cache.delete(key).catch(() => undefined);
      scheduleIndexFlush();
      return null;
    }

    const now = Date.now();
    const currentEntry = indexMap.get(key) ?? entry;
    const stale = now - currentEntry.createdAt > PERSISTENT_COVER_REVALIDATE_TTL_MS;

    const updated: PersistentCoverIndexEntry = {
      key,
      byteSize: blob.size,
      createdAt: currentEntry.createdAt,
      lastAccessedAt: now,
      accessSeq: nextAccessSeq(),
    };
    setIndexEntryMru(updated);
    scheduleIndexFlush();

    return { blob, stale };
  } catch {
    return null;
  }
}

export async function putPersistentCoverBlob(
  url: string,
  blob: Blob,
  expectedEpoch?: number,
): Promise<boolean> {
  const key = normalizeCoverCacheKey(url);
  if (!key || !blob || blob.size <= 0 || blob.size > PERSISTENT_COVER_MAX_BYTES) {
    return false;
  }
  if (!getCachesApi()) return false;

  if (expectedEpoch !== undefined && expectedEpoch !== cacheEpoch) {
    return false;
  }
  const opEpoch = expectedEpoch ?? cacheEpoch;

  if (hydratedEpoch !== opEpoch) {
    await hydratePersistentCoverIndex();
    if (opEpoch !== cacheEpoch) return false;
  }

  const cache = await openCoverCache();
  if (!cache || opEpoch !== cacheEpoch) return false;

  const byteSize = blob.size;
  const mimeType = normalizeMimeType(blob.type);
  const now = Date.now();

  const existingBefore = indexMap.get(key);
  const projectedByteDelta = existingBefore ? byteSize - existingBefore.byteSize : byteSize;
  const isNewKey = !existingBefore;

  const evicted = evictOverflowKeys(projectedByteDelta, isNewKey, key);
  if (evicted.length > 0) {
    await deleteKeysBestEffort(cache, evicted, opEpoch);
    if (opEpoch !== cacheEpoch) return false;
  }

  let wrote = false;
  try {
    await writeCoverResponse(cache, key, blob, mimeType, now);
    wrote = true;
  } catch (err) {
    if (opEpoch !== cacheEpoch) return false;
    if (!isQuotaExceededError(err)) {
      return false;
    }

    const quotaEvicted = evictOldestFractionKeys(QUOTA_EVICT_FRACTION, key);
    await deleteKeysBestEffort(cache, quotaEvicted, opEpoch);
    if (opEpoch !== cacheEpoch) return false;

    try {
      await writeCoverResponse(cache, key, blob, mimeType, now);
      wrote = true;
    } catch {
      return false;
    }
  }

  if (!wrote) return false;
  if (opEpoch !== cacheEpoch) {
    void cache.delete(key).catch(() => undefined);
    return false;
  }

  setIndexEntryMru({
    key,
    byteSize,
    createdAt: now,
    lastAccessedAt: now,
    accessSeq: nextAccessSeq(),
  });

  const postWriteEvicted = evictOverflowKeys(0, false, key);
  if (postWriteEvicted.length > 0) {
    void deleteKeysBestEffort(cache, postWriteEvicted, opEpoch);
  }

  scheduleIndexFlush();
  return true;
}

export async function getPersistentCoverCacheStats(): Promise<{
  count: number;
  totalBytes: number;
  maxEntries: number;
  maxBytes: number;
}> {
  if (getCachesApi() && hydratedEpoch !== cacheEpoch) {
    await hydratePersistentCoverIndex();
  }
  return {
    count: indexMap.size,
    totalBytes,
    maxEntries: PERSISTENT_COVER_MAX_ENTRIES,
    maxBytes: PERSISTENT_COVER_MAX_BYTES,
  };
}

function clearSyncAndScheduleDelete(): Promise<void> {
  cacheEpoch += 1;
  hydratedEpoch = cacheEpoch;
  hydrationPromise = null;
  hydrationEpoch = -1;
  clearFlushTimer();
  indexDirty = false;
  indexMap.clear();
  totalBytes = 0;

  const cachesApi = getCachesApi();
  if (!cachesApi) return Promise.resolve();

  const deleteTask = cachesApi
    .delete(MUSIC_PERSISTENT_COVER_CACHE_NAME)
    .then(() => undefined)
    .catch(() => undefined);
  pendingDelete = deleteTask;
  void deleteTask.finally(() => {
    if (pendingDelete === deleteTask) {
      pendingDelete = null;
    }
  });
  return deleteTask;
}

export function clearPersistentCoverCache(): Promise<void> {
  return clearSyncAndScheduleDelete();
}

// Synchronous Safe Mode cleanup: advances epoch, clears RAM index, deletes Layer 2 cache only.
registerMusicSafetyCleanup(() => {
  void clearSyncAndScheduleDelete();
});
