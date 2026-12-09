/**
 * Transient IndexedDB cache for public Music Catalog v1 first-page discovery snapshots.
 *
 * Strictly isolated from `imagex_music_offline_v1` (permanent user library/downloads)
 * and from `imagex_timeline_catalog` (Timeline).
 *
 * Limits (Plano 2 §6.4):
 * - Format v1, max 20 first-page snapshots, max 2 MiB total, TTL 24h.
 * - Never stores search queries, radio results, credentials, or paginated cursors.
 * - Immediately locked and cleared on Safe Mode teardown.
 */

export const MUSIC_CATALOG_CACHE_DB_NAME = 'imagex_music_catalog_cache_v1';
export const MUSIC_CATALOG_CACHE_DB_VERSION = 1;
export const MUSIC_CATALOG_CACHE_STORE = 'snapshots';

export const MAX_CATALOG_CACHE_PAGES = 20;
export const MAX_CATALOG_CACHE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface CatalogSnapshotRecord<T = unknown> {
  cache_key: string;
  op: 'home' | 'explore' | 'artist' | 'album' | 'playlist' | 'mood' | 'collection';
  payload: T;
  byte_size: number;
  cached_at: number;
  expires_at: number;
}

let catalogCacheSafeModeLocked = false;
let cacheDbPromise: Promise<IDBDatabase> | null = null;
const memoryFallback = new Map<string, CatalogSnapshotRecord>();

export function setMusicCatalogCacheSafeModeLocked(locked: boolean): void {
  catalogCacheSafeModeLocked = locked;
  if (locked) {
    memoryFallback.clear();
  }
}

export function isMusicCatalogCacheSafeModeLocked(): boolean {
  return catalogCacheSafeModeLocked;
}

export function isCacheableCatalogOp(op: string): op is CatalogSnapshotRecord['op'] {
  return (
    op === 'home' ||
    op === 'explore' ||
    op === 'artist' ||
    op === 'album' ||
    op === 'playlist' ||
    op === 'mood' ||
    op === 'collection'
  );
}

function openCacheDb(): Promise<IDBDatabase> {
  if (cacheDbPromise) return cacheDbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('indexeddb_unavailable'));
  }
  cacheDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(MUSIC_CATALOG_CACHE_DB_NAME, MUSIC_CATALOG_CACHE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MUSIC_CATALOG_CACHE_STORE)) {
        const s = db.createObjectStore(MUSIC_CATALOG_CACHE_STORE, { keyPath: 'cache_key' });
        s.createIndex('by_cached_at', 'cached_at', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      cacheDbPromise = null;
      reject(req.error || new Error('catalog_cache_open_failed'));
    };
  });
  return cacheDbPromise;
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('catalog_cache_req_failed'));
  });
}

function txPromise(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('catalog_cache_tx_failed'));
    tx.onabort = () => reject(tx.error || new Error('catalog_cache_tx_aborted'));
  });
}

function estimateJsonBytes(payload: unknown): number {
  try {
    const str = JSON.stringify(payload);
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str).length : str.length * 2;
  } catch {
    return MAX_CATALOG_CACHE_BYTES + 1;
  }
}

export async function readCatalogSnapshot<T>(cacheKey: string): Promise<T | null> {
  if (catalogCacheSafeModeLocked) return null;
  const now = Date.now();

  const mem = memoryFallback.get(cacheKey);
  if (mem) {
    if (mem.expires_at > now) return mem.payload as T;
    memoryFallback.delete(cacheKey);
  }

  try {
    const db = await openCacheDb();
    const tx = db.transaction(MUSIC_CATALOG_CACHE_STORE, 'readonly');
    const rec: CatalogSnapshotRecord<T> | undefined = await reqPromise(
      tx.objectStore(MUSIC_CATALOG_CACHE_STORE).get(cacheKey),
    );
    if (!rec || rec.expires_at <= now || catalogCacheSafeModeLocked) {
      return null;
    }
    memoryFallback.set(cacheKey, rec);
    return rec.payload;
  } catch {
    return null;
  }
}

export async function writeCatalogSnapshot<T>(
  cacheKey: string,
  op: string,
  payload: T,
  hasCursor: boolean,
): Promise<void> {
  if (catalogCacheSafeModeLocked || hasCursor || !isCacheableCatalogOp(op)) {
    return;
  }
  const byteSize = estimateJsonBytes(payload);
  if (byteSize > MAX_CATALOG_CACHE_BYTES) return;

  const now = Date.now();
  const record: CatalogSnapshotRecord<T> = {
    cache_key: cacheKey,
    op,
    payload,
    byte_size: byteSize,
    cached_at: now,
    expires_at: now + CATALOG_CACHE_TTL_MS,
  };
  memoryFallback.set(cacheKey, record);

  try {
    const db = await openCacheDb();
    const tx = db.transaction(MUSIC_CATALOG_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(MUSIC_CATALOG_CACHE_STORE);
    store.put(record);

    const all: CatalogSnapshotRecord[] = await reqPromise(store.getAll());
    const valid = all.filter((item) => item.expires_at > now).sort((a, b) => b.cached_at - a.cached_at);
    for (const item of all) {
      if (item.expires_at <= now) store.delete(item.cache_key);
    }

    let keptBytes = 0;
    let keptCount = 0;
    for (const item of valid) {
      if (keptCount < MAX_CATALOG_CACHE_PAGES && keptBytes + item.byte_size <= MAX_CATALOG_CACHE_BYTES) {
        keptCount += 1;
        keptBytes += item.byte_size;
      } else {
        store.delete(item.cache_key);
        memoryFallback.delete(item.cache_key);
      }
    }
    await txPromise(tx);
  } catch {
    // Non-fatal: RAM fallback remains bounded
    if (memoryFallback.size > MAX_CATALOG_CACHE_PAGES) {
      const oldest = memoryFallback.keys().next().value;
      if (oldest) memoryFallback.delete(oldest);
    }
  }
}

export async function deleteCatalogSnapshotsByPrefix(prefix: string): Promise<void> {
  if (!prefix) return;
  for (const key of Array.from(memoryFallback.keys())) {
    if (key === prefix || key.startsWith(`${prefix}?`) || key.startsWith(prefix)) {
      memoryFallback.delete(key);
    }
  }
  try {
    const db = await openCacheDb();
    const tx = db.transaction(MUSIC_CATALOG_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(MUSIC_CATALOG_CACHE_STORE);
    const keys = await reqPromise(store.getAllKeys());
    for (const k of keys) {
      if (typeof k === 'string' && (k === prefix || k.startsWith(`${prefix}?`) || k.startsWith(prefix))) {
        store.delete(k);
      }
    }
    await txPromise(tx);
  } catch {
    // Best-effort delete when IDB is unavailable
  }
}

export async function clearMusicCatalogCache(): Promise<void> {
  memoryFallback.clear();
  try {
    const db = await openCacheDb();
    const tx = db.transaction(MUSIC_CATALOG_CACHE_STORE, 'readwrite');
    tx.objectStore(MUSIC_CATALOG_CACHE_STORE).clear();
    await txPromise(tx);
  } catch {
    // Best-effort clear when IDB is unavailable
  }
}

export async function getMusicCatalogCacheByteSize(): Promise<number> {
  if (catalogCacheSafeModeLocked) return 0;
  try {
    const db = await openCacheDb();
    const tx = db.transaction(MUSIC_CATALOG_CACHE_STORE, 'readonly');
    const all: CatalogSnapshotRecord[] = await reqPromise(tx.objectStore(MUSIC_CATALOG_CACHE_STORE).getAll());
    const now = Date.now();
    return all.filter((r) => r.expires_at > now).reduce((sum, r) => sum + (r.byte_size || 0), 0);
  } catch {
    return 0;
  }
}
