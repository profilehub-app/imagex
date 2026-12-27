import type { Album, ImageItem } from '../types';
import { isAndroidEmbeddedApp, isIosWebKit, resolveApiUrl } from './apiBase';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
  type BackgroundActivityStatus,
} from './backgroundActivityStore';
import { isSafeModeLocked } from './safeModeRuntime';
import {
  hold as holdScreenWakeLock,
  reacquireIfHeld as reacquireScreenWakeLock,
  release as releaseScreenWakeLock,
} from './screenWakeLock';
import {
  getBackgroundAudioPriority,
  setBackgroundAudioPriority,
  waitForBackgroundNetworkTurn,
  wakeBackgroundNetworkWaiters,
  type BackgroundNetworkPriorityState,
  type WaitForBackgroundTurnOptions,
} from './networkPriorityGate';
import { useSyncExternalStore } from 'react';

export const OFFLINE_PHOTOS_CHANGED_EVENT = 'imagex:photo-offline-changed';

const PHOTO_DB_NAME = 'imagex-offline-photos';
const PHOTO_DB_VERSION = 2;
const STORE_ALBUMS = 'albums';
const STORE_ORIGINALS = 'originals';
const STORE_PHOTO_ITEMS = 'photo_items';
const STORE_PENDING_TASKS = 'pending_tasks';
const PHOTO_KEY_SEP = '::';
const MIN_IMAGE_BYTES = 16;
const MAX_REVISION_RECONCILIATIONS = 3;

export type OfflinePhotoSavePhase = 'manifest' | 'downloading' | 'verifying' | 'saving';

export interface OfflinePhotoProgress {
  phase: OfflinePhotoSavePhase;
  saved: number;
  skipped?: number;
  total: number;
  bytesLoaded: number;
  percent: number;
}

export interface OfflinePhotoSaveResult {
  total: number;
  bytesLoaded: number;
  isNsfw: boolean;
  skippedCount?: number;
  sourceTotalCount?: number;
}

export class OfflinePhotoSaveError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly detail?: string;
  readonly photoIndex?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: string,
    options?: {
      status?: number;
      detail?: string;
      message?: string;
      photoIndex?: number;
      retryAfterMs?: number;
    },
  ) {
    super(options?.message || code);
    this.name = 'OfflinePhotoSaveError';
    this.code = code;
    this.status = options?.status;
    this.detail = options?.detail;
    this.photoIndex = options?.photoIndex;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

interface PhotoManifest {
  id: string;
  title: string;
  revision: string;
  coverIndex: number;
  isNsfw?: boolean;
  photos: Array<{ id: string; title: string }>;
}

interface PhotoBytes {
  bytes: ArrayBuffer;
  type: string;
}

export type OfflinePhotoAlbum = PhotoManifest & {
  cover: PhotoBytes;
  totalBytes?: number;
  storageFormat?: 'v2_items' | 'v1_array';
  skippedCount?: number;
  sourceTotalCount?: number;
  savedSourceIndices?: number[];
  skippedSourceIndices?: number[];
};

export interface OfflinePhotoAlbumSummary {
  id: string;
  title: string;
  photoCount: number;
  totalBytes: number;
  isNsfw: boolean;
}

export interface PersistedPhotoTask {
  id: string;
  title: string;
  isNsfw: boolean;
  manifest?: PhotoManifest;
  savedPhotoIds: string[];
  skippedPhotoIds?: string[];
  total: number;
  bytesLoaded: number;
  status: 'queued' | 'running' | 'paused' | 'failed';
  pausedByUser: boolean;
  interruptedBySystem: boolean;
  errorCode?: string;
  errorStatus?: number;
  errorMessage?: string;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// IndexedDB v2 singleton with self-healing (INV-006) & saveEpochs (INV-007)
// ---------------------------------------------------------------------------

let dbPromise: Promise<IDBDatabase> | null = null;
let activeDb: IDBDatabase | null = null;
const saveEpochs = new Map<string, number>();
const albumWriteChains = new Map<string, Promise<void>>();

function runAlbumWriteSerialized<T>(albumId: string, fn: () => Promise<T>): Promise<T> {
  const prev = albumWriteChains.get(albumId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  albumWriteChains.set(albumId, tail);
  void tail.finally(() => {
    if (albumWriteChains.get(albumId) === tail) {
      albumWriteChains.delete(albumId);
    }
  });
  return next;
}

function getSaveEpoch(id: string): number {
  return saveEpochs.get(id) ?? 0;
}

function bumpSaveEpoch(id: string): number {
  const next = getSaveEpoch(id) + 1;
  saveEpochs.set(id, next);
  return next;
}

function photoItemKey(albumId: string, photoId: string): string {
  return `${albumId}${PHOTO_KEY_SEP}${photoId}`;
}

function extractAlbumIdFromItemKey(key: IDBValidKey): string | null {
  if (typeof key !== 'string') return null;
  const sepIdx = key.lastIndexOf(PHOTO_KEY_SEP);
  if (sepIdx <= 0) return null;
  return key.slice(0, sepIdx);
}

function extractPhotoIdFromItemKey(albumId: string, key: IDBValidKey): string | null {
  if (typeof key !== 'string') return null;
  const prefix = `${albumId}${PHOTO_KEY_SEP}`;
  if (!key.startsWith(prefix)) return null;
  const photoId = key.slice(prefix.length);
  return photoId || null;
}

function photoItemKeyRange(albumId: string): IDBKeyRange | null {
  if (typeof IDBKeyRange === 'undefined' || typeof IDBKeyRange.bound !== 'function') {
    return null;
  }
  const prefix = `${albumId}${PHOTO_KEY_SEP}`;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

function hasV2Stores(db: IDBDatabase): boolean {
  return (
    Boolean(db.objectStoreNames?.contains?.(STORE_PHOTO_ITEMS)) &&
    Boolean(db.objectStoreNames?.contains?.(STORE_PENDING_TASKS))
  );
}

export function resetPhotoOfflineDbConnection(): void {
  const prev = activeDb;
  activeDb = null;
  dbPromise = null;
  if (prev) {
    try {
      prev.close();
    } catch {
      // Ignore errors while closing stale WebKit handles.
    }
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number | string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 'quota' ||
    e.code === 'quota_exceeded'
  );
}

function handleDbErrorMaybeReset(err: unknown): void {
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'InvalidStateError') {
    resetPhotoOfflineDbConnection();
  }
}

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('indexeddb_unavailable'));
  }
  if (dbPromise) return dbPromise;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PHOTO_DB_NAME, PHOTO_DB_VERSION);
    } catch (err) {
      dbPromise = null;
      reject(err);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_ALBUMS)) {
        db.createObjectStore(STORE_ALBUMS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_ORIGINALS)) {
        db.createObjectStore(STORE_ORIGINALS);
      }
      if (!db.objectStoreNames.contains(STORE_PHOTO_ITEMS)) {
        db.createObjectStore(STORE_PHOTO_ITEMS);
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_TASKS)) {
        db.createObjectStore(STORE_PENDING_TASKS, { keyPath: 'id' });
      }
    };
    request.onerror = () => {
      if (dbPromise === promise) dbPromise = null;
      reject(request.error);
    };
    request.onblocked = () => {
      if (dbPromise === promise) dbPromise = null;
      reject(new Error('photo_database_blocked'));
    };
    request.onsuccess = () => {
      const db = request.result;
      activeDb = db;
      db.onversionchange = () => {
        resetPhotoOfflineDbConnection();
      };
      db.onclose = () => {
        // Closed unexpectedly by iOS WebKit; next openDb() opens a fresh connection.
        if (activeDb === db) activeDb = null;
        if (dbPromise === promise) dbPromise = null;
      };
      resolve(db);
    };
  });
  dbPromise = promise;
  return promise;
}

async function read<T>(store: string, query: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store);
      const request = query(tx.objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
}

async function write(update: (albums: IDBObjectStore, originals: IDBObjectStore, tx: IDBTransaction) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ALBUMS, STORE_ORIGINALS], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      try {
        update(tx.objectStore(STORE_ALBUMS), tx.objectStore(STORE_ORIGINALS), tx);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
}

function getAllKeysCompat(store: IDBObjectStore, range?: IDBKeyRange | null): Promise<IDBValidKey[]> {
  return new Promise<IDBValidKey[]>((resolve, reject) => {
    if (typeof store.getAllKeys === 'function') {
      const req = range ? store.getAllKeys(range) : store.getAllKeys();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
      return;
    }
    if (typeof store.openKeyCursor === 'function') {
      const keys: IDBValidKey[] = [];
      const req = range ? store.openKeyCursor(range) : store.openKeyCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          keys.push(cursor.key);
          cursor.continue();
        } else {
          resolve(keys);
        }
      };
      req.onerror = () => reject(req.error);
      return;
    }
    resolve([]);
  });
}

function deleteAlbumItemsInStore(store: IDBObjectStore, albumId: string): void {
  const range = photoItemKeyRange(albumId);
  if (range) {
    store.delete(range);
    return;
  }
  const prefix = `${albumId}${PHOTO_KEY_SEP}`;
  if (typeof store.getAllKeys === 'function') {
    const req = store.getAllKeys();
    req.onsuccess = () => {
      const keys = Array.isArray(req.result) ? req.result : [];
      for (const k of keys) {
        if (typeof k === 'string' && k.startsWith(prefix)) {
          store.delete(k);
        }
      }
    };
  }
}

async function deleteAlbumTempData(albumId: string): Promise<void> {
  return runAlbumWriteSerialized(albumId, async () => {
    if (typeof indexedDB === 'undefined') return;
    let db: IDBDatabase;
    try {
      db = await openDb();
    } catch {
      return;
    }
    if (!hasV2Stores(db)) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_PHOTO_ITEMS, STORE_PENDING_TASKS], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
        tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
        tx.objectStore(STORE_PENDING_TASKS).delete(albumId);
        deleteAlbumItemsInStore(tx.objectStore(STORE_PHOTO_ITEMS), albumId);
      });
    } catch (err) {
      handleDbErrorMaybeReset(err);
    }
  });
}

async function persistPendingTaskRecord(
  record: PersistedPhotoTask,
  expectedEpoch?: number,
): Promise<void> {
  return runAlbumWriteSerialized(record.id, async () => {
    if (typeof indexedDB === 'undefined') return;
    if (expectedEpoch !== undefined && getSaveEpoch(record.id) !== expectedEpoch) return;
    let db: IDBDatabase;
    try {
      db = await openDb();
    } catch {
      return;
    }
    if (!hasV2Stores(db)) return;
    if (expectedEpoch !== undefined && getSaveEpoch(record.id) !== expectedEpoch) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_PENDING_TASKS], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
        tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
        if (expectedEpoch !== undefined && getSaveEpoch(record.id) !== expectedEpoch) {
          tx.abort();
          return;
        }
        const req = tx.objectStore(STORE_PENDING_TASKS).put(record);
        req.onerror = () => reject(req.error ?? new Error('photo_put_failed'));
      });
    } catch (err) {
      handleDbErrorMaybeReset(err);
      if (isQuotaExceededError(err)) throw err;
    }
  });
}

async function commitPhotoItemAndTask(
  albumId: string,
  photoId: string,
  photoBytes: PhotoBytes,
  taskRecord: PersistedPhotoTask,
  expectedEpoch: number,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  return runAlbumWriteSerialized(albumId, async () => {
    if (typeof indexedDB === 'undefined') return true;
    const db = await openDb();
    if (!hasV2Stores(db)) return false;
    try {
      let committed = false;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_PHOTO_ITEMS, STORE_PENDING_TASKS], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
        tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
        if (getSaveEpoch(albumId) !== expectedEpoch || shouldAbort?.()) {
          tx.abort();
          return;
        }
        const itemsStore = tx.objectStore(STORE_PHOTO_ITEMS);
        const pendingStore = tx.objectStore(STORE_PENDING_TASKS);
        const putItem = itemsStore.put(photoBytes, photoItemKey(albumId, photoId));
        putItem.onerror = () => reject(putItem.error ?? new Error('photo_put_failed'));
        const putTask = pendingStore.put(taskRecord);
        putTask.onerror = () => reject(putTask.error ?? new Error('photo_put_failed'));
        committed = true;
      });
      return committed;
    } catch (err) {
      handleDbErrorMaybeReset(err);
      throw err;
    }
  });
}

async function commitSinglePhotoItem(
  albumId: string,
  photoId: string,
  photoBytes: PhotoBytes,
  expectedEpoch: number,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  if (!hasV2Stores(db)) return false;
  try {
    let committed = false;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_PHOTO_ITEMS], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      if (getSaveEpoch(albumId) !== expectedEpoch || shouldAbort?.()) {
        tx.abort();
        return;
      }
      const putItem = tx.objectStore(STORE_PHOTO_ITEMS).put(photoBytes, photoItemKey(albumId, photoId));
      putItem.onerror = () => reject(putItem.error ?? new Error('photo_put_failed'));
      committed = true;
    });
    return committed;
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
}

async function readSinglePhotoItem(albumId: string, photoId: string): Promise<PhotoBytes | undefined> {
  const db = await openDb();
  if (!hasV2Stores(db)) return undefined;
  return read<PhotoBytes | undefined>(STORE_PHOTO_ITEMS, (store) => store.get(photoItemKey(albumId, photoId)));
}

async function readSavedPhotoIdsForAlbum(albumId: string): Promise<Set<string>> {
  if (typeof indexedDB === 'undefined') return new Set();
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return new Set();
  }
  if (!hasV2Stores(db)) return new Set();
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const tx = db.transaction([STORE_PHOTO_ITEMS]);
    getAllKeysCompat(tx.objectStore(STORE_PHOTO_ITEMS), photoItemKeyRange(albumId))
      .then(resolve, reject);
  }).catch(() => [] as IDBValidKey[]);
  const ids = new Set<string>();
  for (const key of keys) {
    const photoId = extractPhotoIdFromItemKey(albumId, key);
    if (photoId) ids.add(photoId);
  }
  return ids;
}

async function computeBytesLoadedForPhotoIds(albumId: string, photoIds: Set<string>): Promise<number> {
  if (!photoIds.size || typeof indexedDB === 'undefined') return 0;
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return 0;
  }
  if (!hasV2Stores(db)) return 0;
  try {
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction([STORE_PHOTO_ITEMS]);
      const store = tx.objectStore(STORE_PHOTO_ITEMS);
      let total = 0;
      let remaining = photoIds.size;
      const done = () => {
        remaining -= 1;
        if (remaining <= 0) resolve(total);
      };
      for (const pid of photoIds) {
        const req = store.get(photoItemKey(albumId, pid));
        req.onsuccess = () => {
          const item = req.result as PhotoBytes | undefined;
          total += item?.bytes?.byteLength || 0;
          done();
        };
        req.onerror = () => done();
      }
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    return 0;
  }
}

async function deleteObsoletePhotoItems(albumId: string, validPhotoIds: Set<string>): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return 0;
  }
  if (!hasV2Stores(db)) return 0;
  const savedKeys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const tx = db.transaction([STORE_PHOTO_ITEMS]);
    getAllKeysCompat(tx.objectStore(STORE_PHOTO_ITEMS), photoItemKeyRange(albumId))
      .then(resolve, reject);
  }).catch(() => [] as IDBValidKey[]);
  const obsoleteKeys: IDBValidKey[] = [];
  for (const key of savedKeys) {
    const photoId = extractPhotoIdFromItemKey(albumId, key);
    if (!photoId || !validPhotoIds.has(photoId)) {
      obsoleteKeys.push(key);
    }
  }
  if (!obsoleteKeys.length) return 0;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PHOTO_ITEMS], 'readwrite');
    const store = tx.objectStore(STORE_PHOTO_ITEMS);
    for (const key of obsoleteKeys) {
      store.delete(key);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
    tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
  }).catch((err) => {
    handleDbErrorMaybeReset(err);
  });
  return obsoleteKeys.length;
}

async function finalizeV2Album(
  manifest: PhotoManifest,
  cover: PhotoBytes,
  totalBytes: number,
  expectedEpoch: number,
  shouldAbort?: () => boolean,
  extraMeta?: {
    skippedCount?: number;
    sourceTotalCount?: number;
    savedSourceIndices?: number[];
    skippedSourceIndices?: number[];
  },
): Promise<void> {
  return runAlbumWriteSerialized(manifest.id, async () => {
    const db = await openDb();
    if (!hasV2Stores(db)) {
      throw new Error('photo_v2_stores_unavailable');
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_ALBUMS, STORE_PENDING_TASKS], 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
        tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
        if (getSaveEpoch(manifest.id) !== expectedEpoch || shouldAbort?.()) {
          tx.abort();
          return;
        }
        const record: OfflinePhotoAlbum = {
          ...manifest,
          isNsfw: Boolean(manifest.isNsfw),
          cover,
          totalBytes,
          storageFormat: 'v2_items',
          ...(extraMeta || {}),
        };
        const putAlbum = tx.objectStore(STORE_ALBUMS).put(record);
        putAlbum.onerror = () => reject(putAlbum.error ?? new Error('photo_put_failed'));
        tx.objectStore(STORE_PENDING_TASKS).delete(manifest.id);
      });
    } catch (err) {
      handleDbErrorMaybeReset(err);
      throw err;
    }
  });
}

export async function sweepOrphanPhotoItems(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return 0;
  }
  if (!hasV2Stores(db)) return 0;

  try {
    const liveIds = new Set<string>([...photoTasks.keys(), ...inFlight.keys()]);
    const [albumKeys, pendingKeys, itemKeys] = await new Promise<[IDBValidKey[], IDBValidKey[], IDBValidKey[]]>(
      (resolve, reject) => {
        const tx = db.transaction([STORE_ALBUMS, STORE_PENDING_TASKS, STORE_PHOTO_ITEMS]);
        Promise.all([
          getAllKeysCompat(tx.objectStore(STORE_ALBUMS)),
          getAllKeysCompat(tx.objectStore(STORE_PENDING_TASKS)),
          getAllKeysCompat(tx.objectStore(STORE_PHOTO_ITEMS)),
        ]).then(resolve, reject);
      },
    );
    for (const k of albumKeys) {
      if (typeof k === 'string' && k) liveIds.add(k);
    }
    for (const k of pendingKeys) {
      if (typeof k === 'string' && k) liveIds.add(k);
    }
    const orphanKeys: IDBValidKey[] = [];
    for (const key of itemKeys) {
      const albumId = extractAlbumIdFromItemKey(key);
      if (!albumId || !liveIds.has(albumId)) {
        orphanKeys.push(key);
      }
    }
    if (!orphanKeys.length) return 0;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_PHOTO_ITEMS], 'readwrite');
      const store = tx.objectStore(STORE_PHOTO_ITEMS);
      for (const key of orphanKeys) {
        store.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
    });
    return orphanKeys.length;
  } catch (err) {
    handleDbErrorMaybeReset(err);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Public readers & safety updates (100% v1 + v2 backwards compatible)
// ---------------------------------------------------------------------------

export function listOfflinePhotoAlbums(): Promise<OfflinePhotoAlbum[]> {
  return read(STORE_ALBUMS, (store) => store.getAll());
}

export async function listOfflinePhotoAlbumIds(): Promise<Set<string>> {
  const items = await listOfflinePhotoAlbums();
  return new Set(items.map((item) => item.id));
}

export async function readOfflinePhoto(id: string, index: number): Promise<PhotoBytes | undefined> {
  const manifest = await read<OfflinePhotoAlbum | undefined>(STORE_ALBUMS, (store) => store.get(id));
  if (manifest?.storageFormat === 'v2_items' && manifest.photos?.[index]) {
    const db = await openDb();
    if (hasV2Stores(db)) {
      const item = await readSinglePhotoItem(id, manifest.photos[index].id);
      if (item) return item;
    }
  }
  return read<PhotoBytes[] | undefined>(STORE_ORIGINALS, (store) => store.get(id)).then(
    (items) => items?.[index],
  );
}

export async function readOfflineAlbumPhotos(id: string): Promise<PhotoBytes[] | undefined> {
  const manifest = await read<OfflinePhotoAlbum | undefined>(STORE_ALBUMS, (store) => store.get(id));
  if (manifest?.storageFormat === 'v2_items' && Array.isArray(manifest.photos)) {
    const db = await openDb();
    if (hasV2Stores(db)) {
      const photos: PhotoBytes[] = [];
      for (const photo of manifest.photos) {
        const item = await readSinglePhotoItem(id, photo.id);
        photos.push(item || manifest.cover);
      }
      return photos;
    }
  }
  return read<PhotoBytes[] | undefined>(STORE_ORIGINALS, (store) => store.get(id));
}

export async function removeOfflinePhotoAlbum(id: string): Promise<void> {
  bumpSaveEpoch(id);
  const db = await openDb();
  const stores = hasV2Stores(db)
    ? [STORE_ALBUMS, STORE_ORIGINALS, STORE_PHOTO_ITEMS, STORE_PENDING_TASKS]
    : [STORE_ALBUMS, STORE_ORIGINALS];
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      tx.objectStore(STORE_ALBUMS).delete(id);
      tx.objectStore(STORE_ORIGINALS).delete(id);
      if (hasV2Stores(db)) {
        tx.objectStore(STORE_PENDING_TASKS).delete(id);
        deleteAlbumItemsInStore(tx.objectStore(STORE_PHOTO_ITEMS), id);
      }
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
  if (typeof window !== 'undefined') {
    completedAlbumIndexCache.delete(id);
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
}

export async function updateOfflinePhotoAlbumSafety(id: string, isNsfw: boolean): Promise<boolean> {
  const key = String(id || '').trim();
  if (!key || typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  let changed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ALBUMS], 'readwrite');
      const store = tx.objectStore(STORE_ALBUMS);
      const req = store.get(key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const existing = req.result as OfflinePhotoAlbum | undefined;
        if (!existing) return;
        const nextIsNsfw = Boolean(isNsfw);
        if (Boolean(existing.isNsfw) === nextIsNsfw) return;
        const putReq = store.put({ ...existing, isNsfw: nextIsNsfw });
        putReq.onerror = () => reject(putReq.error ?? new Error('photo_put_failed'));
        changed = true;
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
  if (changed && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
  return changed;
}

export async function updateOfflinePhotoAlbumsSafetyBatch(
  ids: string[],
  isNsfw: boolean,
): Promise<number> {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of ids || []) {
    const key = String(raw || '').trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  if (keys.length === 0 || typeof indexedDB === 'undefined') return 0;
  const nextIsNsfw = Boolean(isNsfw);
  const db = await openDb();
  let changedCount = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ALBUMS], 'readwrite');
      const store = tx.objectStore(STORE_ALBUMS);
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err || 'photo_batch_failed')));
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      tx.onerror = () => fail(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => fail(tx.error ?? new Error('photo_transaction_aborted'));
      for (const key of keys) {
        const req = store.get(key);
        req.onerror = () => fail(req.error ?? new Error('photo_read_failed'));
        req.onsuccess = () => {
          const existing = req.result as OfflinePhotoAlbum | undefined;
          if (!existing) return;
          if (Boolean(existing.isNsfw) === nextIsNsfw) return;
          const putReq = store.put({ ...existing, isNsfw: nextIsNsfw });
          putReq.onerror = () => fail(putReq.error ?? new Error('photo_put_failed'));
          changedCount++;
        };
      }
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
  if (changedCount > 0 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
  return changedCount;
}

export async function reconcileOfflinePhotoAlbumSafety(
  resolveIsNsfw: (id: string) => boolean | undefined,
): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  const db = await openDb();
  let changedCount = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ALBUMS], 'readwrite');
      const store = tx.objectStore(STORE_ALBUMS);
      const req = store.getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const rows = (req.result as OfflinePhotoAlbum[] | undefined) || [];
        for (const existing of rows) {
          const resolved = resolveIsNsfw(existing.id);
          if (typeof resolved !== 'boolean') continue;
          if (Boolean(existing.isNsfw) === resolved) continue;
          const putReq = store.put({ ...existing, isNsfw: resolved });
          putReq.onerror = () => reject(putReq.error ?? new Error('photo_put_failed'));
          changedCount++;
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('photo_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
    });
  } catch (err) {
    handleDbErrorMaybeReset(err);
    throw err;
  }
  if (changedCount > 0 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
  return changedCount;
}

export function photoObjectUrl(photo: PhotoBytes): string {
  return URL.createObjectURL(new Blob([photo.bytes], { type: photo.type }));
}

export async function getOfflinePhotoAlbumSummary(id: string): Promise<OfflinePhotoAlbumSummary | null> {
  const manifest = await read<OfflinePhotoAlbum | undefined>(STORE_ALBUMS, (store) => store.get(id));
  if (!manifest) return null;
  let totalBytes =
    typeof manifest.totalBytes === 'number' && Number.isFinite(manifest.totalBytes) && manifest.totalBytes > 0
      ? manifest.totalBytes
      : 0;
  if (totalBytes === 0) {
    if (manifest.storageFormat === 'v2_items') {
      totalBytes = await computeBytesLoadedForPhotoIds(
        id,
        new Set((manifest.photos || []).map((p) => p.id)),
      );
    } else {
      const originals = await read<PhotoBytes[] | undefined>(STORE_ORIGINALS, (store) => store.get(id));
      totalBytes = Array.isArray(originals)
        ? originals.reduce((sum, p) => sum + (p?.bytes?.byteLength || 0), 0)
        : (manifest.cover?.bytes?.byteLength || 0);
    }
  }
  return {
    id: manifest.id,
    title: manifest.title,
    photoCount: manifest.photos.length,
    totalBytes,
    isNsfw: Boolean(manifest.isNsfw),
  };
}

export function listOfflinePhotoAlbumsAsAlbums(): Promise<{
  albums: Album[];
  revokeAll: () => void;
}> {
  return listOfflinePhotoAlbums().then((items) => {
    const createdUrls: string[] = [];
    const albums: Album[] = items.map((item) => {
      const coverUrl = photoObjectUrl(item.cover);
      createdUrls.push(coverUrl);
      return {
        id: item.id,
        title: item.title,
        sourceUrl: '',
        sourceDomain: 'offline',
        coverImage: coverUrl,
        rawCoverImage: coverUrl,
        imageCount: item.photos.length,
        resolvedOriginalCount: item.photos.length,
        totalSizeBytes: item.totalBytes || item.cover.bytes.byteLength,
        createdAt: '',
        updatedAt: '',
        isFavorite: false,
        folder: 'Offline',
        mediaType: 'photo',
        images: [],
        tags: [],
        extractionMode: 'classic',
        aiModel: 'offline',
        durationSeconds: 0,
        sourceOrigin: 'local',
        contentSafety: {
          isNsfw: Boolean(item.isNsfw),
          override: 'auto',
          reason: 'offline_manifest',
          source: 'offline_manifest',
        },
      };
    });
    return {
      albums,
      revokeAll: () => {
        for (const u of createdUrls) {
          try { URL.revokeObjectURL(u); } catch { /* ignore */ }
        }
      },
    };
  });
}

export async function loadOfflinePhotoAlbumAsAlbum(id: string): Promise<{
  album: Album;
  revokeAll: () => void;
} | null> {
  const manifest = await read<OfflinePhotoAlbum | undefined>(STORE_ALBUMS, (store) => store.get(id));
  if (!manifest) return null;

  const createdUrls: string[] = [];
  let totalBytes = 0;
  const images: ImageItem[] = [];

  if (manifest.storageFormat === 'v2_items') {
    const db = await openDb();
    const useV2 = hasV2Stores(db);
    if (useV2) {
      for (let index = 0; index < manifest.photos.length; index += 1) {
        const photo = manifest.photos[index];
        const entry = (await readSinglePhotoItem(id, photo.id)) || manifest.cover;
        const url = photoObjectUrl(entry);
        createdUrls.push(url);
        const byteLen = entry.bytes.byteLength;
        totalBytes += byteLen;
        const rawExt = (entry.type.split('/')[1] || 'jpeg').toLowerCase();
        const safeFormat: ImageItem['format'] =
          rawExt === 'png' || rawExt === 'webp' || rawExt === 'avif' || rawExt === 'apng' || rawExt === 'gif'
            ? rawExt
            : 'jpeg';
        images.push({
          id: photo.id,
          title: photo.title || `#${index + 1}`,
          thumbnailUrl: url,
          previewUrl: url,
          originalUrl: url,
          rawThumbnailUrl: url,
          rawOriginalUrl: url,
          width: 0,
          height: 0,
          fileSizeBytes: byteLen,
          aspectRatio: '1:1',
          megapixels: 0,
          format: safeFormat,
          isAnimated: safeFormat === 'gif',
          isResolvedOriginal: true,
          status: 'resolved',
          aestheticScore: 0,
          sharpnessScore: 0,
          colorPalette: [],
          tags: [],
          isFavorite: false,
          mediaType: 'image',
        });
      }
    }
  }

  if (!images.length) {
    const originals = (await read<PhotoBytes[] | undefined>(STORE_ORIGINALS, (store) => store.get(id))) || [];
    if (!originals.length) return null;
    for (let index = 0; index < manifest.photos.length; index += 1) {
      const photo = manifest.photos[index];
      const entry = originals[index] || manifest.cover;
      const url = photoObjectUrl(entry);
      createdUrls.push(url);
      const byteLen = entry.bytes.byteLength;
      totalBytes += byteLen;
      const rawExt = (entry.type.split('/')[1] || 'jpeg').toLowerCase();
      const safeFormat: ImageItem['format'] =
        rawExt === 'png' || rawExt === 'webp' || rawExt === 'avif' || rawExt === 'apng' || rawExt === 'gif'
          ? rawExt
          : 'jpeg';
      images.push({
        id: photo.id,
        title: photo.title || `#${index + 1}`,
        thumbnailUrl: url,
        previewUrl: url,
        originalUrl: url,
        rawThumbnailUrl: url,
        rawOriginalUrl: url,
        width: 0,
        height: 0,
        fileSizeBytes: byteLen,
        aspectRatio: '1:1',
        megapixels: 0,
        format: safeFormat,
        isAnimated: safeFormat === 'gif',
        isResolvedOriginal: true,
        status: 'resolved',
        aestheticScore: 0,
        sharpnessScore: 0,
        colorPalette: [],
        tags: [],
        isFavorite: false,
        mediaType: 'image',
      });
    }
  }

  const coverUrl = images[manifest.coverIndex]?.originalUrl || images[0]?.originalUrl || '';

  return {
    album: {
      id: manifest.id,
      title: manifest.title,
      sourceUrl: '',
      sourceDomain: 'offline',
      coverImage: coverUrl,
      rawCoverImage: coverUrl,
      imageCount: images.length,
      resolvedOriginalCount: images.length,
      totalSizeBytes: manifest.totalBytes || totalBytes,
      createdAt: '',
      updatedAt: '',
      isFavorite: false,
      folder: 'Offline',
      mediaType: 'photo',
      images,
      tags: [],
      extractionMode: 'classic',
      aiModel: 'offline',
      durationSeconds: 0,
      sourceOrigin: 'local',
      contentSafety: {
        isNsfw: Boolean(manifest.isNsfw),
        override: 'auto',
        reason: 'offline_manifest',
        source: 'offline_manifest',
      },
    },
    revokeAll: () => {
      for (const u of createdUrls) {
        try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Zero-allocation binary header validation (no Image.decode / no GPU bitmap)
// ---------------------------------------------------------------------------

const SUPPORTED_OFFLINE_IMAGE_MIME = /^image\/(jpe?g|png|webp|avif|bmp|tiff|gif|heic)$/i;
const OFFLINE_DOWNLOAD_CONCURRENCY = 2;
const ISO_BMFF_IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

function readAscii4(view: Uint8Array, offset: number): string {
  if (offset + 4 > view.length) return '';
  return String.fromCharCode(view[offset], view[offset + 1], view[offset + 2], view[offset + 3]);
}

export function verifyImageBytesHeader(bytes: ArrayBuffer, _mimeType: string): void {
  if (!bytes || bytes.byteLength < MIN_IMAGE_BYTES) {
    throw new OfflinePhotoSaveError('photo_incomplete');
  }
  const headLen = Math.min(32, bytes.byteLength);
  const head = new Uint8Array(bytes, 0, headLen);

  // Skip optional UTF-8 BOM and ASCII whitespace to reject disguised HTML/XML/JSON.
  let textStart = 0;
  if (headLen >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    textStart = 3;
  }
  while (
    textStart < headLen &&
    (head[textStart] === 0x20 ||
      head[textStart] === 0x09 ||
      head[textStart] === 0x0a ||
      head[textStart] === 0x0d)
  ) {
    textStart += 1;
  }
  if (textStart < headLen) {
    const first = head[textStart];
    if (first === 0x3c /* < */ || first === 0x7b /* { */ || first === 0x5b /* [ */) {
      throw new OfflinePhotoSaveError('invalid_image_type');
    }
  }

  // JPEG: FF D8 FF
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return;
  }
  // GIF: GIF87a / GIF89a
  if (
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return;
  }
  // WebP: RIFF....WEBP
  if (readAscii4(head, 0) === 'RIFF' && readAscii4(head, 8) === 'WEBP') return;
  // BMP: BM
  if (head[0] === 0x42 && head[1] === 0x4d) return;
  // TIFF: II*\0 or MM\0*
  if (
    (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
    (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a)
  ) {
    return;
  }
  // AVIF / HEIC (ISO BMFF): offset 4..7 'ftyp' + compatible brand (scan up to 128 bytes of ftyp box)
  if (readAscii4(head, 4) === 'ftyp') {
    const majorBrand = readAscii4(head, 8).toLowerCase();
    if (ISO_BMFF_IMAGE_BRANDS.has(majorBrand)) return;
    const boxSize =
      ((head[0] << 24) >>> 0) + (head[1] << 16) + (head[2] << 8) + head[3];
    const scanEnd = Math.min(
      bytes.byteLength,
      128,
      boxSize >= 16 ? boxSize : 32,
    );
    const ftypView = new Uint8Array(bytes, 0, scanEnd);
    for (let off = 16; off + 4 <= scanEnd; off += 4) {
      if (ISO_BMFF_IMAGE_BRANDS.has(readAscii4(ftypView, off).toLowerCase())) return;
    }
  }

  throw new OfflinePhotoSaveError('decode_failed');
}

// ---------------------------------------------------------------------------
// Network priority & fetch helpers
// ---------------------------------------------------------------------------

export type OfflinePhotoAudioPriorityState = BackgroundNetworkPriorityState;

export function setOfflinePhotoAudioPriority(next: OfflinePhotoAudioPriorityState): void {
  setBackgroundAudioPriority(next);
}

export function getOfflinePhotoAudioPriority(): OfflinePhotoAudioPriorityState {
  return getBackgroundAudioPriority();
}

async function waitForOfflinePhotoTurn(
  workerIndex: number,
  signal: AbortSignal,
  opts?: WaitForBackgroundTurnOptions,
): Promise<void> {
  await waitForBackgroundNetworkTurn(workerIndex, signal, opts);
}

function requestCredentials(): RequestCredentials {
  return isAndroidEmbeddedApp() ? 'include' : 'same-origin';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Offline save aborted', 'AbortError');
  }
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) {
    const ms = Math.round(numeric * 1000);
    return Math.max(500, Math.min(30_000, ms));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.round(dateMs - nowMs);
    return Math.max(500, Math.min(30_000, delta));
  }
  return null;
}

async function readErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const payload = await response.json();
      if (typeof payload?.detail === 'string' && payload.detail.trim()) return payload.detail.trim();
      if (typeof payload?.detail?.code === 'string') return payload.detail.code;
      if (typeof payload?.error === 'string' && payload.error.trim()) return payload.error.trim();
      if (typeof payload?.code === 'string' && payload.code.trim()) return payload.code.trim();
      return undefined;
    }
    const text = (await response.text()).trim();
    if (!text) return undefined;
    // Ignore HTML error pages (e.g. Tailscale / reverse-proxy 502 Bad Gateway markup)
    // so callers recognize the absence of a structured backend detail code.
    if (/^<!doctype\b|^<html\b|<head\b|<body\b/i.test(text) || contentType.includes('text/html')) {
      return undefined;
    }
    return text.slice(0, 120);
  } catch {
    return undefined;
  }
}

const TRANSIENT_OFFLINE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const OFFLINE_FETCH_RETRY_DELAYS_MS = [1000, 2500, 5000, 9000];
const LARGE_ALBUM_PACING_THRESHOLD = 30;
const HEALTHY_RECOVERY_COUNT = 5;

function retryJitterMs(): number {
  return 100 + Math.floor(Math.random() * 401);
}

function pacingDelayMs(): number {
  return 150 + Math.floor(Math.random() * 181);
}

function getEffectiveDownloadConcurrency(): number {
  return isIosWebKit() ? 1 : OFFLINE_DOWNLOAD_CONCURRENCY;
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Offline save aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchOriginal(
  path: string,
  signal?: AbortSignal,
  options?: {
    onTransientPressure?: (status: number, delayMs: number) => void;
    photoIndex?: number;
  },
): Promise<PhotoBytes> {
  let response: Response | null = null;
  let lastRetryAfterMs: number | undefined;
  for (let attempt = 0; attempt <= OFFLINE_FETCH_RETRY_DELAYS_MS.length; attempt += 1) {
    throwIfAborted(signal);
    try {
      response = await fetch(resolveApiUrl(path), {
        cache: 'no-store',
        credentials: requestCredentials(),
        redirect: 'follow',
        signal,
      });
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      if (attempt < OFFLINE_FETCH_RETRY_DELAYS_MS.length) {
        const delayMs = OFFLINE_FETCH_RETRY_DELAYS_MS[attempt] + retryJitterMs();
        await waitWithAbort(delayMs, signal);
        continue;
      }
      throw new OfflinePhotoSaveError('network_error', { photoIndex: options?.photoIndex });
    }
    if (TRANSIENT_OFFLINE_HTTP_STATUSES.has(response.status)) {
      const raMs = parseRetryAfterMs(response.headers.get('Retry-After'));
      lastRetryAfterMs = raMs ?? undefined;
      const baseDelay = raMs ?? OFFLINE_FETCH_RETRY_DELAYS_MS[Math.min(attempt, OFFLINE_FETCH_RETRY_DELAYS_MS.length - 1)];
      const delayMs = baseDelay + retryJitterMs();
      if (response.status === 429 || response.status === 503) {
        options?.onTransientPressure?.(response.status, delayMs);
      }
      if (attempt < OFFLINE_FETCH_RETRY_DELAYS_MS.length) {
        await waitWithAbort(delayMs, signal);
        continue;
      }
    }
    break;
  }
  if (!response) throw new OfflinePhotoSaveError('network_error', { photoIndex: options?.photoIndex });
  const type = (response.headers.get('Content-Type')?.split(';')[0] || '').trim().toLowerCase();
  if (response.status !== 200) {
    const detail = await readErrorDetail(response);
    if (response.status === 403 && detail && /safe|nsfw/i.test(detail)) {
      throw new OfflinePhotoSaveError('safe_mode_blocked', { status: response.status, detail, photoIndex: options?.photoIndex });
    }
    if (response.status === 409 || detail === 'offline_photo_manifest_changed') {
      throw new OfflinePhotoSaveError('manifest_changed', { status: response.status, detail, photoIndex: options?.photoIndex });
    }
    throw new OfflinePhotoSaveError(`photo_response_${response.status}`, {
      status: response.status,
      detail,
      photoIndex: options?.photoIndex,
      retryAfterMs: lastRetryAfterMs,
    });
  }
  if (!SUPPORTED_OFFLINE_IMAGE_MIME.test(type)) {
    throw new OfflinePhotoSaveError('invalid_image_type', { status: response.status, detail: type || 'unknown' });
  }
  const normalizedType = type === 'image/jpg' ? 'image/jpeg' : type;
  const bytes = await response.arrayBuffer();
  const length = response.headers.get('Content-Length');
  if (!bytes.byteLength || (length !== null && Number.isFinite(Number(length)) && Number(length) > 0 && Number(length) !== bytes.byteLength)) {
    throw new OfflinePhotoSaveError('photo_incomplete');
  }
  verifyImageBytesHeader(bytes, normalizedType);
  return { bytes, type: normalizedType };
}

// ---------------------------------------------------------------------------
// Legacy saveOfflinePhotoAlbum API (now incremental v2_items + header verify)
// ---------------------------------------------------------------------------

function isPerPhotoUnavailableError(err: unknown): boolean {
  return (
    err instanceof OfflinePhotoSaveError &&
    (err.status === 404 || err.status === 410) &&
    err.detail === 'offline_photo_original_unavailable'
  );
}

function buildFinalizedManifest(
  manifest: PhotoManifest,
  savedPhotoIds: Set<string>,
  skippedPhotoIds: Set<string>,
): {
  effectiveManifest: PhotoManifest;
  savedSourceIndices: number[];
  skippedSourceIndices: number[];
} {
  const savedSourceIndices: number[] = [];
  const skippedSourceIndices: number[] = [];
  const effectivePhotos: Array<{ id: string; title: string }> = [];
  const originalCoverId = manifest.photos[manifest.coverIndex]?.id;
  let effectiveCoverIndex = -1;

  for (let i = 0; i < manifest.photos.length; i += 1) {
    const p = manifest.photos[i];
    if (savedPhotoIds.has(p.id)) {
      if (p.id === originalCoverId) {
        effectiveCoverIndex = effectivePhotos.length;
      }
      savedSourceIndices.push(i);
      effectivePhotos.push(p);
    } else if (skippedPhotoIds.has(p.id)) {
      skippedSourceIndices.push(i);
    }
  }
  if (effectiveCoverIndex < 0) effectiveCoverIndex = 0;
  return {
    effectiveManifest: {
      ...manifest,
      photos: effectivePhotos,
      coverIndex: effectiveCoverIndex,
    },
    savedSourceIndices,
    skippedSourceIndices,
  };
}

const inFlight = new Map<string, Promise<OfflinePhotoSaveResult>>();

export function saveOfflinePhotoAlbum(
  id: string,
  onProgress: (saved: number, total: number, progress?: OfflinePhotoProgress) => void,
  options?: { signal?: AbortSignal },
): Promise<OfflinePhotoSaveResult> {
  const existing = inFlight.get(id);
  if (existing && !options?.signal) return existing;
  const callerSignal = options?.signal;
  const internalController = new AbortController();
  const onCallerAbort = () => internalController.abort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const epoch = getSaveEpoch(id);
  const wakeToken = `photo-offline-legacy:${id}`;

  const save = (async (): Promise<OfflinePhotoSaveResult> => {
    const path = `/api/albums/${encodeURIComponent(id)}/offline`;
    const loadManifest = async (): Promise<PhotoManifest> => {
      throwIfAborted(internalController.signal);
      let response: Response;
      try {
        response = await fetch(resolveApiUrl(path), {
          cache: 'no-store',
          credentials: requestCredentials(),
          redirect: 'follow',
          signal: internalController.signal,
        });
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        throw new OfflinePhotoSaveError('network_error');
      }
      if (response.status !== 200) {
        const detail = await readErrorDetail(response);
        if (response.status === 403) {
          throw new OfflinePhotoSaveError('safe_mode_blocked', { status: response.status, detail });
        }
        if (response.status === 422 && detail === 'offline_photo_album_required') {
          throw new OfflinePhotoSaveError('not_photo_album', { status: response.status, detail });
        }
        if (response.status === 422 && detail === 'offline_photo_original_unavailable') {
          throw new OfflinePhotoSaveError('original_unavailable', { status: response.status, detail });
        }
        throw new OfflinePhotoSaveError(`photo_manifest_${response.status}`, { status: response.status, detail });
      }
      const manifest: PhotoManifest = await response.json();
      if (
        manifest.id !== id ||
        typeof manifest.title !== 'string' ||
        !/^[a-f0-9]{64}$/.test(manifest.revision) ||
        !Array.isArray(manifest.photos) ||
        !manifest.photos.length ||
        !Number.isInteger(manifest.coverIndex) ||
        !manifest.photos[manifest.coverIndex] ||
        manifest.photos.some((photo) => !/^[a-f0-9]{64}$/.test(photo?.id)) ||
        new Set(manifest.photos.map((photo) => photo.id)).size !== manifest.photos.length
      ) {
        throw new OfflinePhotoSaveError('photo_manifest_invalid');
      }
      return manifest;
    };

    holdScreenWakeLock(wakeToken);
    try {
      onProgress(0, 0, { phase: 'manifest', saved: 0, skipped: 0, total: 0, bytesLoaded: 0, percent: 0 });
      const manifest = await loadManifest();
      const total = manifest.photos.length;

      let canUseV2 = false;
      if (typeof indexedDB !== 'undefined') {
        try {
          const db = await openDb();
          canUseV2 = hasV2Stores(db);
        } catch {
          canUseV2 = false;
        }
      }

      const fallbackImages: Array<PhotoBytes | undefined> | null = canUseV2 ? null : new Array(total);
      let coverPhoto: PhotoBytes | null = null;
      const savedPhotoIds = new Set<string>();
      const skippedPhotoIds = new Set<string>();
      let saved = 0;
      let bytesLoaded = 0;
      let nextIndex = 0;
      let firstError: unknown = null;

      onProgress(0, total, { phase: 'downloading', saved: 0, skipped: 0, total, bytesLoaded: 0, percent: 0 });

      const workerCount = Math.min(getEffectiveDownloadConcurrency(), total);
      const hasRemainingWork = () =>
        firstError === null && !internalController.signal.aborted && nextIndex < total;
      const workers = Array.from({ length: workerCount }, async (_, workerIndex) => {
        while (true) {
          if (!hasRemainingWork()) {
            wakeBackgroundNetworkWaiters();
            return;
          }
          await waitForOfflinePhotoTurn(workerIndex, internalController.signal, {
            shouldContinue: hasRemainingWork,
          });
          if (!hasRemainingWork()) {
            wakeBackgroundNetworkWaiters();
            return;
          }
          const currentIndex = nextIndex++;
          if (nextIndex >= total) wakeBackgroundNetworkWaiters();
          if (currentIndex >= total) return;
          const photo = manifest.photos[currentIndex];
          try {
            const downloaded = await fetchOriginal(
              `${path}/${photo.id}?revision=${manifest.revision}`,
              internalController.signal,
            );
            const byteLen = downloaded.bytes.byteLength;
            if (currentIndex === manifest.coverIndex) {
              coverPhoto = downloaded;
            }
            if (canUseV2) {
              await commitSinglePhotoItem(
                id,
                photo.id,
                downloaded,
                epoch,
                () => internalController.signal.aborted,
              );
              if (isIosWebKit()) await yieldToEventLoop();
            } else if (fallbackImages) {
              fallbackImages[currentIndex] = downloaded;
            }
            savedPhotoIds.add(photo.id);
            saved += 1;
            bytesLoaded += byteLen;
            onProgress(saved, total, {
              phase: 'downloading',
              saved,
              skipped: skippedPhotoIds.size,
              total,
              bytesLoaded,
              percent: Math.min(96, Math.round(((saved + skippedPhotoIds.size) / total) * 96)),
            });
          } catch (err) {
            if (isPerPhotoUnavailableError(err)) {
              skippedPhotoIds.add(photo.id);
              onProgress(saved, total, {
                phase: 'downloading',
                saved,
                skipped: skippedPhotoIds.size,
                total,
                bytesLoaded,
                percent: Math.min(96, Math.round(((saved + skippedPhotoIds.size) / total) * 96)),
              });
              continue;
            }
            if (firstError === null) {
              firstError = err;
              internalController.abort();
              wakeBackgroundNetworkWaiters();
            }
            return;
          }
        }
      });

      await Promise.all(workers);
      if (firstError !== null) {
        // Preserve already-downloaded v2 photo_items on error (zero data loss).
        if (canUseV2 && saved === 0 && !photoTasks.has(id)) await deleteAlbumTempData(id);
        throw firstError;
      }
      throwIfAborted(internalController.signal);
      if (saved === 0) {
        throw new OfflinePhotoSaveError('original_unavailable', {
          status: 404,
          detail: 'offline_photo_original_unavailable',
        });
      }

      onProgress(saved, total, { phase: 'verifying', saved, skipped: skippedPhotoIds.size, total, bytesLoaded, percent: 97 });
      if ((await loadManifest()).revision !== manifest.revision) {
        if (canUseV2 && saved === 0 && !photoTasks.has(id)) await deleteAlbumTempData(id);
        throw new OfflinePhotoSaveError('manifest_changed');
      }

      const { effectiveManifest, savedSourceIndices, skippedSourceIndices } = buildFinalizedManifest(
        manifest,
        savedPhotoIds,
        skippedPhotoIds,
      );
      const effectiveTotal = effectiveManifest.photos.length;
      const effectiveCoverPhotoId = effectiveManifest.photos[effectiveManifest.coverIndex].id;

      onProgress(saved, total, { phase: 'saving', saved, skipped: skippedPhotoIds.size, total, bytesLoaded, percent: 99 });
      if (canUseV2) {
        const cover =
          (manifest.photos[manifest.coverIndex].id === effectiveCoverPhotoId ? coverPhoto : null) ||
          (await readSinglePhotoItem(id, effectiveCoverPhotoId));
        if (!cover) throw new OfflinePhotoSaveError('photo_incomplete');
        await finalizeV2Album(
          effectiveManifest,
          cover,
          bytesLoaded,
          epoch,
          () => internalController.signal.aborted,
          {
            skippedCount: skippedSourceIndices.length,
            sourceTotalCount: manifest.photos.length,
            savedSourceIndices,
            skippedSourceIndices,
          },
        );
      } else if (fallbackImages) {
        const compactedImages = savedSourceIndices
          .map((origIdx) => fallbackImages[origIdx])
          .filter((item): item is PhotoBytes => Boolean(item));
        await write((albums, originals) => {
          albums.put({
            ...effectiveManifest,
            isNsfw: Boolean(effectiveManifest.isNsfw),
            cover: compactedImages[effectiveManifest.coverIndex],
            totalBytes: bytesLoaded,
            storageFormat: 'v1_array',
            skippedCount: skippedSourceIndices.length,
            sourceTotalCount: manifest.photos.length,
            savedSourceIndices,
            skippedSourceIndices,
          });
          originals.put(compactedImages, id);
        });
      }
      setCompletedAlbumIndexCache(id, savedSourceIndices, skippedSourceIndices);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
      }
      onProgress(effectiveTotal, total, { phase: 'saving', saved: effectiveTotal, skipped: skippedSourceIndices.length, total, bytesLoaded, percent: 100 });
      return {
        total: effectiveTotal,
        bytesLoaded,
        isNsfw: Boolean(manifest.isNsfw),
        skippedCount: skippedSourceIndices.length,
        sourceTotalCount: manifest.photos.length,
      };
    } finally {
      releaseScreenWakeLock(wakeToken);
    }
  })().finally(() => {
    callerSignal?.removeEventListener('abort', onCallerAbort);
    inFlight.delete(id);
  });

  if (!callerSignal) inFlight.set(id, save);
  return save;
}

// ---------------------------------------------------------------------------
// Incremental background task engine with single active queue & persistence
// ---------------------------------------------------------------------------

export interface OfflinePhotoItemStates {
  savedIndices: ReadonlySet<number>;
  skippedIndices: ReadonlySet<number>;
  isDownloading: boolean;
  isComplete: boolean;
}

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set<number>();
const EMPTY_ITEM_STATES: OfflinePhotoItemStates = {
  savedIndices: EMPTY_INDEX_SET,
  skippedIndices: EMPTY_INDEX_SET,
  isDownloading: false,
  isComplete: false,
};

interface CompletedAlbumIndexEntry {
  savedIndices: ReadonlySet<number>;
  skippedIndices: ReadonlySet<number>;
}

const completedAlbumIndexCache = new Map<string, CompletedAlbumIndexEntry>();
const completedAlbumIndexInFlight = new Set<string>();
const completedAlbumIndexListeners = new Set<() => void>();

function notifyCompletedIndexListeners(): void {
  for (const listener of completedAlbumIndexListeners) listener();
}

function setCompletedAlbumIndexCache(
  albumId: string,
  savedIndices: Iterable<number>,
  skippedIndices: Iterable<number>,
): void {
  completedAlbumIndexCache.set(albumId, {
    savedIndices: new Set<number>(savedIndices),
    skippedIndices: new Set<number>(skippedIndices),
  });
  notifyCompletedIndexListeners();
}

function ensureCompletedAlbumIndexCache(albumId: string, force = false): void {
  if (!albumId || typeof indexedDB === 'undefined') return;
  if ((!force && completedAlbumIndexCache.has(albumId)) || completedAlbumIndexInFlight.has(albumId)) return;
  completedAlbumIndexInFlight.add(albumId);
  void read<OfflinePhotoAlbum | undefined>(STORE_ALBUMS, (store) => store.get(albumId))
    .then((record) => {
      if (!record) {
        completedAlbumIndexCache.delete(albumId);
        notifyCompletedIndexListeners();
        return;
      }
      if (Array.isArray(record.savedSourceIndices)) {
        setCompletedAlbumIndexCache(
          albumId,
          record.savedSourceIndices,
          Array.isArray(record.skippedSourceIndices) ? record.skippedSourceIndices : [],
        );
      } else {
        // Legacy completed album saved before per-index tracking: all stored photos map 0..N-1.
        const indices = Array.from({ length: record.photos?.length || 0 }, (_, idx) => idx);
        setCompletedAlbumIndexCache(albumId, indices, []);
      }
    })
    .catch((err) => {
      console.warn('[photoOfflineDb] failed to read completed album index cache', albumId, err);
    })
    .finally(() => {
      completedAlbumIndexInFlight.delete(albumId);
    });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(OFFLINE_PHOTOS_CHANGED_EVENT, () => {
    for (const key of Array.from(completedAlbumIndexCache.keys())) {
      ensureCompletedAlbumIndexCache(key, true);
    }
    notifyCompletedIndexListeners();
  });
}

function buildSourceIndexSets(
  manifest: PhotoManifest | undefined,
  savedPhotoIds: Set<string>,
  skippedPhotoIds: Set<string>,
): { savedIndices: Set<number>; skippedIndices: Set<number> } {
  const savedIndices = new Set<number>();
  const skippedIndices = new Set<number>();
  if (!manifest?.photos?.length) return { savedIndices, skippedIndices };
  for (let i = 0; i < manifest.photos.length; i += 1) {
    const pid = manifest.photos[i].id;
    if (savedPhotoIds.has(pid)) savedIndices.add(i);
    else if (skippedPhotoIds.has(pid)) skippedIndices.add(i);
  }
  return { savedIndices, skippedIndices };
}

export interface OfflinePhotoTaskSnapshot {
  id: string;
  title: string;
  isNsfw: boolean;
  status: BackgroundActivityStatus;
  phase: OfflinePhotoSavePhase;
  saved: number;
  skipped: number;
  total: number;
  bytesLoaded: number;
  percent: number;
  savedIndices: ReadonlySet<number>;
  skippedIndices: ReadonlySet<number>;
  errorCode?: string;
  errorStatus?: number;
  errorMessage?: string;
}

interface InternalPhotoTask extends OfflinePhotoTaskSnapshot {
  manifest?: PhotoManifest;
  savedPhotoIds: Set<string>;
  skippedPhotoIds: Set<string>;
  /** Used ONLY when indexedDB v2 stores are unavailable (e.g. pure-Node unit tests). */
  memoryImages?: Map<string, PhotoBytes>;
  controller: AbortController | null;
  loopPromise: Promise<void> | null;
  pausedByUser: boolean;
  cancelledByUser: boolean;
  interruptedBySystem: boolean;
  suspendedBySystem: boolean;
  pendingResume?: boolean;
  running: boolean;
  epoch: number;
  updatedAt: number;
  hostCooldownUntil: number;
  effectiveConcurrency: number;
  consecutiveHealthyCount: number;
}

const photoTasks = new Map<string, InternalPhotoTask>();
const photoTaskSnapshots = new Map<string, OfflinePhotoTaskSnapshot>();
const photoTaskListeners = new Set<() => void>();
const photoSaveQueue: string[] = [];
let activePhotoTask: InternalPhotoTask | null = null;
let photoAutoResumeCleanup: (() => void) | null = null;
let photoResumeCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
let orphanSweepScheduled = false;

function toPersistedTask(task: InternalPhotoTask): PersistedPhotoTask {
  const persistedStatus: PersistedPhotoTask['status'] =
    task.status === 'running' ||
    task.status === 'queued' ||
    task.status === 'failed'
      ? task.status
      : 'paused';
  return {
    id: task.id,
    title: task.title,
    isNsfw: task.isNsfw,
    manifest: task.manifest,
    savedPhotoIds: Array.from(task.savedPhotoIds),
    skippedPhotoIds: Array.from(task.skippedPhotoIds),
    total: task.total,
    bytesLoaded: task.bytesLoaded,
    status: persistedStatus,
    pausedByUser: task.pausedByUser,
    interruptedBySystem: task.interruptedBySystem,
    errorCode: task.errorCode,
    errorStatus: task.errorStatus,
    errorMessage: task.errorMessage,
    updatedAt: task.updatedAt,
  };
}

function formatSimpleBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getPhotoCopy() {
  const isEn = getActivityLanguage() === 'en-US';
  return isEn
    ? {
        phaseManifest: 'Preparing manifest...',
        phaseDownloading: 'Downloading photos offline',
        phaseVerifying: 'Verifying integrity...',
        phaseSaving: 'Saving to device...',
        queued: 'Waiting in queue...',
        paused: 'Paused',
        pausedAfterRestart: (saved: number, total: number) =>
          `Paused after app restart — tap Resume (${saved}/${total} kept).`,
        quotaPaused: (saved: number, total: number) =>
          `Storage full — paused with ${saved}/${total} kept. Free space to Resume or tap Cancel.`,
        savedTitle: 'Album saved offline',
        saved: 'Album saved on this device.',
        savedMsg: (count: number, size: string, title: string) =>
          `${count} photos (${size}) from "${title}" are available offline.`,
        savedPartialMsg: (saved: number, total: number, size: string, title: string, skipped: number) =>
          `${saved}/${total} saved (${skipped} unavailable, ${size}) — "${title}".`,
        canceledTitle: 'Offline download canceled',
        canceledMsg: (title: string) => `Offline save for "${title}" was canceled.`,
        saveErrorTitle: 'Failed to save album offline',
        saveError: 'Could not save the complete album. Check the originals and try again.',
        safeModeBlocked: 'Blocked by Safe Mode. Disable Safe Mode to save this album offline.',
        networkError: 'Lost connection to the server while downloading.',
        originUnreachable: 'The original image host did not respond.',
        originInvalid: 'The original image host returned an invalid or blocked file.',
        notPhoto: 'Only albums with static photos can be saved offline.',
        unavailable: 'One or more originals in this album are unavailable from the source.',
        changed: 'The album changed while downloading. Please try again.',
        decode: 'One of the downloaded images is corrupted or uses an unsupported format.',
        quota: 'Storage is full. Free up space on this device and try again.',
        rateLimited: (photo: string, saved: number, total: number) =>
          `Paused at photo ${photo} — the image host rate-limited requests (HTTP 429). Wait a moment and tap Try again (${saved}/${total} kept).`,
        tempUnavailable: (photo: string, status: number, saved: number, total: number) =>
          `Temporary image host failure at photo ${photo} (HTTP ${status}). ${saved}/${total} kept — tap Try again.`,
        proxyDrop502: (photo: string, saved: number, total: number) =>
          `Connection interrupted at photo ${photo} (HTTP 502 from proxy/Tailscale). Check connection and tap Try again (${saved}/${total} kept).`,
      }
    : {
        phaseManifest: 'Preparando manifesto...',
        phaseDownloading: 'Baixando fotos offline',
        phaseVerifying: 'Verificando integridade...',
        phaseSaving: 'Salvando no aparelho...',
        queued: 'Aguardando na fila...',
        paused: 'Pausado',
        pausedAfterRestart: (saved: number, total: number) =>
          `Pausado após reinício do app — toque em Retomar (${saved}/${total} mantidas).`,
        quotaPaused: (saved: number, total: number) =>
          `Espaço insuficiente — pausado com ${saved}/${total} mantidas. Libere espaço para Retomar ou toque em Cancelar.`,
        savedTitle: 'Álbum salvo offline',
        saved: 'Álbum salvo neste aparelho.',
        savedMsg: (count: number, size: string, title: string) =>
          `${count} fotos (${size}) de "${title}" estão disponíveis sem conexão.`,
        savedPartialMsg: (saved: number, total: number, size: string, title: string, skipped: number) =>
          `${saved}/${total} salvas (${skipped} indisponível(is), ${size}) — "${title}".`,
        canceledTitle: 'Download offline cancelado',
        canceledMsg: (title: string) => `O salvamento offline de "${title}" foi cancelado.`,
        saveErrorTitle: 'Falha ao salvar álbum offline',
        saveError: 'Não foi possível salvar o álbum completo. Verifique os originais e tente novamente.',
        safeModeBlocked: 'Bloqueado pelo Modo Seguro. Desative o Modo Seguro para salvar este álbum offline.',
        networkError: 'Sem conexão com o servidor durante o download.',
        originUnreachable: 'O servidor de origem das imagens não respondeu.',
        originInvalid: 'O servidor de origem retornou um arquivo inválido ou bloqueado.',
        notPhoto: 'Apenas álbuns compostos exclusivamente por fotos estáticas podem ser salvos offline.',
        unavailable: 'Um ou mais originais deste álbum estão indisponíveis na origem.',
        changed: 'O álbum foi alterado durante o download. Tente novamente.',
        decode: 'Uma das imagens retornadas está corrompida ou em formato não suportado.',
        quota: 'Espaço insuficiente. Libere espaço neste aparelho e tente novamente.',
        rateLimited: (photo: string, saved: number, total: number) =>
          `Pausado na foto ${photo} — o servidor de imagens limitou as requisições (HTTP 429). Aguarde um instante e toque em Tentar novamente (${saved}/${total} mantidas).`,
        tempUnavailable: (photo: string, status: number, saved: number, total: number) =>
          `Falha temporária no servidor de imagens na foto ${photo} (HTTP ${status}). ${saved}/${total} mantidas — toque em Tentar novamente.`,
        proxyDrop502: (photo: string, saved: number, total: number) =>
          `Conexão interrompida na foto ${photo} (HTTP 502 do proxy/Tailscale). Verifique a conexão e toque em Tentar novamente (${saved}/${total} mantidas).`,
      };
}

function describePhotoError(
  error: unknown,
  context?: { saved?: number; total?: number },
): { code?: string; status?: number; message: string } {
  const c = getPhotoCopy();
  const total = context?.total ?? 0;
  const saved = context?.saved ?? 0;
  if (isQuotaExceededError(error)) {
    return {
      code: 'quota',
      message: total > 0 ? c.quotaPaused(saved, total) : c.quota,
    };
  }
  if (error instanceof OfflinePhotoSaveError) {
    if (error.code === 'safe_mode_blocked') return { code: error.code, status: error.status, message: c.safeModeBlocked };
    if (error.code === 'network_error') return { code: error.code, status: error.status, message: `${c.saveError} ${c.networkError}` };
    if (error.code === 'not_photo_album') return { code: error.code, status: error.status, message: c.notPhoto };
    if (error.code === 'original_unavailable') return { code: error.code, status: error.status, message: `${c.saveError} ${c.unavailable}` };
    if (error.code === 'manifest_changed') return { code: error.code, status: error.status, message: `${c.saveError} ${c.changed}` };
    if (error.code === 'decode_failed' || error.code === 'invalid_image_type') {
      return { code: error.code, status: error.status, message: `${c.saveError} ${c.decode}` };
    }
    const photoLabel = error.photoIndex
      ? `${error.photoIndex}${total ? `/${total}` : ''}`
      : `?${total ? `/${total}` : ''}`;
    if (error.status === 429 || error.detail === 'offline_photo_origin_rate_limited') {
      return { code: error.code, status: error.status ?? 429, message: c.rateLimited(photoLabel, saved, total) };
    }
    if (
      error.status === 503 ||
      error.status === 504 ||
      error.detail === 'offline_photo_origin_unavailable' ||
      error.detail === 'offline_photo_origin_timeout'
    ) {
      const codeNum = error.status === 504 || error.detail === 'offline_photo_origin_timeout' ? 504 : 503;
      return { code: error.code, status: codeNum, message: c.tempUnavailable(photoLabel, codeNum, saved, total) };
    }
    if (error.status === 502 && !(error.detail && error.detail.startsWith('offline_photo_'))) {
      return { code: error.code, status: 502, message: c.proxyDrop502(photoLabel, saved, total) };
    }
    const suffix = error.status ? ` (HTTP ${error.status})` : '';
    if (error.detail === 'offline_photo_origin_unreachable') {
      return { code: error.code, status: error.status, message: `${c.saveError} ${c.originUnreachable}${suffix}` };
    }
    if (error.detail === 'offline_photo_original_invalid') {
      return { code: error.code, status: error.status, message: `${c.saveError} ${c.originInvalid}${suffix}` };
    }
    if (error.detail === 'offline_photo_original_unavailable') {
      return { code: error.code, status: error.status, message: `${c.saveError} ${c.unavailable}${suffix}` };
    }
    return { code: error.code, status: error.status, message: `${c.saveError}${suffix}` };
  }
  return { message: c.saveError };
}

function photoActivityId(albumId: string): string {
  return `photo-album:${albumId}`;
}

function publishPhotoTask(task: InternalPhotoTask): void {
  // Never let a stale/replaced task instance overwrite the live snapshot or drawer card.
  if (photoTasks.get(task.id) !== task) return;
  task.updatedAt = Date.now();
  if (task.status !== 'completed') {
    const { savedIndices, skippedIndices } = buildSourceIndexSets(
      task.manifest,
      task.savedPhotoIds,
      task.skippedPhotoIds,
    );
    task.skipped = task.skippedPhotoIds.size;
    task.savedIndices = savedIndices;
    task.skippedIndices = skippedIndices;
  }
  const snap: OfflinePhotoTaskSnapshot = {
    id: task.id,
    title: task.title,
    isNsfw: task.isNsfw,
    status: task.status,
    phase: task.phase,
    saved: task.saved,
    skipped: task.skipped,
    total: task.total,
    bytesLoaded: task.bytesLoaded,
    percent: task.percent,
    savedIndices: task.savedIndices,
    skippedIndices: task.skippedIndices,
    errorCode: task.errorCode,
    errorStatus: task.errorStatus,
    errorMessage: task.errorMessage,
  };
  photoTaskSnapshots.set(task.id, snap);

  const c = getPhotoCopy();
  const subtitle =
    task.status === 'paused'
      ? c.paused
      : task.status === 'queued'
      ? c.queued
      : task.status === 'completed'
      ? c.saved
      : task.status === 'failed'
      ? (task.errorMessage || c.saveError)
      : task.phase === 'manifest'
      ? c.phaseManifest
      : task.phase === 'verifying'
      ? c.phaseVerifying
      : task.phase === 'saving'
      ? c.phaseSaving
      : c.phaseDownloading;

  upsertBackgroundActivity({
    id: photoActivityId(task.id),
    kind: 'photo_album',
    title: task.title || task.id,
    subtitle,
    status: task.status,
    current: task.saved,
    total: task.total,
    bytesLoaded: task.bytesLoaded,
    percent:
      task.status === 'running' && task.phase === 'manifest'
        ? null
        : task.status === 'queued' && task.saved === 0
        ? null
        : task.percent,
    errorMessage: task.errorMessage,
    isNsfw: task.isNsfw,
    linkViewId: 'album-detail',
    linkAlbumId: task.id,
    updatedAt: task.updatedAt,
    onPause: task.status === 'running' ? () => pauseOfflinePhotoSave(task.id) : undefined,
    onResume: task.status === 'paused' ? () => void resumeOfflinePhotoSave(task.id) : undefined,
    onCancel:
      task.status === 'running' || task.status === 'paused' || task.status === 'queued'
        ? () => cancelOfflinePhotoSave(task.id)
        : undefined,
    onRetry:
      task.status === 'failed' || task.status === 'cancelled'
        ? () => void startOfflinePhotoSave(task.id, { title: task.title, photoCount: task.total, isNsfw: task.isNsfw })
        : undefined,
    onRestartFromScratch:
      task.status === 'paused' || task.status === 'failed'
        ? () => void restartOfflinePhotoSaveFromScratch(task.id)
        : undefined,
    onDismiss:
      task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
        ? () => dismissOfflinePhotoSave(task.id)
        : undefined,
  });

  for (const listener of photoTaskListeners) listener();
}

export function getOfflinePhotoSaveTask(id: string): OfflinePhotoTaskSnapshot | null {
  return id ? (photoTaskSnapshots.get(id) ?? null) : null;
}

export function subscribeOfflinePhotoSaveTasks(listener: () => void): () => void {
  photoTaskListeners.add(listener);
  return () => {
    photoTaskListeners.delete(listener);
  };
}

export function useOfflinePhotoSaveTask(id: string): OfflinePhotoTaskSnapshot | null {
  return useSyncExternalStore(
    subscribeOfflinePhotoSaveTasks,
    () => getOfflinePhotoSaveTask(id),
    () => getOfflinePhotoSaveTask(id),
  );
}

const itemStatesSnapshotCache = new Map<string, OfflinePhotoItemStates>();

export function getOfflinePhotoItemStates(id: string): OfflinePhotoItemStates {
  if (!id) return EMPTY_ITEM_STATES;
  const taskSnap = photoTaskSnapshots.get(id);
  if (taskSnap && taskSnap.status !== 'cancelled') {
    const isComplete = taskSnap.status === 'completed';
    if (isComplete) {
      const completed = completedAlbumIndexCache.get(id);
      if (completed) {
        const cached = itemStatesSnapshotCache.get(id);
        if (
          cached &&
          cached.isComplete &&
          !cached.isDownloading &&
          cached.savedIndices === completed.savedIndices &&
          cached.skippedIndices === completed.skippedIndices
        ) {
          return cached;
        }
        const next: OfflinePhotoItemStates = {
          savedIndices: completed.savedIndices,
          skippedIndices: completed.skippedIndices,
          isDownloading: false,
          isComplete: true,
        };
        itemStatesSnapshotCache.set(id, next);
        return next;
      }
      ensureCompletedAlbumIndexCache(id);
    }
    const isDownloading = taskSnap.status === 'running' || taskSnap.status === 'queued';
    const cached = itemStatesSnapshotCache.get(id);
    if (
      cached &&
      cached.isDownloading === isDownloading &&
      cached.isComplete === isComplete &&
      cached.savedIndices === taskSnap.savedIndices &&
      cached.skippedIndices === taskSnap.skippedIndices
    ) {
      return cached;
    }
    const next: OfflinePhotoItemStates = {
      savedIndices: taskSnap.savedIndices,
      skippedIndices: taskSnap.skippedIndices,
      isDownloading,
      isComplete,
    };
    itemStatesSnapshotCache.set(id, next);
    return next;
  }

  const completed = completedAlbumIndexCache.get(id);
  if (completed) {
    const cached = itemStatesSnapshotCache.get(id);
    if (
      cached &&
      cached.isComplete &&
      !cached.isDownloading &&
      cached.savedIndices === completed.savedIndices &&
      cached.skippedIndices === completed.skippedIndices
    ) {
      return cached;
    }
    const next: OfflinePhotoItemStates = {
      savedIndices: completed.savedIndices,
      skippedIndices: completed.skippedIndices,
      isDownloading: false,
      isComplete: true,
    };
    itemStatesSnapshotCache.set(id, next);
    return next;
  }
  ensureCompletedAlbumIndexCache(id);
  return EMPTY_ITEM_STATES;
}

function subscribeOfflinePhotoItemStates(listener: () => void): () => void {
  photoTaskListeners.add(listener);
  completedAlbumIndexListeners.add(listener);
  return () => {
    photoTaskListeners.delete(listener);
    completedAlbumIndexListeners.delete(listener);
  };
}

export function useOfflinePhotoItemStates(id: string): OfflinePhotoItemStates {
  return useSyncExternalStore(
    subscribeOfflinePhotoItemStates,
    () => getOfflinePhotoItemStates(id),
    () => getOfflinePhotoItemStates(id),
  );
}

async function fetchManifestForTask(id: string, signal: AbortSignal): Promise<PhotoManifest> {
  const path = `/api/albums/${encodeURIComponent(id)}/offline`;
  throwIfAborted(signal);
  let response: Response;
  try {
    response = await fetch(resolveApiUrl(path), {
      cache: 'no-store',
      credentials: requestCredentials(),
      redirect: 'follow',
      signal,
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err;
    throw new OfflinePhotoSaveError('network_error');
  }
  if (response.status !== 200) {
    const detail = await readErrorDetail(response);
    if (response.status === 403) {
      throw new OfflinePhotoSaveError('safe_mode_blocked', { status: response.status, detail });
    }
    if (response.status === 422 && detail === 'offline_photo_album_required') {
      throw new OfflinePhotoSaveError('not_photo_album', { status: response.status, detail });
    }
    if (response.status === 422 && detail === 'offline_photo_original_unavailable') {
      throw new OfflinePhotoSaveError('original_unavailable', { status: response.status, detail });
    }
    throw new OfflinePhotoSaveError(`photo_manifest_${response.status}`, { status: response.status, detail });
  }
  const manifest: PhotoManifest = await response.json();
  if (
    manifest.id !== id ||
    typeof manifest.title !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifest.revision) ||
    !Array.isArray(manifest.photos) ||
    !manifest.photos.length ||
    !Number.isInteger(manifest.coverIndex) ||
    !manifest.photos[manifest.coverIndex] ||
    manifest.photos.some((photo) => !/^[a-f0-9]{64}$/.test(photo?.id)) ||
    new Set(manifest.photos.map((photo) => photo.id)).size !== manifest.photos.length
  ) {
    throw new OfflinePhotoSaveError('photo_manifest_invalid');
  }
  return manifest;
}

function removeFromQueue(id: string): void {
  const idx = photoSaveQueue.indexOf(id);
  if (idx >= 0) photoSaveQueue.splice(idx, 1);
}

function enqueuePhotoTask(id: string): void {
  if (activePhotoTask?.id === id) return;
  if (!photoSaveQueue.includes(id)) {
    photoSaveQueue.push(id);
  }
}

function drainPhotoSaveQueue(): void {
  if (activePhotoTask !== null) return;
  while (photoSaveQueue.length > 0) {
    const nextId = photoSaveQueue.shift()!;
    const next = photoTasks.get(nextId);
    if (!next || next.running || next.cancelledByUser || next.pausedByUser) continue;
    if (next.status !== 'queued' && next.status !== 'paused') continue;
    if (next.isNsfw && isSafeModeLocked()) {
      next.pausedByUser = true;
      next.status = 'paused';
      next.errorCode = 'safe_mode_blocked';
      next.errorMessage = getPhotoCopy().safeModeBlocked;
      publishPhotoTask(next);
      void persistPendingTaskRecord(toPersistedTask(next), next.epoch).catch(() => {});
      continue;
    }
    const p = runPhotoTaskLoop(next);
    next.loopPromise = p;
    return;
  }
}

async function runPhotoTaskLoop(task: InternalPhotoTask): Promise<void> {
  if (task.running) return;
  if (activePhotoTask !== null && activePhotoTask !== task) {
    enqueuePhotoTask(task.id);
    task.status = 'queued';
    publishPhotoTask(task);
    void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    return;
  }

  activePhotoTask = task;
  task.running = true;
  task.pausedByUser = false;
  task.cancelledByUser = false;
  task.interruptedBySystem = false;
  task.suspendedBySystem = false;
  task.errorCode = undefined;
  task.errorStatus = undefined;
  task.errorMessage = undefined;
  task.epoch = getSaveEpoch(task.id);
  const controller = new AbortController();
  task.controller = controller;
  task.status = 'running';

  const wakeToken = `photo-offline:${task.id}:${task.epoch}`;
  holdScreenWakeLock(wakeToken);

  const path = `/api/albums/${encodeURIComponent(task.id)}/offline`;
  let firstError: unknown = null;
  let useIdbV2 = false;
  try {
    void navigator.storage?.persist?.().catch(() => false);
    if (task.isNsfw && isSafeModeLocked()) {
      throw new OfflinePhotoSaveError('safe_mode_blocked', { status: 403 });
    }

    if (typeof indexedDB !== 'undefined') {
      try {
        const db = await openDb();
        useIdbV2 = hasV2Stores(db);
      } catch {
        useIdbV2 = false;
      }
    }

    if (!useIdbV2 && !task.memoryImages) {
      task.memoryImages = new Map<string, PhotoBytes>();
    }

    if (!task.manifest) {
      task.phase = 'manifest';
      publishPhotoTask(task);
      const manifest = await fetchManifestForTask(task.id, controller.signal);
      if (getSaveEpoch(task.id) !== task.epoch || task.cancelledByUser) {
        return;
      }
      task.manifest = manifest;
      task.title = task.title || manifest.title;
      task.isNsfw = Boolean(task.isNsfw || manifest.isNsfw);
      task.total = manifest.photos.length;
      const validIds = new Set(manifest.photos.map((p) => p.id));
      for (const sid of Array.from(task.savedPhotoIds)) {
        if (!validIds.has(sid)) task.savedPhotoIds.delete(sid);
      }
      for (const kid of Array.from(task.skippedPhotoIds)) {
        if (!validIds.has(kid) || task.savedPhotoIds.has(kid)) task.skippedPhotoIds.delete(kid);
      }
      task.saved = task.savedPhotoIds.size;
      task.skipped = task.skippedPhotoIds.size;
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch);
      }
    }

    let reconcileAttempts = 0;
    const baseConcurrency = getEffectiveDownloadConcurrency();
    task.effectiveConcurrency = Math.min(task.effectiveConcurrency || baseConcurrency, baseConcurrency);

    while (true) {
      const manifest = task.manifest!;
      const total = manifest.photos.length;
      task.total = total;
      task.phase = 'downloading';
      task.saved = task.savedPhotoIds.size;
      task.skipped = task.skippedPhotoIds.size;
      task.percent = total > 0 ? Math.min(96, Math.round(((task.saved + task.skipped) / total) * 96)) : 0;
      publishPhotoTask(task);

      const pendingIndices: number[] = [];
      for (let i = 0; i < total; i += 1) {
        const pid = manifest.photos[i].id;
        if (!task.savedPhotoIds.has(pid) && !task.skippedPhotoIds.has(pid)) {
          pendingIndices.push(i);
        }
      }

      let cursor = 0;
      let commitChain: Promise<void> = Promise.resolve();
      const workerCount = Math.min(baseConcurrency, Math.max(1, pendingIndices.length));

      if (pendingIndices.length > 0) {
        const hasRemainingWork = () =>
          firstError === null &&
          !controller.signal.aborted &&
          !task.pausedByUser &&
          !task.cancelledByUser &&
          !task.suspendedBySystem &&
          getSaveEpoch(task.id) === task.epoch &&
          cursor < pendingIndices.length;

        const workers = Array.from({ length: workerCount }, async (_, workerIndex) => {
          while (true) {
            if (!hasRemainingWork()) {
              wakeBackgroundNetworkWaiters();
              return;
            }
            if (task.isNsfw && isSafeModeLocked()) {
              firstError = new OfflinePhotoSaveError('safe_mode_blocked', { status: 403 });
              controller.abort();
              wakeBackgroundNetworkWaiters();
              return;
            }
            // Pacing and shared backpressure BEFORE waitForOfflinePhotoTurn so audio priority remains strict.
            if (total > LARGE_ALBUM_PACING_THRESHOLD) {
              await waitWithAbort(pacingDelayMs(), controller.signal);
            }
            while (hasRemainingWork()) {
              const cooldownRemaining = task.hostCooldownUntil - Date.now();
              if (cooldownRemaining > 0) {
                await waitWithAbort(cooldownRemaining, controller.signal);
                continue;
              }
              if (task.effectiveConcurrency <= 1 && workerIndex > 0) {
                await waitWithAbort(200, controller.signal);
                continue;
              }
              break;
            }
            if (!hasRemainingWork()) {
              wakeBackgroundNetworkWaiters();
              return;
            }
            await waitForOfflinePhotoTurn(workerIndex, controller.signal, {
              shouldContinue: hasRemainingWork,
            });
            if (!hasRemainingWork()) {
              wakeBackgroundNetworkWaiters();
              return;
            }
            if (task.isNsfw && isSafeModeLocked()) {
              firstError = new OfflinePhotoSaveError('safe_mode_blocked', { status: 403 });
              controller.abort();
              wakeBackgroundNetworkWaiters();
              return;
            }
            const pos = cursor++;
            if (cursor >= pendingIndices.length) wakeBackgroundNetworkWaiters();
            if (pos >= pendingIndices.length) return;
            const idx = pendingIndices[pos];
            const photo = manifest.photos[idx];
            try {
              const downloaded = await fetchOriginal(
                `${path}/${photo.id}?revision=${manifest.revision}`,
                controller.signal,
                {
                  photoIndex: idx + 1,
                  onTransientPressure: (_status, delayMs) => {
                    task.hostCooldownUntil = Math.max(task.hostCooldownUntil, Date.now() + delayMs);
                    task.effectiveConcurrency = 1;
                    task.consecutiveHealthyCount = 0;
                  },
                },
              );
              const byteLen = downloaded.bytes.byteLength;
              let committed = false;

              // Serialize state + IDB commit per task so concurrent workers never drop
              // each other's savedPhotoIds or bytesLoaded updates.
              const runCommit = async () => {
                if (
                  task.savedPhotoIds.has(photo.id) ||
                  task.cancelledByUser ||
                  getSaveEpoch(task.id) !== task.epoch
                ) {
                  return;
                }
                const nextSavedIds = new Set(task.savedPhotoIds);
                nextSavedIds.add(photo.id);
                const nextBytesLoaded = task.bytesLoaded + byteLen;

                if (useIdbV2) {
                  const pendingRecord: PersistedPhotoTask = {
                    ...toPersistedTask(task),
                    savedPhotoIds: Array.from(nextSavedIds),
                    bytesLoaded: nextBytesLoaded,
                    updatedAt: Date.now(),
                  };
                  const ok = await commitPhotoItemAndTask(
                    task.id,
                    photo.id,
                    downloaded,
                    pendingRecord,
                    task.epoch,
                    () => task.cancelledByUser || task.epoch !== getSaveEpoch(task.id),
                  );
                  if (!ok) return;
                } else {
                  task.memoryImages?.set(photo.id, downloaded);
                }

                task.savedPhotoIds = nextSavedIds;
                task.saved = nextSavedIds.size;
                task.skipped = task.skippedPhotoIds.size;
                task.bytesLoaded = nextBytesLoaded;
                task.percent = Math.min(96, Math.round(((task.saved + task.skipped) / total) * 96));
                task.consecutiveHealthyCount += 1;
                if (
                  !isIosWebKit() &&
                  task.effectiveConcurrency < OFFLINE_DOWNLOAD_CONCURRENCY &&
                  task.consecutiveHealthyCount >= HEALTHY_RECOVERY_COUNT
                ) {
                  task.effectiveConcurrency = OFFLINE_DOWNLOAD_CONCURRENCY;
                }
                committed = true;
                publishPhotoTask(task);
              };

              const myCommit = commitChain.then(runCommit, runCommit);
              commitChain = myCommit.catch(() => {});
              await myCommit;

              // Release ArrayBuffer immediately after atomic IDB commit.
              if (committed && useIdbV2 && isIosWebKit()) await yieldToEventLoop();
            } catch (err) {
              if (task.pausedByUser || task.cancelledByUser || task.suspendedBySystem) {
                wakeBackgroundNetworkWaiters();
                return;
              }
              if (isPerPhotoUnavailableError(err)) {
                const runSkip = async () => {
                  if (
                    task.savedPhotoIds.has(photo.id) ||
                    task.skippedPhotoIds.has(photo.id) ||
                    task.cancelledByUser ||
                    getSaveEpoch(task.id) !== task.epoch
                  ) {
                    return;
                  }
                  const nextSkippedIds = new Set(task.skippedPhotoIds);
                  nextSkippedIds.add(photo.id);
                  if (useIdbV2) {
                    const pendingRecord: PersistedPhotoTask = {
                      ...toPersistedTask(task),
                      skippedPhotoIds: Array.from(nextSkippedIds),
                      updatedAt: Date.now(),
                    };
                    await persistPendingTaskRecord(pendingRecord, task.epoch).catch((persistErr) => {
                      console.warn('[photoOfflineDb] failed to persist skipped photo state', task.id, persistErr);
                    });
                  }
                  task.skippedPhotoIds = nextSkippedIds;
                  task.skipped = nextSkippedIds.size;
                  task.percent = Math.min(96, Math.round(((task.saved + task.skipped) / total) * 96));
                  publishPhotoTask(task);
                };
                const mySkip = commitChain.then(runSkip, runSkip);
                commitChain = mySkip.catch((chainErr) => {
                  console.warn('[photoOfflineDb] skip commit chain error', task.id, chainErr);
                });
                await mySkip;
                continue;
              }
              if (firstError === null) {
                firstError = err;
                controller.abort();
                wakeBackgroundNetworkWaiters();
              }
              return;
            }
          }
        });
        await Promise.all(workers);
      }

      if (task.suspendedBySystem && !task.cancelledByUser && !task.pausedByUser) {
        task.status = 'paused';
        if (useIdbV2) {
          await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
        }
        publishPhotoTask(task);
        return;
      }
      if (task.pausedByUser) {
        task.status = 'paused';
        if (useIdbV2) {
          await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
        }
        publishPhotoTask(task);
        return;
      }
      if (task.cancelledByUser || getSaveEpoch(task.id) !== task.epoch) {
        task.status = 'cancelled';
        task.savedPhotoIds.clear();
        task.skippedPhotoIds.clear();
        task.memoryImages = undefined;
        task.manifest = undefined;
        await deleteAlbumTempData(task.id);
        publishPhotoTask(task);
        const c = getPhotoCopy();
        emitBackgroundNotification({
          type: 'info',
          title: c.canceledTitle,
          message: c.canceledMsg(task.title),
          isNsfw: task.isNsfw,
          category: 'local',
          silent: true,
        });
        return;
      }
      if (firstError !== null) throw firstError;
      throwIfAborted(controller.signal);

      if (task.savedPhotoIds.size === 0) {
        throw new OfflinePhotoSaveError('original_unavailable', {
          status: 404,
          detail: 'offline_photo_original_unavailable',
        });
      }

      task.phase = 'verifying';
      task.percent = 97;
      publishPhotoTask(task);
      const fresh = await fetchManifestForTask(task.id, controller.signal);
      if (fresh.revision === manifest.revision) {
        break;
      }

      // Revision reconciliation: keep still-valid SHA-256 photo_items, delete only obsolete keys.
      if (reconcileAttempts >= MAX_REVISION_RECONCILIATIONS) {
        throw new OfflinePhotoSaveError('manifest_changed');
      }
      reconcileAttempts += 1;
      const validIds = new Set(fresh.photos.map((p) => p.id));
      if (useIdbV2) {
        await deleteObsoletePhotoItems(task.id, validIds);
      } else if (task.memoryImages) {
        for (const pid of Array.from(task.memoryImages.keys())) {
          if (!validIds.has(pid)) task.memoryImages.delete(pid);
        }
      }
      const retainedIds = new Set<string>();
      for (const pid of task.savedPhotoIds) {
        if (validIds.has(pid)) retainedIds.add(pid);
      }
      const retainedSkippedIds = new Set<string>();
      for (const pid of task.skippedPhotoIds) {
        if (validIds.has(pid) && !retainedIds.has(pid)) retainedSkippedIds.add(pid);
      }
      task.savedPhotoIds = retainedIds;
      task.skippedPhotoIds = retainedSkippedIds;
      task.bytesLoaded = useIdbV2
        ? await computeBytesLoadedForPhotoIds(task.id, retainedIds)
        : Array.from(task.memoryImages?.values() || []).reduce(
            (sum, img) => sum + (img?.bytes?.byteLength || 0),
            0,
          );
      task.manifest = fresh;
      task.title = task.title || fresh.title;
      task.isNsfw = Boolean(task.isNsfw || fresh.isNsfw);
      task.total = fresh.photos.length;
      task.saved = retainedIds.size;
      task.skipped = retainedSkippedIds.size;
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch);
      }
      publishPhotoTask(task);
    }

    const finalManifest = task.manifest!;
    const sourceTotal = finalManifest.photos.length;
    const { effectiveManifest, savedSourceIndices, skippedSourceIndices } = buildFinalizedManifest(
      finalManifest,
      task.savedPhotoIds,
      task.skippedPhotoIds,
    );
    const finalTotal = effectiveManifest.photos.length;
    const skippedCount = skippedSourceIndices.length;
    if (finalTotal === 0) {
      throw new OfflinePhotoSaveError('original_unavailable', {
        status: 404,
        detail: 'offline_photo_original_unavailable',
      });
    }
    task.phase = 'saving';
    task.percent = 99;
    publishPhotoTask(task);

    if (useIdbV2) {
      const coverPhotoId = effectiveManifest.photos[effectiveManifest.coverIndex].id;
      const cover = await readSinglePhotoItem(task.id, coverPhotoId);
      if (!cover) {
        throw new OfflinePhotoSaveError('photo_incomplete');
      }
      await finalizeV2Album(
        effectiveManifest,
        cover,
        task.bytesLoaded,
        task.epoch,
        () => task.cancelledByUser || task.pausedByUser || task.suspendedBySystem || controller.signal.aborted,
        {
          skippedCount,
          sourceTotalCount: sourceTotal,
          savedSourceIndices,
          skippedSourceIndices,
        },
      );
    } else {
      const completeImages: PhotoBytes[] = effectiveManifest.photos.map((p) => {
        const entry = task.memoryImages?.get(p.id);
        if (!entry) throw new OfflinePhotoSaveError('photo_incomplete');
        return entry;
      });
      const totalBytes = completeImages.reduce((sum, img) => sum + (img?.bytes?.byteLength || 0), 0);
      if (typeof indexedDB !== 'undefined') {
        await write((albums, originals, tx) => {
          if (task.cancelledByUser || task.pausedByUser || controller.signal.aborted) {
            tx.abort();
            return;
          }
          albums.put({
            ...effectiveManifest,
            isNsfw: Boolean(effectiveManifest.isNsfw),
            cover: completeImages[effectiveManifest.coverIndex],
            totalBytes,
            storageFormat: 'v1_array',
            skippedCount,
            sourceTotalCount: sourceTotal,
            savedSourceIndices,
            skippedSourceIndices,
          });
          originals.put(completeImages, task.id);
        });
      }
    }

    setCompletedAlbumIndexCache(task.id, savedSourceIndices, skippedSourceIndices);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
    }

    task.status = 'completed';
    task.saved = finalTotal;
    task.skipped = skippedCount;
    task.savedIndices = new Set<number>(savedSourceIndices);
    task.skippedIndices = new Set<number>(skippedSourceIndices);
    task.percent = 100;
    task.savedPhotoIds.clear();
    task.skippedPhotoIds.clear();
    task.memoryImages = undefined;
    task.manifest = undefined;
    publishPhotoTask(task);

    const c = getPhotoCopy();
    emitBackgroundNotification({
      type: 'success',
      title: c.savedTitle,
      message:
        skippedCount > 0
          ? c.savedPartialMsg(finalTotal, sourceTotal, formatSimpleBytes(task.bytesLoaded), task.title, skippedCount)
          : `${c.saved} ${c.savedMsg(finalTotal, formatSimpleBytes(task.bytesLoaded), task.title)}`,
      linkViewId: 'album-detail',
      linkAlbumId: task.id,
      isNsfw: task.isNsfw,
      category: 'local',
    });
  } catch (err) {
    if (task.suspendedBySystem && !task.cancelledByUser && !task.pausedByUser) {
      task.status = 'paused';
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
      }
      publishPhotoTask(task);
      return;
    }
    if (task.pausedByUser) {
      task.status = 'paused';
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
      }
      publishPhotoTask(task);
      return;
    }
    if (task.cancelledByUser || getSaveEpoch(task.id) !== task.epoch) {
      task.status = 'cancelled';
      task.savedPhotoIds.clear();
      task.skippedPhotoIds.clear();
      task.memoryImages = undefined;
      task.manifest = undefined;
      await deleteAlbumTempData(task.id);
      publishPhotoTask(task);
      const c = getPhotoCopy();
      emitBackgroundNotification({
        type: 'info',
        title: c.canceledTitle,
        message: c.canceledMsg(task.title),
        isNsfw: task.isNsfw,
        category: 'local',
        silent: true,
      });
      return;
    }
    // Preserve the originating worker error if a sibling worker rejected with AbortError
    // because the first worker aborted the shared controller.
    const effectiveErr =
      firstError !== null && (err as { name?: string })?.name === 'AbortError'
        ? firstError
        : err;
    if ((effectiveErr as { name?: string })?.name === 'AbortError') {
      if (!task.cancelledByUser && getSaveEpoch(task.id) === task.epoch && task.savedPhotoIds.size > 0 && task.manifest) {
        // Unexpected AbortError after partial progress: pause non-destructively instead of wiping.
        task.status = 'paused';
        if (useIdbV2) {
          await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch((persistErr) => {
            console.warn('[photoOfflineDb] failed to persist paused task on abort', task.id, persistErr);
          });
        }
        publishPhotoTask(task);
        return;
      }
      task.status = 'cancelled';
      task.savedPhotoIds.clear();
      task.skippedPhotoIds.clear();
      task.memoryImages = undefined;
      task.manifest = undefined;
      await deleteAlbumTempData(task.id);
      publishPhotoTask(task);
      const c = getPhotoCopy();
      emitBackgroundNotification({
        type: 'info',
        title: c.canceledTitle,
        message: c.canceledMsg(task.title),
        isNsfw: task.isNsfw,
        category: 'local',
        silent: true,
      });
      return;
    }
    const info = describePhotoError(effectiveErr, { saved: task.saved, total: task.total });
    const isQuotaPause = info.code === 'quota' || info.code === 'quota_exceeded';
    const isSafeModePause = info.code === 'safe_mode_blocked';
    const isPermanentFailure =
      !isQuotaPause &&
      !isSafeModePause &&
      (info.status === 401 ||
        info.status === 403 ||
        info.status === 404 ||
        info.status === 410 ||
        info.code === 'manifest_changed');
    task.errorCode = info.code;
    task.errorStatus = info.status;
    task.errorMessage = info.message;
    // Keep manifest even when transient failure hits photo 0 so Try again resumes seamlessly.
    // QuotaExceededError and Safe Mode lock pause non-destructively so already-saved photos remain intact.
    if ((!isPermanentFailure && task.manifest) || (isSafeModePause && task.saved > 0)) {
      task.status = 'paused';
      if (isSafeModePause) {
        task.pausedByUser = true;
      }
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
      }
    } else if (task.savedPhotoIds.size > 0 && task.manifest) {
      // Zero data loss: NEVER delete already-downloaded photos or GIFs when a later item fails.
      task.status = 'failed';
      if (useIdbV2) {
        await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch((persistErr) => {
          console.warn('[photoOfflineDb] failed to persist partial failed task', task.id, persistErr);
        });
      }
    } else {
      task.status = 'failed';
      task.savedPhotoIds.clear();
      task.skippedPhotoIds.clear();
      task.memoryImages = undefined;
      task.manifest = undefined;
      await deleteAlbumTempData(task.id);
    }
    publishPhotoTask(task);

    const c = getPhotoCopy();
    emitBackgroundNotification({
      type: 'error',
      title: c.saveErrorTitle,
      message: info.message,
      linkViewId: 'album-detail',
      linkAlbumId: task.id,
      isNsfw: task.isNsfw,
      category: 'local',
    });
  } finally {
    releaseScreenWakeLock(wakeToken);
    if (task.controller === controller) task.controller = null;
    task.loopPromise = null;
    task.running = false;
    if (activePhotoTask === task) activePhotoTask = null;
    if (
      task.pendingResume &&
      !task.cancelledByUser &&
      !task.pausedByUser &&
      !task.suspendedBySystem &&
      task.status === 'paused' &&
      photoTasks.get(task.id) === task
    ) {
      task.pendingResume = false;
      task.loopPromise = runPhotoTaskLoop(task);
    } else {
      drainPhotoSaveQueue();
    }
  }
}

export function startOfflinePhotoSave(
  id: string,
  meta?: { title?: string; photoCount?: number; isNsfw?: boolean },
): void {
  if (!id) return;
  const existing = photoTasks.get(id);
  if (existing?.running) return;
  if (
    existing &&
    (existing.status === 'paused' || existing.status === 'queued' || (existing.status === 'failed' && existing.savedPhotoIds.size > 0)) &&
    existing.manifest
  ) {
    if (existing.status === 'failed') {
      existing.status = 'paused';
    }
    void resumeOfflinePhotoSave(id);
    return;
  }
  const task: InternalPhotoTask = {
    id,
    title: meta?.title || existing?.title || id,
    isNsfw: Boolean(meta?.isNsfw ?? existing?.isNsfw),
    status: 'queued',
    phase: 'manifest',
    saved: 0,
    skipped: 0,
    total: meta?.photoCount || existing?.total || 0,
    bytesLoaded: 0,
    percent: 0,
    savedIndices: EMPTY_INDEX_SET,
    skippedIndices: EMPTY_INDEX_SET,
    savedPhotoIds: new Set<string>(),
    skippedPhotoIds: new Set<string>(),
    controller: null,
    loopPromise: null,
    pausedByUser: false,
    cancelledByUser: false,
    interruptedBySystem: false,
    suspendedBySystem: false,
    running: false,
    epoch: getSaveEpoch(id),
    updatedAt: Date.now(),
    hostCooldownUntil: 0,
    effectiveConcurrency: getEffectiveDownloadConcurrency(),
    consecutiveHealthyCount: 0,
  };
  photoTasks.set(id, task);
  publishPhotoTask(task);
  if (activePhotoTask !== null && activePhotoTask !== task) {
    enqueuePhotoTask(id);
    void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    return;
  }
  task.loopPromise = runPhotoTaskLoop(task);
}

export function pauseOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (!task) return;
  removeFromQueue(id);
  task.pausedByUser = true;
  task.suspendedBySystem = false;
  task.interruptedBySystem = false;
  task.pendingResume = false;
  task.status = 'paused';
  if (task.running) {
    task.controller?.abort();
  }
  void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
  publishPhotoTask(task);
}

export function resumeOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (!task) return;
  if (task.running) {
    if ((task.pausedByUser || task.suspendedBySystem) && !task.cancelledByUser) {
      task.pausedByUser = false;
      task.suspendedBySystem = false;
      task.pendingResume = true;
    }
    return;
  }
  if (
    task.status !== 'paused' &&
    task.status !== 'queued' &&
    !(task.status === 'failed' && task.savedPhotoIds.size > 0 && task.manifest)
  ) {
    return;
  }
  task.pendingResume = false;
  task.pausedByUser = false;
  task.suspendedBySystem = false;
  task.interruptedBySystem = false;
  task.errorCode = undefined;
  task.errorStatus = undefined;
  task.errorMessage = undefined;
  if (activePhotoTask !== null && activePhotoTask !== task) {
    task.status = 'queued';
    enqueuePhotoTask(id);
    publishPhotoTask(task);
    void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    return;
  }
  task.loopPromise = runPhotoTaskLoop(task);
}

export function cancelOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  bumpSaveEpoch(id);
  removeFromQueue(id);
  void deleteAlbumTempData(id);
  if (!task) {
    return;
  }
  task.cancelledByUser = true;
  task.pausedByUser = false;
  task.suspendedBySystem = false;
  task.pendingResume = false;
  if (task.running) {
    task.controller?.abort();
  } else {
    task.status = 'cancelled';
    task.savedPhotoIds.clear();
    task.skippedPhotoIds.clear();
    task.memoryImages = undefined;
    task.manifest = undefined;
    publishPhotoTask(task);
    const c = getPhotoCopy();
    emitBackgroundNotification({
      type: 'info',
      title: c.canceledTitle,
      message: c.canceledMsg(task.title),
      isNsfw: task.isNsfw,
      category: 'local',
      silent: true,
    });
    drainPhotoSaveQueue();
  }
}

export async function restartOfflinePhotoSaveFromScratch(id: string): Promise<void> {
  if (!id) return;
  const existing = photoTasks.get(id);
  const meta = {
    title: existing?.title || id,
    photoCount: existing?.total || 0,
    isNsfw: Boolean(existing?.isNsfw),
  };
  bumpSaveEpoch(id);
  removeFromQueue(id);
  if (existing) {
    existing.cancelledByUser = true;
    existing.pausedByUser = false;
    existing.suspendedBySystem = false;
    existing.pendingResume = false;
    if (existing.running) {
      existing.controller?.abort();
    }
    const unwind = existing.loopPromise;
    if (unwind) {
      await Promise.race([
        unwind.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    existing.savedPhotoIds.clear();
    existing.skippedPhotoIds.clear();
    existing.memoryImages = undefined;
    existing.manifest = undefined;
    if (activePhotoTask === existing) {
      activePhotoTask = null;
    }
    existing.running = false;
  }
  await deleteAlbumTempData(id);
  if (photoTasks.get(id) === existing || !photoTasks.has(id)) {
    photoTasks.delete(id);
  }
  startOfflinePhotoSave(id, meta);
}

export function suspendNsfwOfflinePhotoSaves(): void {
  let pausedAny = false;
  for (const task of photoTasks.values()) {
    if (!task.isNsfw) continue;
    if (task.status !== 'running' && task.status !== 'queued' && !task.running) continue;
    removeFromQueue(task.id);
    task.pausedByUser = true;
    task.suspendedBySystem = false;
    task.pendingResume = false;
    task.status = 'paused';
    task.errorCode = 'safe_mode_blocked';
    task.errorMessage = getPhotoCopy().safeModeBlocked;
    if (task.running) {
      task.controller?.abort();
    }
    void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    publishPhotoTask(task);
    pausedAny = true;
  }
  if (pausedAny && activePhotoTask === null) {
    drainPhotoSaveQueue();
  }
}

export function dismissOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (task?.running) return;
  removeFromQueue(id);
  photoTasks.delete(id);
  photoTaskSnapshots.delete(id);
  removeBackgroundActivity(photoActivityId(id));
  for (const listener of photoTaskListeners) listener();
}

// ---------------------------------------------------------------------------
// Boot hydration (reload -> strict paused) & background lifecycle auto-resume
// ---------------------------------------------------------------------------

function scheduleIdleOrphanSweep(): void {
  if (orphanSweepScheduled || typeof window === 'undefined') return;
  orphanSweepScheduled = true;
  const run = () => {
    orphanSweepScheduled = false;
    void sweepOrphanPhotoItems();
  };
  const win = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof win.requestIdleCallback === 'function') {
    win.requestIdleCallback(run, { timeout: 2500 });
  } else {
    window.setTimeout(run, 1500);
  }
}

export async function hydratePendingOfflinePhotoSaves(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return 0;
  }
  if (!hasV2Stores(db)) return 0;

  let pendingRows: PersistedPhotoTask[] = [];
  let completedIds = new Set<string>();
  try {
    const [pending, albumKeys] = await new Promise<[PersistedPhotoTask[], IDBValidKey[]]>(
      (resolve, reject) => {
        const tx = db.transaction([STORE_PENDING_TASKS, STORE_ALBUMS]);
        const pendingReq = tx.objectStore(STORE_PENDING_TASKS).getAll();
        const keysPromise = getAllKeysCompat(tx.objectStore(STORE_ALBUMS));
        let rows: PersistedPhotoTask[] = [];
        pendingReq.onsuccess = () => {
          rows = Array.isArray(pendingReq.result) ? pendingReq.result : [];
          keysPromise.then((keys) => resolve([rows, keys]), reject);
        };
        pendingReq.onerror = () => reject(pendingReq.error);
      },
    );
    pendingRows = pending;
    completedIds = new Set(albumKeys.filter((k): k is string => typeof k === 'string'));
  } catch (err) {
    handleDbErrorMaybeReset(err);
    return 0;
  }

  let hydratedCount = 0;
  const c = getPhotoCopy();

  for (const row of pendingRows) {
    if (!row?.id) continue;
    if (completedIds.has(row.id)) {
      await deleteAlbumTempData(row.id);
      continue;
    }
    const existing = photoTasks.get(row.id);
    if (existing?.running) continue;

    // Reconcile savedPhotoIds strictly against keys actually stored in photo_items (zero phantom count).
    const actualSavedIds = await readSavedPhotoIdsForAlbum(row.id);
    const validManifestIds = row.manifest?.photos
      ? new Set(row.manifest.photos.map((p) => p.id))
      : null;
    const reconciledIds = new Set<string>();
    for (const pid of actualSavedIds) {
      if (!validManifestIds || validManifestIds.has(pid)) {
        reconciledIds.add(pid);
      }
    }
    const reconciledSkippedIds = new Set<string>();
    if (Array.isArray(row.skippedPhotoIds)) {
      for (const pid of row.skippedPhotoIds) {
        if (typeof pid !== 'string' || reconciledIds.has(pid)) continue;
        if (!validManifestIds || validManifestIds.has(pid)) {
          reconciledSkippedIds.add(pid);
        }
      }
    }
    const total = row.manifest?.photos?.length || row.total || 0;
    const saved = reconciledIds.size;
    const skipped = reconciledSkippedIds.size;
    const bytesLoaded =
      saved > 0 ? await computeBytesLoadedForPhotoIds(row.id, reconciledIds) : 0;

    // Never auto-resume after a full reload/crash — always restore strictly as paused
    // to prevent iOS OOM reload loops, while preserving explicit user / Safe Mode pauses.
    const isQuota = row.errorCode === 'quota';
    const wasPausedByUser = Boolean(row.pausedByUser);
    const message = isQuota
      ? c.quotaPaused(saved, total)
      : wasPausedByUser && row.errorMessage
      ? row.errorMessage
      : c.pausedAfterRestart(saved, total);

    const task: InternalPhotoTask = {
      id: row.id,
      title: row.title || row.manifest?.title || row.id,
      isNsfw: Boolean(row.isNsfw || row.manifest?.isNsfw),
      status: 'paused',
      phase: 'downloading',
      saved,
      skipped,
      total,
      bytesLoaded,
      percent: total > 0 ? Math.min(96, Math.round(((saved + skipped) / total) * 96)) : 0,
      savedIndices: EMPTY_INDEX_SET,
      skippedIndices: EMPTY_INDEX_SET,
      errorCode: isQuota ? 'quota' : row.errorCode,
      errorStatus: row.errorStatus,
      errorMessage: message,
      manifest: row.manifest,
      savedPhotoIds: reconciledIds,
      skippedPhotoIds: reconciledSkippedIds,
      controller: null,
      loopPromise: null,
      pausedByUser: wasPausedByUser,
      cancelledByUser: false,
      interruptedBySystem: !wasPausedByUser,
      suspendedBySystem: false,
      running: false,
      epoch: getSaveEpoch(row.id),
      updatedAt: row.updatedAt || Date.now(),
      hostCooldownUntil: 0,
      effectiveConcurrency: getEffectiveDownloadConcurrency(),
      consecutiveHealthyCount: 0,
    };
    photoTasks.set(task.id, task);
    await persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    publishPhotoTask(task);
    hydratedCount += 1;
  }

  scheduleIdleOrphanSweep();
  return hydratedCount;
}

function suspendActivePhotoTasksForBackground(): void {
  for (const task of photoTasks.values()) {
    if (!task.running || task.pausedByUser || task.cancelledByUser) continue;
    task.suspendedBySystem = true;
    task.pendingResume = false;
    task.status = 'paused';
    task.controller?.abort();
    void persistPendingTaskRecord(toPersistedTask(task), task.epoch).catch(() => {});
    publishPhotoTask(task);
  }
}

function scheduleCoalescedPhotoResume(): void {
  if (photoResumeCoalesceTimer !== null) {
    clearTimeout(photoResumeCoalesceTimer);
  }
  photoResumeCoalesceTimer = setTimeout(() => {
    photoResumeCoalesceTimer = null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    for (const task of photoTasks.values()) {
      if (
        task.suspendedBySystem &&
        !task.pausedByUser &&
        !task.interruptedBySystem &&
        !task.cancelledByUser &&
        task.status === 'paused' &&
        (!task.isNsfw || !isSafeModeLocked())
      ) {
        resumeOfflinePhotoSave(task.id);
      }
    }
  }, 250);
}

export function initOfflinePhotoAutoResume(): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  if (photoAutoResumeCleanup) {
    return photoAutoResumeCleanup;
  }

  const onVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      suspendActivePhotoTasksForBackground();
    } else if (document.visibilityState === 'visible') {
      void reacquireScreenWakeLock();
      scheduleCoalescedPhotoResume();
    }
  };
  const onPageHide = () => {
    suspendActivePhotoTasksForBackground();
  };
  const onResumeTrigger = () => {
    void reacquireScreenWakeLock();
    scheduleCoalescedPhotoResume();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onResumeTrigger);
  window.addEventListener('online', onResumeTrigger);

  const cleanup = () => {
    if (photoResumeCoalesceTimer !== null) {
      clearTimeout(photoResumeCoalesceTimer);
      photoResumeCoalesceTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onResumeTrigger);
    window.removeEventListener('online', onResumeTrigger);
    if (photoAutoResumeCleanup === cleanup) {
      photoAutoResumeCleanup = null;
    }
  };
  photoAutoResumeCleanup = cleanup;

  void hydratePendingOfflinePhotoSaves();
  return cleanup;
}
