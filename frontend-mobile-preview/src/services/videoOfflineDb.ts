import type { OfflineVideoQuality, VideoItem } from '../types';
import { isAndroidEmbeddedApp, resolveApiUrl } from './apiBase';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
} from './backgroundActivityStore';
import {
  hold as holdWakeLock,
  reacquireIfHeld as reacquireWakeLockIfHeld,
  release as releaseWakeLock,
} from './screenWakeLock';

export type OfflineVideoErrorCode =
  | 'NO_PROGRESS_EXHAUSTED'
  | 'OPFS_LOCKED'
  | 'OPFS_CAPABILITY'
  | 'CACHE_VERSION_MISMATCH'
  | 'URL_EXPIRED'
  | 'NETWORK_TRANSIENT';

export class OfflineVideoPausedError extends Error {
  constructor(message = 'offline_video_paused') {
    super(message);
    this.name = 'OfflineVideoPausedError';
  }
}

export class OfflineVideoTypedError extends Error {
  readonly errorCode: OfflineVideoErrorCode;
  readonly causeError?: unknown;

  constructor(errorCode: OfflineVideoErrorCode, message?: string, causeError?: unknown) {
    super(message || errorCode);
    this.name = 'OfflineVideoTypedError';
    this.errorCode = errorCode;
    this.causeError = causeError;
  }
}

export function getOfflineVideoErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { errorCode?: unknown }).errorCode;
  return typeof code === 'string' && code ? code : undefined;
}

export function isOpfsLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name || '';
  const code = getOfflineVideoErrorCode(err);
  return name === 'InvalidStateError' || name === 'NoModificationAllowedError' || code === 'OPFS_LOCKED';
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'QuotaExceededError';
}

export function isCacheVersionMismatchError(err: unknown): boolean {
  return getOfflineVideoErrorCode(err) === 'CACHE_VERSION_MISMATCH';
}

/**
 * Formats an `If-Range` header using a strong ETag VERBATIM (never double-quoted
 * and never weak `W/`). Falls back to `Last-Modified` if no strong ETag exists.
 */
export function buildIfRangeHeader(
  etag?: string | null,
  lastModified?: string | null,
): string | undefined {
  const cleanEtag = typeof etag === 'string' ? etag.trim() : '';
  if (cleanEtag && !/^W\//i.test(cleanEtag)) {
    return cleanEtag;
  }
  const cleanLastMod = typeof lastModified === 'string' ? lastModified.trim() : '';
  return cleanLastMod || undefined;
}

export const MAX_NO_PROGRESS_RETRIES = 3;
export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const FALLBACK_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_CHUNK_TIMEOUT_MS = 15_000;
export const FALLBACK_CHUNK_TIMEOUT_MS = 20_000;
export const TIMEOUTS_BEFORE_CHUNK_DOWNGRADE = 2;
export const RESUME_COALESCE_MS = 220;
const OFFLINE_PREPARE_GLOBAL_TIMEOUT_MS = 10 * 60 * 1000; // 10 min global cap on /prepare polling
const MAX_CHUNKS_PER_RUN_SAFETY = 500_000;

export const VIDEO_OFFLINE_DB_NAME = 'imagex-offline-videos';
export const VIDEO_OFFLINE_CHANGED_EVENT = 'imagex:video-offline-changed';
const OPFS_VIDEOS_DIR = 'imagex-offline-videos';

export interface OfflineVideoRecord {
  id: string;
  title: string;
  filename: string;
  folder: string;
  fileSizeBytes: number;
  format: string;
  isFavorite: boolean;
  createdAt: string;
  updatedAt?: string;
  width?: number;
  height?: number;
  fps?: number;
  durationSeconds?: number;
  savedAt: string;
  totalBytes: number;
  mimeType: string;
  hasThumbnail: boolean;
  /** 'opfs' streams directly to Origin Private File System (zero full-video RAM buffer); 'idb' stores Blob in IndexedDB. */
  storageBackend?: 'opfs' | 'idb';
  opfsFileName?: string;
  isNsfw?: boolean;
}

interface StoredMediaBytes {
  buffer: ArrayBuffer;
  mimeType: string;
}

interface StoredOfflineVideoBlobs {
  video?: Blob | StoredMediaBytes;
  thumbnail?: Blob | StoredMediaBytes;
}

interface OfflineVideoBlobs {
  video?: Blob;
  thumbnail?: Blob;
}

function isArrayBufferLike(val: unknown): val is ArrayBuffer {
  if (!val || typeof val !== 'object') return false;
  if (val instanceof ArrayBuffer) return true;
  return Object.prototype.toString.call(val) === '[object ArrayBuffer]';
}

function isStoredMediaBytes(val: unknown): val is StoredMediaBytes {
  return Boolean(
    val &&
    typeof val === 'object' &&
    'buffer' in val &&
    isArrayBufferLike((val as StoredMediaBytes).buffer),
  );
}

function blobFromStoredEntry(raw: Blob | StoredMediaBytes | undefined, fallbackMime: string): Blob | undefined {
  if (!raw) return undefined;
  if (isStoredMediaBytes(raw)) {
    const mime = raw.mimeType || fallbackMime;
    const blob = new Blob([raw.buffer], { type: mime });
    return blob.size > 0 ? blob : undefined;
  }
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    return raw.size > 0 ? raw : undefined;
  }
  return undefined;
}

function isTransientIdbTransactionError(err: unknown): boolean {
  const name = (err as { name?: string })?.name || '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return /AbortError|InvalidStateError|UnknownError|TransactionInactiveError|video_transaction_aborted|video_database_open_failed/i.test(
    `${name} ${msg}`,
  );
}

function emitChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(VIDEO_OFFLINE_CHANGED_EVENT));
  }
}

function safeOpfsFileName(videoId: string): string {
  // Unique, hex-escaped name per write so re-saving never clobbers an existing offline copy on failure.
  const encoded = Array.from(videoId)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        ch === '-' ||
        ch === '_'
      ) {
        return ch;
      }
      return `_${code.toString(16)}_`;
    })
    .join('')
    .slice(0, 96);
  const unique =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  return `vid_${encoded || 'item'}_${unique}.bin`;
}

async function getOpfsVideosDirHandle(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined') return null;
  const storage = navigator.storage as (StorageManager & {
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  }) | undefined;
  if (!storage || typeof storage.getDirectory !== 'function') {
    return null;
  }
  try {
    const root = await storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_VIDEOS_DIR, { create: true });
  } catch {
    return null;
  }
}

function supportsMainThreadOpfsWrite(): boolean {
  return (
    typeof FileSystemFileHandle !== 'undefined' &&
    typeof FileSystemFileHandle.prototype.createWritable === 'function'
  );
}

async function deleteOpfsFileQuietly(fileName?: string): Promise<void> {
  if (!fileName) return;
  try {
    const dir = await getOpfsVideosDirHandle();
    if (!dir) return;
    await dir.removeEntry(fileName);
  } catch {
    // File may not exist or OPFS may be unavailable.
  }
}

const activeOpfsWriters = new Set<string>();
const activeOpfsWriterClosePromises = new Map<string, Promise<void>>();

async function getOpfsFileSize(fileName: string): Promise<number | null> {
  if (!fileName) return null;
  try {
    const dir = await getOpfsVideosDirHandle();
    if (!dir) return null;
    const handle = await dir.getFileHandle(fileName, { create: false });
    const file = await handle.getFile();
    return typeof file?.size === 'number' && Number.isFinite(file.size) ? file.size : null;
  } catch {
    return null;
  }
}

const VALID_MP4_MAJOR_BRANDS = new Set([
  'isom', 'iso2', 'mp41', 'mp42', 'avc1', 'hvc1', 'hev1', 'M4V ', 'dash', 'msnv', 'mp4v',
]);

async function sniffVideoMimeFromHeader(file: Blob, fallbackMimeType: string): Promise<string> {
  const fallback = (fallbackMimeType || file.type || 'video/mp4').trim() || 'video/mp4';
  try {
    // Inspect ONLY the first 16 bytes so 4K offline files are never read whole into RAM.
    const headLen = Math.min(16, file.size);
    if (headLen < 12) return fallback;
    const headerBuf = await file.slice(0, headLen).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    // EBML header => WebM / Matroska
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    ) {
      return 'video/webm';
    }
    // ISO BMFF 'ftyp' box
    if (
      bytes.length >= 12 &&
      bytes[4] === 0x66 && // f
      bytes[5] === 0x74 && // t
      bytes[6] === 0x79 && // y
      bytes[7] === 0x70 // p
    ) {
      const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (majorBrand === 'qt  ') return 'video/quicktime';
      if (VALID_MP4_MAJOR_BRANDS.has(majorBrand)) return 'video/mp4';
    }
  } catch {
    // Keep fallback MIME if WebKit rejects tiny header slice.
  }
  return fallback;
}

async function readOpfsVideoFile(fileName: string, mimeType: string): Promise<Blob | undefined> {
  const pendingClose = activeOpfsWriterClosePromises.get(fileName);
  if (pendingClose) {
    await pendingClose.catch(() => undefined);
  }
  try {
    const dir = await getOpfsVideosDirHandle();
    if (!dir) return undefined;
    const handle = await dir.getFileHandle(fileName, { create: false });
    const file = await handle.getFile();
    if (!file || file.size === 0) return undefined;
    const normalizedMime = await sniffVideoMimeFromHeader(file, mimeType);
    // Preserve MIME type on the disk-backed File slice without copying bytes into RAM.
    if (file.type === normalizedMime) return file;
    try {
      return file.slice(0, file.size, normalizedMime);
    } catch {
      return file;
    }
  } catch {
    return undefined;
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(VIDEO_OFFLINE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('videos')) {
        db.createObjectStore('videos', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs');
      }
    };
    request.onerror = () => reject(request.error ?? new Error('video_database_open_failed'));
    request.onblocked = () => reject(new Error('video_database_blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore close errors during version upgrade.
        }
      };
      db.onclose = () => {
        // Handle closed unexpectedly by iOS WebKit; next openDb() creates a fresh connection.
      };
      resolve(db);
    };
  });
}

async function readStore<T>(
  storeName: 'videos' | 'blobs',
  query: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const request = query(tx.objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('video_read_failed'));
    });
  } finally {
    db.close();
  }
}

async function writeAtomicOnce(
  update: (videos: IDBObjectStore, blobs: IDBObjectStore, tx: IDBTransaction) => void,
): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['videos', 'blobs'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('video_transaction_aborted'));
      tx.onerror = () => reject(tx.error ?? new Error('video_transaction_error'));
      try {
        update(tx.objectStore('videos'), tx.objectStore('blobs'), tx);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}

async function writeAtomic(
  update: (videos: IDBObjectStore, blobs: IDBObjectStore, tx: IDBTransaction) => void,
): Promise<void> {
  try {
    await writeAtomicOnce(update);
  } catch (err) {
    if (!isTransientIdbTransactionError(err)) {
      throw err;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    await writeAtomicOnce(update);
  }
}

const PAUSED_OPFS_TASKS_KEY = 'imagex_paused_opfs_video_tasks_v1';

export interface PersistedPausedOpfsTask {
  id: string;
  video: VideoItem;
  opfsFileName: string;
  receivedBytes: number;
  committedBytes: number;
  expectedTotalBytes: number;
  mimeType: string;
  etag: string | null;
  lastModified: string | null;
  effectiveStreamUrl?: string;
  quality?: OfflineVideoQuality;
  noProgressRetries?: number;
  savedAt: number;
  pausedByUser: boolean;
}

function readPersistedPausedOpfsTasks(): Record<string, PersistedPausedOpfsTask> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PAUSED_OPFS_TASKS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PersistedPausedOpfsTask> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<PersistedPausedOpfsTask>;
      if (!entry.id || !entry.video || !entry.opfsFileName) continue;
      const hasCommittedField =
        typeof entry.committedBytes === 'number' && Number.isFinite(entry.committedBytes);
      const legacyReceived =
        typeof entry.receivedBytes === 'number' && Number.isFinite(entry.receivedBytes)
          ? Math.max(0, Math.floor(entry.receivedBytes))
          : 0;
      const committed = hasCommittedField
        ? Math.max(0, Math.floor(entry.committedBytes!))
        : legacyReceived;
      out[key] = {
        ...(entry as PersistedPausedOpfsTask),
        receivedBytes: committed,
        committedBytes: committed,
        noProgressRetries:
          typeof entry.noProgressRetries === 'number' && Number.isFinite(entry.noProgressRetries)
            ? Math.max(0, Math.floor(entry.noProgressRetries))
            : 0,
        // Legacy entries without pausedByUser default to false so interrupted downloads can auto-resume.
        pausedByUser: entry.pausedByUser === true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function hasLegacyMissingCommittedBytes(videoId: string): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    const raw = localStorage.getItem(PAUSED_OPFS_TASKS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    const entry = parsed?.[videoId];
    return Boolean(entry && typeof entry === 'object' && typeof entry.committedBytes !== 'number');
  } catch {
    return false;
  }
}

async function reconcileLegacyPersistedTask(
  entry: PersistedPausedOpfsTask,
): Promise<PersistedPausedOpfsTask | null> {
  if (!hasLegacyMissingCommittedBytes(entry.id)) {
    return entry;
  }
  const actualSize = await getOpfsFileSize(entry.opfsFileName);
  if (actualSize === null || actualSize <= 0) {
    clearPersistedPausedOpfsTask(entry.id);
    return null;
  }
  const reconciledBytes = entry.receivedBytes > 0 ? Math.min(entry.receivedBytes, actualSize) : actualSize;
  const updated: PersistedPausedOpfsTask = {
    ...entry,
    receivedBytes: reconciledBytes,
    committedBytes: reconciledBytes,
  };
  if (typeof localStorage !== 'undefined') {
    try {
      const all = readPersistedPausedOpfsTasks();
      all[entry.id] = updated;
      localStorage.setItem(PAUSED_OPFS_TASKS_KEY, JSON.stringify(all));
    } catch {
      // Ignore quota errors while migrating legacy metadata.
    }
  }
  return updated;
}

function persistPausedOpfsTask(task: VideoSaveTask, pausedByUserOverride?: boolean): void {
  if (typeof localStorage === 'undefined') return;
  const committed = Math.max(0, Math.floor(task.committedBytes || 0));
  if (task.storageBackend !== 'opfs' || !task.opfsFileName || committed <= 0) return;
  try {
    const all = readPersistedPausedOpfsTasks();
    all[task.video.id] = {
      id: task.video.id,
      video: task.video,
      opfsFileName: task.opfsFileName,
      receivedBytes: committed,
      committedBytes: committed,
      expectedTotalBytes: task.expectedTotalBytes,
      mimeType: task.mimeType,
      etag: task.etag ?? null,
      lastModified: task.lastModified ?? null,
      effectiveStreamUrl: task.effectiveStreamUrl,
      quality: task.quality,
      noProgressRetries: task.noProgressRetries,
      savedAt: Date.now(),
      pausedByUser: pausedByUserOverride ?? task.pausedByUser,
    };
    localStorage.setItem(PAUSED_OPFS_TASKS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors for optional resume metadata.
  }
}

let suspendInFlight: Promise<void> | null = null;

function suspendActiveOpfsTasks(): Promise<void> {
  if (suspendInFlight) return suspendInFlight;
  const tasksToSuspend = Array.from(videoTasks.values()).filter(
    (task) => task.running && !task.cancelledByUser && !task.pausedByUser,
  );
  if (tasksToSuspend.length === 0) return Promise.resolve();

  const work = Promise.all(
    tasksToSuspend.map(async (task) => {
      task.suspendedBySystem = true;
      task.controller?.abort();
      if (task.suspendPromise) {
        await task.suspendPromise.catch(() => undefined);
      }
      if (task.storageBackend === 'opfs' && task.opfsFileName && task.committedBytes > 0) {
        persistPausedOpfsTask(task, false);
      }
    }),
  ).then(() => undefined);

  suspendInFlight = work;
  void work.finally(() => {
    if (suspendInFlight === work) {
      suspendInFlight = null;
    }
  });
  return work;
}

function clearPersistedPausedOpfsTask(videoId: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const all = readPersistedPausedOpfsTasks();
    if (!(videoId in all)) return;
    delete all[videoId];
    localStorage.setItem(PAUSED_OPFS_TASKS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage errors.
  }
}

export async function sweepOrphanOpfsVideoFiles(): Promise<number> {
  try {
    // Snapshot live writers, tasks, and persisted metadata BEFORE awaiting any IDB read (prevents TOCTOU).
    const snapshotKeep = new Set<string>();
    const collectLiveKeep = (target: Set<string>) => {
      for (const name of activeOpfsWriters) {
        if (name) target.add(name);
      }
      for (const t of videoTasks.values()) {
        if (t.opfsFileName && (t.running || t.status === 'paused' || t.status === 'running')) {
          target.add(t.opfsFileName);
        }
      }
      const persisted = readPersistedPausedOpfsTasks();
      for (const p of Object.values(persisted)) {
        if (p?.opfsFileName) target.add(p.opfsFileName);
      }
    };
    collectLiveKeep(snapshotKeep);

    const dir = (await getOpfsVideosDirHandle()) as (FileSystemDirectoryHandle & {
      keys?: () => AsyncIterableIterator<string>;
    }) | null;
    if (!dir || typeof dir.keys !== 'function') return 0;

    const records = await listOfflineVideos();
    for (const r of records) {
      if (r.opfsFileName) snapshotKeep.add(r.opfsFileName);
    }
    // Re-collect live references after await so newly spawned writers are also protected.
    collectLiveKeep(snapshotKeep);

    let removed = 0;
    for await (const name of dir.keys()) {
      if (snapshotKeep.has(name)) continue;
      if (!name.startsWith('vid_')) continue;
      if (activeOpfsWriters.has(name)) continue;
      try {
        await dir.removeEntry(name);
        removed += 1;
      } catch {
        // Ignore in-use handles in other tabs.
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export async function listOfflineVideos(): Promise<OfflineVideoRecord[]> {
  return readStore('videos', (store) => store.getAll());
}

export async function listOfflineVideoIds(): Promise<Set<string>> {
  const records = await listOfflineVideos();
  return new Set(records.map((item) => item.id));
}

export async function getOfflineVideoThumbnailBlob(id: string): Promise<Blob | undefined> {
  try {
    const rawBlobs = await readStore<StoredOfflineVideoBlobs | undefined>('blobs', (store) =>
      store.get(id),
    );
    return blobFromStoredEntry(rawBlobs?.thumbnail, 'image/jpeg');
  } catch {
    return undefined;
  }
}

export async function getOfflineVideoBlobs(id: string): Promise<OfflineVideoBlobs | undefined> {
  const [record, rawBlobs] = await Promise.all([
    readStore<OfflineVideoRecord | undefined>('videos', (store) => store.get(id)).catch(() => undefined),
    readStore<StoredOfflineVideoBlobs | undefined>('blobs', (store) => store.get(id)).catch(() => undefined),
  ]);
  let video = blobFromStoredEntry(rawBlobs?.video, record?.mimeType || 'video/mp4');
  if ((!video || video.size === 0) && record?.storageBackend === 'opfs' && record.opfsFileName) {
    video = await readOpfsVideoFile(record.opfsFileName, record.mimeType || 'video/mp4');
  }
  const thumbnail = blobFromStoredEntry(rawBlobs?.thumbnail, 'image/jpeg');
  if (!video && !thumbnail) return undefined;
  return {
    video,
    thumbnail,
  };
}

export async function removeOfflineVideo(id: string): Promise<void> {
  // Invalidate any in-flight or paused save for this video so it cannot resurrect the record after deletion.
  saveEpochs.set(id, (saveEpochs.get(id) ?? 0) + 1);
  clearPersistedPausedOpfsTask(id);
  const existingTask = videoTasks.get(id);
  if (existingTask) {
    existingTask.cancelledByUser = true;
    existingTask.pausedByUser = false;
    if (existingTask.running) {
      existingTask.controller?.abort();
    } else {
      await deleteOpfsFileQuietly(existingTask.opfsFileName);
      existingTask.chunks = [];
      videoTasks.delete(id);
      removeBackgroundActivity(videoActivityId(id));
    }
  }

  let opfsFileName: string | undefined;
  try {
    const existing = await readStore<OfflineVideoRecord | undefined>('videos', (store) => store.get(id));
    opfsFileName = existing?.opfsFileName;
  } catch {
    // Proceed with IndexedDB deletion even if pre-read fails.
  }

  await writeAtomic((videos, blobs) => {
    videos.delete(id);
    blobs.delete(id);
  });

  if (opfsFileName) {
    await deleteOpfsFileQuietly(opfsFileName);
  }
  emitChanged();
}

interface VideoSaveTask {
  video: VideoItem;
  epoch: number;
  running: boolean;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  pausedByUser: boolean;
  suspendedBySystem?: boolean;
  cancelledByUser: boolean;
  pendingResume?: boolean;
  controller: AbortController | null;
  suspendPromise?: Promise<void> | null;
  storageBackend: 'opfs' | 'idb' | null;
  opfsFileName?: string;
  chunks: BlobPart[];
  receivedBytes: number;
  committedBytes: number;
  expectedTotalBytes: number;
  mimeType: string;
  etag?: string | null;
  lastModified?: string | null;
  effectiveStreamUrl?: string;
  quality?: OfflineVideoQuality;
  noProgressRetries: number;
  versionMismatchRetried?: boolean;
  lastPercent: number;
  onProgress?: (percent: number) => void;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

const videoTasks = new Map<string, VideoSaveTask>();
const saveEpochs = new Map<string, number>();
const WORKER_ABORT_TIMEOUT_MS = 2500;
const WORKER_OPEN_TIMEOUT_MS = 10_000;
const WORKER_CHUNK_TIMEOUT_MS = 15_000;
const WORKER_CLOSE_TIMEOUT_MS = 10_000;

function parseContentRangeHeader(header: string | null): { start: number; end: number; total: number | null } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total: total !== null && Number.isFinite(total) ? total : null };
}

interface StreamResult {
  received: number;
  paused: boolean;
}

function videoRequestCredentials(): RequestCredentials {
  return isAndroidEmbeddedApp() ? 'include' : 'same-origin';
}

function normalizeVideoMimeType(rawHeader: string | null | undefined, video: VideoItem, fallback = 'video/mp4'): string {
  const cleaned = (rawHeader || '').split(';')[0].trim().toLowerCase();
  if (cleaned && cleaned !== 'application/octet-stream' && cleaned.startsWith('video/')) {
    return cleaned;
  }
  const fmt = `${video.format || ''} ${video.filename || ''}`.toLowerCase();
  if (fmt.includes('webm')) return 'video/webm';
  if (fmt.includes('mov')) return 'video/quicktime';
  if (fmt.includes('mkv')) return 'video/x-matroska';
  return fallback && fallback !== 'application/octet-stream' ? fallback : 'video/mp4';
}

function parseContentRangeTotalStar(header: string | null): number | null {
  if (!header) return null;
  const m = /^bytes\s+\*\/(\d+)$/i.exec(header.trim());
  return m ? Number(m[1]) : null;
}

const STREAM_CHUNK_TIMEOUT_MS = 45_000;

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = STREAM_CHUNK_TIMEOUT_MS,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
        timerId = setTimeout(() => reject(new Error('video_stream_timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

async function streamResponseToOpfs(
  response: Response,
  opfsDir: FileSystemDirectoryHandle,
  fileName: string,
  expectedTotal: number,
  options: {
    resumeAt: number;
    shouldPause: () => boolean;
    onBytes: (received: number) => void;
    onProgress?: (percent: number) => void;
    onBodyTouched?: () => void;
    signal?: AbortSignal;
  },
): Promise<StreamResult> {
  const { resumeAt, shouldPause, onBytes, onProgress, onBodyTouched, signal } = options;
  const fileHandle = await opfsDir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable({ keepExistingData: resumeAt > 0 });
  if (resumeAt > 0) {
    const existingFile = await fileHandle.getFile();
    if (existingFile.size < resumeAt) {
      await writable.close().catch(() => undefined);
      throw new Error('opfs_resume_size_mismatch');
    }
    if (existingFile.size > resumeAt) {
      if (typeof writable.truncate === 'function') {
        await writable.truncate(resumeAt);
      } else {
        await writable.close().catch(() => undefined);
        throw new Error('opfs_truncate_unavailable');
      }
    }
    if (typeof writable.seek === 'function') {
      await writable.seek(resumeAt);
    } else {
      await writable.close().catch(() => undefined);
      throw new Error('opfs_seek_unavailable');
    }
  }
  let received = resumeAt;
  let lastPct = expectedTotal > 0 ? Math.min(99, Math.round((received * 100) / expectedTotal)) : -1;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let paused = false;
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      onBodyTouched?.();
      reader = response.body.getReader();
      while (true) {
        if (shouldPause()) {
          paused = true;
          break;
        }
        if (signal?.aborted) throw new DOMException('Save cancelled', 'AbortError');
        let readRes: ReadableStreamReadResult<Uint8Array>;
        try {
          readRes = await readChunkWithTimeout(reader);
        } catch (readErr) {
          if (shouldPause()) {
            paused = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          throw readErr;
        }
        if (readRes.done) break;
        const value = readRes.value;
        if (value && value.byteLength > 0) {
          await writable.write(value as Uint8Array<ArrayBuffer>);
          received += value.byteLength;
          onBytes(received);
          if (expectedTotal > 0 && onProgress) {
            const pct = Math.min(99, Math.round((received * 100) / expectedTotal));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        }
      }
    } else {
      onBodyTouched?.();
      const blob = await response.blob();
      if (blob.size > 0) {
        await writable.write(blob);
        received += blob.size;
        onBytes(received);
      }
    }
    if (!paused && received === 0) {
      throw new Error('video_empty_response');
    }
    await writable.close();
    return { received, paused };
  } catch (error) {
    if (shouldPause()) {
      try {
        await writable.close();
      } catch {
        // Ignore close failure on pause.
      }
      return { received, paused: true };
    }
    const isQuota = error instanceof DOMException && error.name === 'QuotaExceededError';
    const isAborted = Boolean(signal?.aborted) || (error as { name?: string })?.name === 'AbortError';
    if (!isQuota && !isAborted && received > 0) {
      try {
        await writable.close();
      } catch {
        // Best-effort flush; outer catch decides whether to preserve or remove the partial file.
      }
      throw error;
    }
    try {
      await writable.abort();
    } catch {
      // Ignore abort failure.
    }
    await deleteOpfsFileQuietly(fileName);
    throw error;
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // Ignore already released lock.
    }
  }
}

interface OpfsWorkerResponse {
  type: string;
  id: number;
  downloadId?: string;
  generation?: number;
  committedBytes?: number;
  received?: number;
  message?: string;
  errorName?: string;
  errorCode?: string;
}

export interface OpfsWorkerLike {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<OpfsWorkerResponse>) => void) | null;
  onerror: ((event: { message?: string } | ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
}

type OpfsWorkerFactory = () => OpfsWorkerLike;

let customOpfsWorkerFactory: OpfsWorkerFactory | null = null;
let sharedOpfsWorker: OpfsWorkerLike | null = null;
let sharedOpfsWorkerBroken = false;
let sharedWorkerNextId = 1;
let sharedWorkerNextGen = 1;
const sharedWorkerPending = new Map<
  number,
  {
    resolve: (data: OpfsWorkerResponse) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  }
>();

export function setOpfsWorkerFactoryForTests(factory: OpfsWorkerFactory | null): void {
  resetSharedOpfsWorker();
  customOpfsWorkerFactory = factory;
}

function reconstructWorkerError(msg: OpfsWorkerResponse): Error {
  const errMessage = msg.message || 'opfs_worker_error';
  let err: Error & { errorCode?: string };
  if (msg.errorName && typeof DOMException === 'function') {
    try {
      err = new DOMException(errMessage, msg.errorName) as unknown as Error & { errorCode?: string };
    } catch {
      err = new Error(errMessage) as Error & { errorCode?: string };
      err.name = msg.errorName;
    }
  } else {
    err = new Error(errMessage) as Error & { errorCode?: string };
    if (msg.errorName) err.name = msg.errorName;
  }
  if (msg.errorCode) {
    err.errorCode = msg.errorCode;
  }
  return err;
}

function resetSharedOpfsWorker(reason?: Error): void {
  const worker = sharedOpfsWorker;
  sharedOpfsWorker = null;
  sharedOpfsWorkerBroken = false;
  const err = reason || new Error('opfs_worker_terminated');
  for (const entry of sharedWorkerPending.values()) {
    entry.cleanup();
    entry.reject(err);
  }
  sharedWorkerPending.clear();
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // Ignore terminate errors.
    }
  }
}

function canUseOpfsWorker(): boolean {
  return Boolean(customOpfsWorkerFactory) || typeof Worker === 'function';
}

function getSharedOpfsWorker(): OpfsWorkerLike {
  if (sharedOpfsWorker && !sharedOpfsWorkerBroken) {
    return sharedOpfsWorker;
  }
  const factory =
    customOpfsWorkerFactory ??
    (() =>
      new Worker(new URL('./videoOfflineOpfsWorker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as OpfsWorkerLike);
  const worker = factory();
  sharedOpfsWorker = worker;
  sharedOpfsWorkerBroken = false;

  worker.onmessage = (event: MessageEvent<OpfsWorkerResponse>) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    const entry = sharedWorkerPending.get(msg.id);
    if (!entry) return;
    sharedWorkerPending.delete(msg.id);
    entry.cleanup();
    if (msg.type === 'error') {
      entry.reject(reconstructWorkerError(msg));
    } else {
      entry.resolve(msg);
    }
  };
  worker.onerror = (event) => {
    sharedOpfsWorkerBroken = true;
    const err = new Error((event as { message?: string })?.message || 'opfs_worker_load_failed') as Error & {
      opfsWorkerFailed?: boolean;
      errorCode?: string;
    };
    err.opfsWorkerFailed = true;
    err.errorCode = 'OPFS_CAPABILITY';
    resetSharedOpfsWorker(err);
  };
  worker.onmessageerror = () => {
    sharedOpfsWorkerBroken = true;
    const err = new Error('opfs_worker_message_error') as Error & {
      opfsWorkerFailed?: boolean;
      errorCode?: string;
    };
    err.opfsWorkerFailed = true;
    err.errorCode = 'OPFS_CAPABILITY';
    resetSharedOpfsWorker(err);
  };
  return worker;
}

function sendToOpfsWorker(
  payload: Record<string, unknown>,
  options?: {
    transfer?: Transferable[];
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<OpfsWorkerResponse> {
  let worker: OpfsWorkerLike;
  try {
    worker = getSharedOpfsWorker();
  } catch (err) {
    const wrapped = (err instanceof Error ? err : new Error(String(err))) as Error & {
      opfsWorkerFailed?: boolean;
      errorCode?: string;
    };
    wrapped.opfsWorkerFailed = true;
    if (!wrapped.errorCode) wrapped.errorCode = 'OPFS_CAPABILITY';
    return Promise.reject(wrapped);
  }

  if (options?.signal?.aborted) {
    return Promise.reject(new DOMException('OPFS request aborted', 'AbortError'));
  }

  return new Promise<OpfsWorkerResponse>((resolve, reject) => {
    const id = sharedWorkerNextId++;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (!sharedWorkerPending.has(id)) return;
      sharedWorkerPending.delete(id);
      cleanup();
      reject(new DOMException('OPFS request aborted', 'AbortError'));
    };
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      options?.signal?.removeEventListener('abort', onAbort);
    };
    sharedWorkerPending.set(id, { resolve, reject, cleanup });
    if (options?.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!sharedWorkerPending.has(id)) return;
        sharedWorkerPending.delete(id);
        cleanup();
        reject(new OfflineVideoTypedError('NETWORK_TRANSIENT', 'opfs_worker_timeout'));
      }, options.timeoutMs);
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      worker.postMessage({ ...payload, id }, options?.transfer || []);
    } catch (err) {
      sharedWorkerPending.delete(id);
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

interface OpfsWriterSession {
  downloadId: string;
  generation: number;
  fileName: string;
  committedBytes: number;
  writeChunk: (bytes: Uint8Array, signal?: AbortSignal) => Promise<number>;
  suspend: () => Promise<number>;
  close: () => Promise<number>;
  abort: () => Promise<void>;
  release: () => void;
}

async function openOpfsWorkerSession(
  downloadId: string,
  fileName: string,
  resumeAt: number,
  signal?: AbortSignal,
): Promise<OpfsWriterSession> {
  const generation = sharedWorkerNextGen++;
  activeOpfsWriters.add(fileName);
  let resolveClosePromise: (() => void) | null = null;
  const closeDone = new Promise<void>((resolve) => {
    resolveClosePromise = resolve;
  });
  activeOpfsWriterClosePromises.set(fileName, closeDone);
  let finalized = false;
  const markReleased = () => {
    if (finalized) return;
    finalized = true;
    activeOpfsWriters.delete(fileName);
    if (activeOpfsWriterClosePromises.get(fileName) === closeDone) {
      activeOpfsWriterClosePromises.delete(fileName);
    }
    resolveClosePromise?.();
  };

  try {
    const opened = await sendToOpfsWorker(
      {
        type: 'open',
        downloadId,
        generation,
        dirName: OPFS_VIDEOS_DIR,
        fileName,
        resumeAt,
      },
      { timeoutMs: WORKER_OPEN_TIMEOUT_MS, signal },
    );
    const session: OpfsWriterSession = {
      downloadId,
      generation: typeof opened.generation === 'number' ? opened.generation : generation,
      fileName,
      committedBytes:
        typeof opened.committedBytes === 'number' ? opened.committedBytes : resumeAt,
      async writeChunk(bytes: Uint8Array, chunkSignal?: AbortSignal): Promise<number> {
        const exactBuffer =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer
            : bytes.slice().buffer;
        const ack = await sendToOpfsWorker(
          {
            type: 'chunk',
            downloadId: session.downloadId,
            generation: session.generation,
            buffer: exactBuffer,
          },
          {
            transfer: [exactBuffer],
            timeoutMs: WORKER_CHUNK_TIMEOUT_MS,
            signal: chunkSignal,
          },
        );
        const committed =
          typeof ack.committedBytes === 'number'
            ? ack.committedBytes
            : typeof ack.received === 'number'
              ? ack.received
              : session.committedBytes + bytes.byteLength;
        session.committedBytes = committed;
        return committed;
      },
      async suspend(): Promise<number> {
        if (!sharedOpfsWorker || sharedOpfsWorkerBroken) {
          markReleased();
          return session.committedBytes;
        }
        try {
          const res = await sendToOpfsWorker(
            {
              type: 'suspend',
              downloadId: session.downloadId,
              generation: session.generation,
            },
            { timeoutMs: WORKER_ABORT_TIMEOUT_MS },
          );
          if (typeof res.committedBytes === 'number') {
            session.committedBytes = res.committedBytes;
          }
          return session.committedBytes;
        } finally {
          markReleased();
        }
      },
      async close(): Promise<number> {
        try {
          const res = await sendToOpfsWorker(
            {
              type: 'close',
              downloadId: session.downloadId,
              generation: session.generation,
            },
            { timeoutMs: WORKER_CLOSE_TIMEOUT_MS },
          );
          if (typeof res.committedBytes === 'number') {
            session.committedBytes = res.committedBytes;
          }
          return session.committedBytes;
        } finally {
          markReleased();
        }
      },
      async abort(): Promise<void> {
        if (!sharedOpfsWorker || sharedOpfsWorkerBroken) {
          markReleased();
          return;
        }
        try {
          await sendToOpfsWorker(
            {
              type: 'abort',
              downloadId: session.downloadId,
              generation: session.generation,
            },
            { timeoutMs: WORKER_ABORT_TIMEOUT_MS },
          );
        } catch {
          // Best-effort abort.
        } finally {
          markReleased();
        }
      },
      release(): void {
        markReleased();
      },
    };
    return session;
  } catch (err) {
    markReleased();
    throw err;
  }
}

async function streamResponseToOpfsViaWorker(
  response: Response,
  fileName: string,
  expectedTotal: number,
  options: {
    downloadId: string;
    resumeAt: number;
    shouldPause: () => boolean;
    shouldSuspend?: () => boolean;
    onCommitted: (committedBytes: number) => void;
    onProgress?: (percent: number) => void;
    onBodyTouched?: () => void;
    signal?: AbortSignal;
    existingSession?: OpfsWriterSession | null;
  },
): Promise<StreamResult & { session?: OpfsWriterSession | null }> {
  const {
    downloadId,
    resumeAt,
    shouldPause,
    shouldSuspend,
    onCommitted,
    onProgress,
    onBodyTouched,
    signal,
  } = options;
  if (!canUseOpfsWorker()) {
    throw new OfflineVideoTypedError('OPFS_CAPABILITY', 'worker_unavailable');
  }

  let session: OpfsWriterSession | null = options.existingSession ?? null;
  let openAttempted = Boolean(session);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let received = session ? session.committedBytes : resumeAt;
  let paused = false;
  try {
    if (!session) {
      openAttempted = true;
      session = await openOpfsWorkerSession(downloadId, fileName, resumeAt, signal);
      received = session.committedBytes;
    }

    let lastPct = expectedTotal > 0 ? Math.min(99, Math.round((received * 100) / expectedTotal)) : -1;
    if (response.body && typeof response.body.getReader === 'function') {
      onBodyTouched?.();
      reader = response.body.getReader();
      while (true) {
        if (shouldPause() || shouldSuspend?.()) {
          paused = true;
          break;
        }
        if (signal?.aborted) throw new DOMException('Save cancelled', 'AbortError');
        let readRes: ReadableStreamReadResult<Uint8Array>;
        try {
          readRes = await readChunkWithTimeout(reader);
        } catch (readErr) {
          if (shouldPause() || shouldSuspend?.()) {
            paused = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          throw readErr;
        }
        if (readRes.done) break;
        const value = readRes.value;
        if (value && value.byteLength > 0) {
          const committed = await session.writeChunk(value, signal);
          received = committed;
          onCommitted(committed);
          if (expectedTotal > 0 && onProgress) {
            const pct = Math.min(99, Math.round((received * 100) / expectedTotal));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        }
      }
    } else {
      onBodyTouched?.();
      const blob = await response.blob();
      if (blob.size > 0) {
        const buffer = await blob.arrayBuffer();
        const committed = await session.writeChunk(new Uint8Array(buffer), signal);
        received = committed;
        onCommitted(committed);
      }
    }

    if (!paused && received === 0) {
      throw new Error('video_empty_response');
    }
    if (paused && shouldSuspend?.()) {
      const committed = await session.suspend();
      session = null;
      return { received: committed, paused: true, session: null };
    }
    const committed = await session.close();
    session = null;
    return { received: committed, paused, session: null };
  } catch (err) {
    if ((shouldPause() || shouldSuspend?.()) && session) {
      try {
        const committed = await session.suspend();
        session = null;
        return { received: committed, paused: true, session: null };
      } catch {
        // Fall through to abort/cleanup.
      }
    }
    const isQuota = isQuotaExceededError(err);
    const isLocked = isOpfsLockError(err);
    const isAborted = Boolean(signal?.aborted) || (err as { name?: string })?.name === 'AbortError';
    const isWorkerCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
    const preservePartial = !isQuota && !isAborted && !isWorkerCrash && received > 0;
    if (preservePartial && session) {
      try {
        await session.suspend();
      } catch {
        // Best-effort flush on error.
      }
      session = null;
      throw err;
    }
    if (session) {
      if (isWorkerCrash) {
        session.release();
        session = null;
        if (!shouldPause() && !shouldSuspend?.() && !isLocked) {
          await deleteOpfsFileQuietly(fileName);
        }
      } else if (isLocked && received > 0) {
        await session.suspend().catch(() => undefined);
        session = null;
      } else {
        await session.abort().catch(() => undefined);
        session = null;
      }
    } else if (openAttempted && !shouldPause() && !shouldSuspend?.() && !preservePartial && !isLocked) {
      await deleteOpfsFileQuietly(fileName);
    }
    throw err;
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // Ignore already released lock.
    }
  }
}

async function checkAvailableStorage(expectedBytes: number): Promise<void> {
  if (!expectedBytes || expectedBytes <= 0 || typeof navigator === 'undefined') return;
  if (!navigator.storage || typeof navigator.storage.estimate !== 'function') return;
  try {
    const estimate = await navigator.storage.estimate();
    if (
      typeof estimate.quota === 'number' &&
      typeof estimate.usage === 'number' &&
      estimate.quota > 0
    ) {
      const available = estimate.quota - estimate.usage;
      if (available < expectedBytes * 1.05) {
        throw new DOMException('Insufficient storage for offline video', 'QuotaExceededError');
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'QuotaExceededError') {
      throw err;
    }
    // Ignore unsupported estimate errors and let the actual write enforce quota.
  }
}

function videoActivityId(videoId: string): string {
  return `video-offline:${videoId}`;
}

function settleVideoWaiters(task: VideoSaveTask, error?: unknown): void {
  if (task.waiters.length === 0) return;
  const waiters = task.waiters.splice(0, task.waiters.length);
  for (const w of waiters) {
    if (error !== undefined) w.reject(error);
    else w.resolve();
  }
}

function pushVideoTaskActivity(
  task: VideoSaveTask,
  subtitle?: string,
  errorMessage?: string,
): void {
  const videoId = task.video.id;
  upsertBackgroundActivity({
    id: videoActivityId(videoId),
    kind: 'video_offline',
    title: task.video.title || task.video.filename || videoId,
    subtitle,
    status: task.status,
    bytesLoaded: task.receivedBytes > 0 ? task.receivedBytes : undefined,
    totalBytes: task.expectedTotalBytes > 0 ? task.expectedTotalBytes : undefined,
    percent: task.lastPercent,
    errorMessage,
    isNsfw: Boolean(task.video.contentSafety?.isNsfw),
    linkViewId: 'videos',
    updatedAt: Date.now(),
    onPause: task.status === 'running' ? () => pauseOfflineVideoSave(videoId) : undefined,
    onResume: task.status === 'paused' ? () => resumeOfflineVideoSave(videoId, { manual: true }) : undefined,
    onCancel:
      task.status === 'running' || task.status === 'paused'
        ? () => cancelOfflineVideoSave(videoId)
        : undefined,
    onRetry:
      task.status === 'failed' || task.status === 'cancelled'
        ? () => {
            void saveVideoOffline(task.video, task.onProgress, {
              quality: task.quality,
              manual: true,
            });
          }
        : undefined,
    onRestartFromScratch:
      (task.status === 'failed' || task.status === 'paused') && (task.committedBytes > 0 || task.receivedBytes > 0)
        ? () => {
            void restartOfflineVideoFromScratch(videoId);
          }
        : undefined,
    onDismiss:
      task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
        ? () => {
            if (!task.running && task.status !== 'paused') {
              videoTasks.delete(videoId);
            }
            removeBackgroundActivity(videoActivityId(videoId));
          }
        : undefined,
  });
}

async function resetPartialVideoState(task: VideoSaveTask): Promise<void> {
  clearPersistedPausedOpfsTask(task.video.id);
  if (task.opfsFileName) {
    await deleteOpfsFileQuietly(task.opfsFileName);
    task.opfsFileName = undefined;
  }
  task.chunks = [];
  task.receivedBytes = 0;
  task.committedBytes = 0;
  task.lastPercent = 0;
  task.storageBackend = null;
  task.etag = null;
  task.lastModified = null;
}

export function pauseOfflineVideoSave(videoId: string): void {
  const task = videoTasks.get(videoId);
  if (!task || !task.running) return;
  task.pausedByUser = true;
  task.suspendedBySystem = false;
  task.pendingResume = false;
  task.status = 'paused';
  persistPausedOpfsTask(task, true);
  task.controller?.abort();
  const isEn = getActivityLanguage() === 'en-US';
  pushVideoTaskActivity(task, isEn ? 'Paused' : 'Pausado');
  // Settle callers immediately so playlists and Save buttons never deadlock on pause.
  settleVideoWaiters(task, new OfflineVideoPausedError());
}

export function resumeOfflineVideoSave(videoId: string, options?: { manual?: boolean }): void {
  const task = videoTasks.get(videoId);
  if (!task || task.status !== 'paused') return;
  if (options?.manual) {
    task.noProgressRetries = 0;
  }
  if (task.running) {
    task.pendingResume = true;
    task.pausedByUser = false;
    task.suspendedBySystem = false;
    task.status = 'running';
    return;
  }
  task.pausedByUser = false;
  task.suspendedBySystem = false;
  task.pendingResume = false;
  void runVideoTaskLoop(task);
}

export async function restartOfflineVideoFromScratch(videoId: string): Promise<void> {
  const existing = videoTasks.get(videoId);
  if (!existing) {
    const persisted = readPersistedPausedOpfsTasks()[videoId];
    if (persisted?.opfsFileName) {
      await deleteOpfsFileQuietly(persisted.opfsFileName);
    }
    clearPersistedPausedOpfsTask(videoId);
    if (persisted?.video) {
      await saveVideoOffline(persisted.video, undefined, {
        quality: persisted.quality,
        manual: true,
        restart: true,
      });
    }
    return;
  }
  if (existing.running) {
    existing.cancelledByUser = true;
    existing.controller?.abort();
    if (existing.suspendPromise) {
      await existing.suspendPromise.catch(() => undefined);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
  await resetPartialVideoState(existing);
  existing.noProgressRetries = 0;
  existing.versionMismatchRetried = false;
  existing.effectiveStreamUrl = undefined;
  existing.pausedByUser = false;
  existing.suspendedBySystem = false;
  existing.cancelledByUser = false;
  existing.status = 'running';
  await saveVideoOffline(existing.video, existing.onProgress, {
    quality: existing.quality,
    manual: true,
    restart: true,
  });
}

export function cancelOfflineVideoSave(videoId: string): void {
  saveEpochs.set(videoId, (saveEpochs.get(videoId) ?? 0) + 1);
  const task = videoTasks.get(videoId);
  if (!task) return;
  task.cancelledByUser = true;
  task.pausedByUser = false;
  if (task.running) {
    task.controller?.abort();
    return;
  }
  task.status = 'cancelled';
  const isEn = getActivityLanguage() === 'en-US';
  void resetPartialVideoState(task).finally(() => {
    pushVideoTaskActivity(task, isEn ? 'Cancelled' : 'Cancelado');
    emitBackgroundNotification({
      type: 'info',
      title: isEn ? 'Video download canceled' : 'Download de vídeo cancelado',
      message: task.video.title || task.video.filename || task.video.id,
      isNsfw: Boolean(task.video.contentSafety?.isNsfw),
      category: 'local',
      silent: true,
    });
    settleVideoWaiters(task, new DOMException('Save cancelled', 'AbortError'));
  });
}

const HLS_OR_MUX_URL_MARKERS = [
  '.m3u8',
  'media=hls',
  '/hls/',
  '/hls_variant/',
  '/hls_playlist/',
  'format=hls',
  '_tpl_.',
  '/multi=',
  '_mux_audio=',
];

const VOLATILE_CDN_HOSTS = [
  'googlevideo.com',
  'phncdn.com',
  'xhcdn.com',
  'xvideos-cdn.com',
  'xnxx-cdn.com',
  'eporner.com',
  'spankbang.com',
  'redgifs.com',
  'twimg.com',
  'v.redd.it',
  'akamaized.net',
  'cloudfront.net',
  'fastly.net',
  'cdn77.org',
  'b-cdn.net',
];

const VOLATILE_QUERY_KEYS = new Set([
  'expire',
  'expires',
  'exp',
  'hdnea',
  'hdnts',
  'validto',
  'validfrom',
  'token',
  'bcdn_token',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-expires',
  'x-goog-signature',
  'x-goog-expires',
  'policy',
  'key-pair-id',
  'hmac',
  'hash',
  'ttl',
  'auth',
  'st',
  'se',
]);

const VOLATILE_PATH_TOKEN_RE = /\/(?:e|exp|expires|validto|validfrom|bcdn_token|hdnea|hdnts)=[^/]+/i;
const UNIX_EPOCH_RE = /^\d{9,11}$/;

export function unwrapProxyVideoStreamUrl(rawUrl: string): {
  url: string;
  referer: string;
  wasProxied: boolean;
  wasOfflineMp4: boolean;
} {
  let current = (rawUrl || '').trim();
  let referer = '';
  let wasProxied = false;
  let wasOfflineMp4 = false;
  for (let i = 0; i < 4; i += 1) {
    const isProxy = current.includes('/api/proxy-video-stream');
    const isOfflineMp4 = current.includes('/api/profile-hub/timeline/offline-mp4');
    if ((!isProxy && !isOfflineMp4) || !current.includes('url=')) break;
    try {
      const parsed = new URL(current, 'http://localhost');
      const inner = parsed.searchParams.get('url');
      const ref = parsed.searchParams.get('referer');
      if (ref && !referer) referer = ref;
      if (!inner || inner === current) break;
      current = inner;
      wasProxied = true;
      if (isOfflineMp4) wasOfflineMp4 = true;
    } catch {
      break;
    }
  }
  return { url: current, referer, wasProxied, wasOfflineMp4 };
}

export function isHlsOrMuxedStreamUrl(url: string): boolean {
  const low = (url || '').toLowerCase();
  return HLS_OR_MUX_URL_MARKERS.some((marker) => low.includes(marker));
}

export function isVolatileCdnStreamUrl(url: string): boolean {
  const unwrapped = unwrapProxyVideoStreamUrl(url).url;
  const clean = (unwrapped || '').trim();
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) return false;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (VOLATILE_CDN_HOSTS.some((dom) => host === dom || host.endsWith(`.${dom}`))) {
      return true;
    }
    if (VOLATILE_PATH_TOKEN_RE.test(parsed.pathname || '')) {
      return true;
    }
    const keys = new Set<string>();
    for (const [k] of parsed.searchParams.entries()) {
      const kl = k.toLowerCase();
      keys.add(kl);
      if (VOLATILE_QUERY_KEYS.has(kl)) return true;
    }
    const eVal = parsed.searchParams.get('e') || parsed.searchParams.get('E') || '';
    if (UNIX_EPOCH_RE.test(eVal.trim()) && (keys.has('h') || keys.has('s') || keys.has('st') || keys.has('f'))) {
      return true;
    }
    const tVal = parsed.searchParams.get('t') || parsed.searchParams.get('T') || '';
    if (keys.has('md5') && UNIX_EPOCH_RE.test(tVal.trim())) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function isInvalidOfflineMediaContentType(contentType: string): boolean {
  const rawCt = (contentType || '').toLowerCase();
  return (
    rawCt.includes('mpegurl') ||
    rawCt.includes('text/html') ||
    rawCt.includes('application/json') ||
    rawCt.includes('text/plain')
  );
}

export async function readResponseErrorDetail(response: Response): Promise<string> {
  const ct = (response.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.includes('application/json') && !ct.includes('text/plain')) {
    await response.body?.cancel?.().catch(() => undefined);
    return '';
  }
  try {
    const raw = (await response.text()).slice(0, 512).trim();
    if (!raw) return '';
    if (ct.includes('application/json')) {
      const parsed = JSON.parse(raw) as { detail?: unknown; error?: unknown; message?: unknown };
      const candidate = parsed?.detail ?? parsed?.error ?? parsed?.message;
      if (typeof candidate === 'string') return candidate.trim().slice(0, 200);
    }
    return raw.slice(0, 200);
  } catch {
    return '';
  }
}

export function normalizeOfflineVideoQuality(raw: unknown): OfflineVideoQuality {
  if (raw === 'best' || raw === '2160' || raw === '1440' || raw === '1080' || raw === '720' || raw === '480' || raw === '360') {
    return raw;
  }
  // Legacy 'auto' and unset values default to 1080p Full HD.
  return '1080';
}

export function getDefaultOfflineVideoQuality(): OfflineVideoQuality {
  if (typeof localStorage === 'undefined') return '1080';
  try {
    const raw = localStorage.getItem('imagex_settings');
    if (!raw) return '1080';
    const parsed = JSON.parse(raw) as { offlineVideoQuality?: unknown };
    return normalizeOfflineVideoQuality(parsed?.offlineVideoQuality);
  } catch {
    return '1080';
  }
}

export function offlineQualityToRequestParams(quality?: OfflineVideoQuality): {
  quality_mode: 'auto' | 'best' | 'cap';
  preferred_height: number | null;
} {
  const q = normalizeOfflineVideoQuality(quality);
  if (q === 'best') {
    return { quality_mode: 'best', preferred_height: null };
  }
  return { quality_mode: 'cap', preferred_height: Number(q) };
}

export function isSafeOfflineFetchUrl(targetUrl: string): boolean {
  const raw = (targetUrl || '').trim();
  if (!raw) return false;
  if (raw.startsWith('blob:') || raw.startsWith('/api/')) return true;
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const target = new URL(raw);
    if (typeof window !== 'undefined' && window.location?.origin) {
      if (target.origin === window.location.origin) return true;
    }
    const apiBase = resolveApiUrl('/api/');
    if (/^https?:\/\//i.test(apiBase)) {
      const apiOrigin = new URL(apiBase).origin;
      if (target.origin === apiOrigin) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function formatOfflineVideoError(err: unknown, isEn: boolean): string {
  if (err instanceof DOMException && err.name === 'QuotaExceededError') {
    return isEn ? 'Storage is full on this device.' : 'Espaço insuficiente neste aparelho.';
  }
  const typedCode =
    err && typeof err === 'object' ? (err as { errorCode?: unknown }).errorCode : undefined;
  if (typedCode === 'NO_PROGRESS_EXHAUSTED') {
    return isEn
      ? 'Download stopped after repeated attempts with no progress. Tap Retry or Restart from scratch.'
      : 'Download interrompido após tentativas seguidas sem progresso. Toque em Tentar novamente ou Reiniciar do zero.';
  }
  if (typedCode === 'OPFS_LOCKED') {
    return isEn
      ? 'Offline storage file is locked by another tab or process. Wait a moment and retry.'
      : 'Arquivo offline bloqueado por outra aba ou processo. Aguarde um instante e tente novamente.';
  }
  if (typedCode === 'OPFS_CAPABILITY') {
    return isEn
      ? 'This browser cannot open reliable offline file storage right now.'
      : 'Este navegador não conseguiu abrir o armazenamento de arquivos offline agora.';
  }
  if (typedCode === 'CACHE_VERSION_MISMATCH') {
    return isEn
      ? 'The video changed on the server while resuming. Restarting from the beginning is required.'
      : 'O vídeo mudou no servidor durante a retomada. É necessário reiniciar do início.';
  }
  if (typedCode === 'URL_EXPIRED') {
    return isEn
      ? 'Temporary video link expired. Open online and retry to renew the link.'
      : 'Link temporário do vídeo expirado. Abra online e tente novamente para renovar.';
  }
  if (typedCode === 'NETWORK_TRANSIENT') {
    return isEn
      ? 'Connection timed out while downloading. Your progress was kept for resume.'
      : 'Conexão expirou durante o download. O progresso foi mantido para retomada.';
  }
  if ((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed) {
    return isEn
      ? 'Failed to write video to browser offline storage.'
      : 'Falha ao gravar o vídeo no armazenamento offline do navegador.';
  }
  const rawMsg = err instanceof Error ? err.message : String(err || '');
  const msg = rawMsg.trim();
  const low = msg.toLowerCase();
  if (low.includes('safe_mode') || low.includes('safe mode') || low.includes('modo seguro')) {
    return isEn
      ? 'Blocked by Safe Mode. Unlock Safe Mode to save this video offline.'
      : 'Bloqueado pelo Modo Seguro. Desbloqueie o Modo Seguro para salvar este vídeo offline.';
  }
  if (low.includes('offline_volatile_url_expired')) {
    return isEn
      ? 'Temporary link expired and no original page URL is available to renew it.'
      : 'Link temporário expirado e sem URL da página original para renová-lo.';
  }
  if (low.includes('ffmpeg_truncated_output')) {
    const durMatch = msg.match(/got\s+([0-9.]+)s\s+of\s+expected\s+([0-9.]+)s/i);
    if (durMatch) {
      const fmt = (secStr: string) => {
        const s = Math.max(0, Math.round(Number(secStr) || 0));
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${m}:${String(r).padStart(2, '0')}`;
      };
      const gotFmt = fmt(durMatch[1]);
      const expFmt = fmt(durMatch[2]);
      return isEn
        ? `The downloaded video was incomplete (${gotFmt} of ${expFmt}). Please try saving offline again.`
        : `O vídeo baixado ficou incompleto (${gotFmt} de ${expFmt}). Tente salvar offline novamente.`;
    }
    return isEn
      ? 'The downloaded video was incomplete. Please try saving offline again.'
      : 'O vídeo baixado ficou incompleto. Tente salvar offline novamente.';
  }
  if (low.includes('ffmpeg')) {
    return isEn
      ? 'Server failed to convert the video to MP4 (FFmpeg unavailable or error).'
      : 'O servidor falhou ao converter o vídeo para MP4 (FFmpeg indisponível ou erro).';
  }
  if (/video_download_http_410|resolve_offline_http_410|source_unavailable/i.test(msg)) {
    return isEn
      ? 'This video is no longer available on the original source.'
      : 'Este vídeo não está mais disponível na fonte original.';
  }
  if (/video_transaction_aborted|video_transaction_error|video_database_/i.test(msg)) {
    return isEn
      ? 'Device offline storage rejected the save transaction. Free some space and try again.'
      : 'O armazenamento offline do aparelho recusou a gravação. Libere espaço e tente novamente.';
  }
  if (/video_download_http_(401|403|470)/.test(msg)) {
    return isEn
      ? 'Temporary video link expired or blocked by source. Open online and try again.'
      : 'Link temporário expirado ou bloqueado pela fonte. Abra online e tente novamente.';
  }
  if (/video_download_http_404/.test(msg)) {
    return isEn
      ? 'Video file not found on the server or source.'
      : 'Arquivo de vídeo não encontrado no servidor ou na fonte.';
  }
  if (/video_download_http_429/.test(msg)) {
    return isEn
      ? 'Source temporarily rate-limited downloads. Try again in a few minutes.'
      : 'A fonte limitou temporariamente os downloads. Tente novamente em alguns minutos.';
  }
  if (/video_download_http_(408|504)/.test(msg) || low.includes('timeout')) {
    return isEn
      ? 'Timed out while downloading the video from the source. Try again.'
      : 'Tempo esgotado ao baixar o vídeo da fonte original. Tente novamente.';
  }
  if (/video_download_http_(500|502|503)/.test(msg)) {
    const code = msg.match(/video_download_http_(\d{3})/)?.[1] || '502';
    return isEn
      ? `Server could not fetch or convert the video from the source (HTTP ${code}).`
      : `O servidor não conseguiu baixar ou converter o vídeo da fonte (HTTP ${code}).`;
  }
  if (/video_download_invalid_content_type:.*mpegurl/i.test(msg)) {
    return isEn
      ? 'This HLS stream could not be converted to an offline MP4.'
      : 'Este stream HLS não pôde ser convertido para MP4 offline.';
  }
  if (/video_download_invalid_content_type:|video_download_not_media_payload/i.test(msg)) {
    return isEn
      ? 'Source returned a webpage instead of video (expired or protected link).'
      : 'A fonte retornou uma página em vez do vídeo (link expirado ou protegido).';
  }
  if (/resolve_offline_http_403/i.test(msg)) {
    return isEn
      ? 'Blocked by Safe Mode. Unlock Safe Mode to save this video offline.'
      : 'Bloqueado pelo Modo Seguro. Desbloqueie o Modo Seguro para salvar este vídeo offline.';
  }
  if (/video_stream_unresolved|resolve_offline_http_/i.test(msg)) {
    return isEn
      ? 'Could not resolve a valid video stream from the source.'
      : 'Não foi possível obter um link de vídeo válido na fonte.';
  }
  if (/video_download_too_small_|video_empty_response/i.test(msg)) {
    return isEn
      ? 'Server returned an empty or incomplete video file.'
      : 'O servidor retornou um arquivo de vídeo vazio ou incompleto.';
  }
  if (/opfs_unavailable/i.test(msg)) {
    return isEn
      ? 'Offline storage became unavailable while resuming.'
      : 'O armazenamento offline ficou indisponível ao retomar o download.';
  }
  if (
    (err instanceof TypeError && /fetch|network|load failed/i.test(msg)) ||
    /failed to fetch|load failed|networkerror/i.test(msg)
  ) {
    return isEn
      ? 'Connection to the ImageX server failed during download.'
      : 'Falha de conexão com o servidor ImageX durante o download.';
  }
  const httpMatch = msg.match(/video_download_http_(\d{3})/);
  if (httpMatch) {
    return isEn
      ? `Could not save video offline (HTTP ${httpMatch[1]}).`
      : `Não foi possível salvar o vídeo offline (HTTP ${httpMatch[1]}).`;
  }
  return isEn ? 'Could not save video offline.' : 'Não foi possível salvar o vídeo offline.';
}

export async function resolveOfflineFallbackSource(
  video: VideoItem,
  rawSource: string,
  signal: AbortSignal,
  alreadyTriedResolvedUrl?: string,
  quality?: OfflineVideoQuality,
): Promise<string | null> {
  const unwrapped = unwrapProxyVideoStreamUrl(rawSource);
  const candidateStream =
    unwrapped.url.startsWith('http://') || unwrapped.url.startsWith('https://')
      ? unwrapped.url
      : '';
  const pageUrl = (video.sourceUrl || video.url || unwrapped.referer || '').trim();
  const referer = pageUrl || candidateStream;
  const hasHttpPage = pageUrl.startsWith('http://') || pageUrl.startsWith('https://');
  const qParams = offlineQualityToRequestParams(quality ?? getDefaultOfflineVideoQuality());
  let pendingResolveError: Error | null = null;

  // 1) Prefer backend /resolve-offline-video so expired/volatile links (including an expired
  //    inner HLS token inside an earlier /offline-mp4 URL) are freshly re-resolved from pageUrl.
  if (hasHttpPage || (!unwrapped.wasOfflineMp4 && candidateStream)) {
    try {
      const res = await fetch(resolveApiUrl('/api/profile-hub/timeline/resolve-offline-video'), {
        method: 'POST',
        credentials: videoRequestCredentials(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_id: video.id,
          video_url: hasHttpPage ? pageUrl : candidateStream,
          profile_url: hasHttpPage ? pageUrl : candidateStream,
          profile_name: video.uploader || video.performer || video.folder || 'Videos',
          title: video.title || video.filename || 'Video',
          thumbnail_url:
            video.thumbnailUrl && video.thumbnailUrl.startsWith('http') ? video.thumbnailUrl : null,
          stream_url: unwrapped.wasOfflineMp4 ? null : (candidateStream || null),
          preferred_height: qParams.preferred_height,
          quality_mode: qParams.quality_mode,
        }),
        signal,
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data.proxy_url === 'string' && data.proxy_url.trim()) {
          let rawProxy = data.proxy_url.trim();
          if (
            rawProxy.includes('/api/profile-hub/timeline/offline-mp4') &&
            !rawProxy.includes('expected_duration=') &&
            typeof video.durationSeconds === 'number' &&
            Number.isFinite(video.durationSeconds) &&
            video.durationSeconds > 0
          ) {
            const sep = rawProxy.includes('?') ? '&' : '?';
            rawProxy = `${rawProxy}${sep}expected_duration=${Math.round(video.durationSeconds)}`;
          }
          const nextUrl = resolveApiUrl(rawProxy);
          if (!alreadyTriedResolvedUrl || nextUrl !== alreadyTriedResolvedUrl) {
            return nextUrl;
          }
        }
      } else if (res.status === 410 || res.status === 403) {
        const detail = await readResponseErrorDetail(res);
        throw new Error(
          `resolve_offline_http_${res.status}:${detail || (res.status === 410 ? 'source_unavailable' : 'safe_mode')}`,
        );
      } else if (res.status === 409) {
        const detail = await readResponseErrorDetail(res);
        pendingResolveError = new Error(
          `resolve_offline_http_409:${detail || 'video_stream_unresolved'}`,
        );
      }
    } catch (resolveErr) {
      if (signal.aborted || (resolveErr as { name?: string })?.name === 'AbortError') {
        throw resolveErr;
      }
      const errMsg = resolveErr instanceof Error ? resolveErr.message : '';
      if (/^resolve_offline_http_(403|410)/.test(errMsg)) {
        throw resolveErr;
      }
      // Fall through to direct offline-mp4 remux fallback if we have an HLS/DASH URL.
    }
  }

  // 2) Direct remux fallback when we already have an http(s) HLS or DASH _mux_audio URL
  //    (only if it wasn't already the exact failing /offline-mp4 URL).
  if (!unwrapped.wasOfflineMp4 && candidateStream && isHlsOrMuxedStreamUrl(candidateStream)) {
    const params = new URLSearchParams({ url: candidateStream });
    if (referer) params.set('referer', referer);
    if (typeof video.durationSeconds === 'number' && Number.isFinite(video.durationSeconds) && video.durationSeconds > 0) {
      params.set('expected_duration', String(Math.round(video.durationSeconds)));
    }
    if (qParams.preferred_height !== null) {
      params.set('preferred_height', String(qParams.preferred_height));
    }
    if (qParams.quality_mode !== 'auto') {
      params.set('quality_mode', qParams.quality_mode);
    }
    const directRemux = resolveApiUrl(`/api/profile-hub/timeline/offline-mp4?${params.toString()}`);
    if (!alreadyTriedResolvedUrl || directRemux !== alreadyTriedResolvedUrl) {
      return directRemux;
    }
  }

  if (pendingResolveError) {
    throw pendingResolveError;
  }

  return null;
}

export function mapOfflineRemuxProgress(
  serverPct: number,
  transferPct: number,
  sawServerRemux: boolean,
): number {
  const clamp = (v: number) => Math.max(0, Math.min(100, Number.isFinite(v) ? v : 0));
  if (!sawServerRemux) {
    return Math.round(clamp(transferPct));
  }
  if (transferPct > 0) {
    return Math.round(80 + clamp(transferPct) * 0.2);
  }
  return Math.round(clamp(serverPct) * 0.8);
}

async function fetchWithOfflineRemuxProgress(
  url: string,
  init: RequestInit,
  task: VideoSaveTask,
  isEn: boolean,
): Promise<{ response: Response; sawServerRemux: boolean }> {
  if (!url.includes('/api/profile-hub/timeline/offline-mp4')) {
    const response = await fetch(url, init);
    return { response, sawServerRemux: false };
  }
  let target = '';
  let ref = '';
  let expectedDuration: number | null = null;
  let preferredHeight: number | null = null;
  let qualityMode: 'auto' | 'best' | 'cap' = 'auto';
  let progressUrl = '';
  try {
    const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    target = parsed.searchParams.get('url') || '';
    ref = parsed.searchParams.get('referer') || '';
    const expRaw = Number(parsed.searchParams.get('expected_duration') || '');
    if (Number.isFinite(expRaw) && expRaw > 0) expectedDuration = expRaw;
    const hRaw = Number(parsed.searchParams.get('preferred_height') || '');
    if (Number.isFinite(hRaw) && hRaw >= 144 && hRaw <= 4320) preferredHeight = Math.round(hRaw);
    const qRaw = (parsed.searchParams.get('quality_mode') || 'auto').toLowerCase();
    if (qRaw === 'auto' || qRaw === 'best' || qRaw === 'cap') qualityMode = qRaw;
    if (target) {
      const p = new URLSearchParams({ url: target });
      if (ref) p.set('referer', ref);
      if (preferredHeight !== null) p.set('preferred_height', String(preferredHeight));
      if (qualityMode !== 'auto') p.set('quality_mode', qualityMode);
      progressUrl = resolveApiUrl(`/api/profile-hub/timeline/offline-mp4/progress?${p.toString()}`);
    }
  } catch {
    progressUrl = '';
  }
  if (!target || !progressUrl) {
    const response = await fetch(url, init);
    return { response, sawServerRemux: false };
  }

  const sleepWithSignal = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(new DOMException('Save cancelled', 'AbortError'));
        return;
      }
      const onAbort = () => {
        clearTimeout(t);
        reject(new DOMException('Save cancelled', 'AbortError'));
      };
      const t = setTimeout(() => {
        init.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      init.signal?.addEventListener('abort', onAbort, { once: true });
    });

  // 2-phase prepare -> progress poll -> instant GET /offline-mp4 (prevents 60s iOS Safari header timeout)
  let sawServerRemux = false;
  let useLegacyDirectGet = false;
  const prepareUrl = resolveApiUrl('/api/profile-hub/timeline/offline-mp4/prepare');
  const triggerPrepare = async () => {
    const prepRes = await fetch(prepareUrl, {
      method: 'POST',
      cache: 'no-store',
      credentials: videoRequestCredentials(),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: target,
        referer: ref,
        expected_duration: expectedDuration,
        preferred_height: preferredHeight,
        quality_mode: qualityMode,
      }),
      signal: init.signal,
    });
    if (prepRes.status === 404 || prepRes.status === 405) {
      useLegacyDirectGet = true;
      return null;
    }
    if (!prepRes.ok) {
      const detail = await readResponseErrorDetail(prepRes);
      throw new Error(detail ? `video_download_http_${prepRes.status}:${detail}` : `video_download_http_${prepRes.status}`);
    }
    return (await prepRes.json().catch(() => null)) as { status?: string; percent?: number; detail?: string } | null;
  };

  try {
    const prepData = await triggerPrepare();
    if (!useLegacyDirectGet && prepData) {
      if (prepData.status === 'ready') {
        sawServerRemux = false;
        const response = await fetch(url, init);
        return { response, sawServerRemux };
      }
      sawServerRemux = true;
      const PREPARE_GLOBAL_TIMEOUT_MS = 10 * 60 * 1000;
      const prepareDeadline = Date.now() + PREPARE_GLOBAL_TIMEOUT_MS;
      let idleCount = 0;
      let reprepared = false;
      while (true) {
        if (init.signal?.aborted) {
          throw new DOMException('Save cancelled', 'AbortError');
        }
        if (Date.now() > prepareDeadline) {
          throw new Error('video_download_http_504:prepare_timeout');
        }
        await sleepWithSignal(800);
        const progRes = await fetch(progressUrl, {
          cache: 'no-store',
          credentials: videoRequestCredentials(),
          signal: init.signal,
        });
        if (!progRes.ok) {
          idleCount += 1;
          if (idleCount >= 15) {
            throw new Error(`video_download_http_${progRes.status}`);
          }
          continue;
        }
        const data = (await progRes.json().catch(() => null)) as {
          status?: string;
          percent?: number;
          stage?: string;
          detail?: string;
        } | null;
        if (!data || data.status === 'idle') {
          idleCount += 1;
          if (idleCount === 5 && !reprepared) {
            reprepared = true;
            const retryPrep = await triggerPrepare();
            if (retryPrep?.status === 'ready') break;
            idleCount = 0;
          } else if (idleCount >= 15) {
            throw new Error('video_download_http_502:ffmpeg_remux_failed');
          }
          continue;
        }
        idleCount = 0;
        const srvPct = Math.max(0, Math.min(100, Number(data.percent) || 0));
        if (data.status === 'ready') {
          const uiPct = Math.max(task.lastPercent, mapOfflineRemuxProgress(100, 0, true));
          task.lastPercent = uiPct;
          task.onProgress?.(uiPct);
          break;
        }
        if (data.status === 'failed') {
          throw new Error(`video_download_http_502:${data.detail || 'ffmpeg_remux_failed'}`);
        }
        const uiPct = Math.max(task.lastPercent, mapOfflineRemuxProgress(srvPct, 0, true));
        task.lastPercent = uiPct;
        const label = isEn
          ? `Preparing offline MP4 (${Math.round(srvPct)}%)...`
          : `Preparando MP4 offline (${Math.round(srvPct)}%)...`;
        pushVideoTaskActivity(task, label);
        task.onProgress?.(uiPct);
      }
      const response = await fetch(url, init);
      return { response, sawServerRemux };
    }
  } catch (prepErr) {
    if (init.signal?.aborted || (prepErr as { name?: string })?.name === 'AbortError') {
      throw prepErr;
    }
    const msg = prepErr instanceof Error ? prepErr.message : '';
    if (msg.startsWith('video_download_http_')) {
      throw prepErr;
    }
    useLegacyDirectGet = true;
  }

  // Legacy fallback: direct GET /offline-mp4 + concurrent /progress polling
  const pollAbort = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopPolling = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pollAbort.abort();
  };
  const scheduleNext = () => {
    if (stopped || init.signal?.aborted) return;
    timer = setTimeout(pollOnce, 700);
  };
  const pollOnce = async () => {
    if (stopped || init.signal?.aborted) return;
    try {
      const res = await fetch(progressUrl, {
        cache: 'no-store',
        credentials: videoRequestCredentials(),
        signal: pollAbort.signal,
      });
      if (res.ok && !stopped) {
        const data = (await res.json().catch(() => null)) as {
          status?: string;
          percent?: number;
        } | null;
        if (data && (data.status === 'running' || (data.percent ?? 0) > 0)) {
          sawServerRemux = true;
          const srvPct = Math.max(0, Math.min(100, Number(data.percent) || 0));
          const uiPct = Math.max(task.lastPercent, mapOfflineRemuxProgress(srvPct, 0, true));
          task.lastPercent = uiPct;
          const label = isEn
            ? `Preparing offline MP4 (${Math.round(srvPct)}%)...`
            : `Preparando MP4 offline (${Math.round(srvPct)}%)...`;
          pushVideoTaskActivity(task, label);
          task.onProgress?.(uiPct);
        }
      }
    } catch {
      // Never fail the main download because a progress poll errored.
    } finally {
      scheduleNext();
    }
  };
  void pollOnce();
  try {
    const response = await fetch(url, init);
    return { response, sawServerRemux };
  } finally {
    stopPolling();
  }
}

export async function fetchChunkWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const chunkController = new AbortController();
  let timedOut = false;
  const onParentAbort = () => chunkController.abort();
  if (parentSignal?.aborted) {
    throw new DOMException('Save cancelled', 'AbortError');
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    chunkController.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: chunkController.signal });
  } catch (err) {
    if (timedOut && !parentSignal?.aborted) {
      throw new OfflineVideoTypedError('NETWORK_TRANSIENT', 'video_chunk_timeout', err);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

async function readResponseBodyBytesWithTimeout(
  response: Response,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    return new Uint8Array(ab);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (parentSignal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new DOMException('Save cancelled', 'AbortError');
      }
      const res = await readChunkWithTimeout(reader, timeoutMs);
      if (res.done) break;
      if (res.value && res.value.byteLength > 0) {
        parts.push(res.value);
        total += res.value.byteLength;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore released lock.
    }
  }
  if (parts.length === 1) return parts[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

function storeStrongEtag(raw: string | null | undefined): string | null {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean || /^W\//i.test(clean)) return null;
  return clean;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Save cancelled', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Save cancelled', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runVideoTaskLoop(task: VideoSaveTask): Promise<void> {
  if (task.running) return;
  const video = task.video;
  const isEn = getActivityLanguage() === 'en-US';
  const wakeToken = `video-offline:${video.id}`;
  task.running = true;
  task.pausedByUser = false;
  task.suspendedBySystem = false;
  task.cancelledByUser = false;
  task.status = 'running';
  const abortController = new AbortController();
  task.controller = abortController;
  const resolveSuspendRef: { current: (() => void) | null } = { current: null };
  task.suspendPromise = new Promise<void>((resolve) => {
    resolveSuspendRef.current = resolve;
  });
  const epoch = task.epoch;
  const startingCommittedBytes = task.committedBytes;
  const opfsSessionRef: { current: OpfsWriterSession | null } = { current: null };

  holdWakeLock(wakeToken);

  const isStaleOrCancelled = () =>
    task.cancelledByUser || (saveEpochs.get(video.id) ?? 0) !== epoch;
  const shouldPause = () => task.pausedByUser && !isStaleOrCancelled();
  const shouldSuspend = () => Boolean(task.suspendedBySystem) && !isStaleOrCancelled();
  const ensureNotCancelled = () => {
    if (isStaleOrCancelled() || (abortController.signal.aborted && !task.pausedByUser && !task.suspendedBySystem)) {
      throw new DOMException('Save cancelled', 'AbortError');
    }
  };
  let sawServerRemux = false;
  const updateProgress = (pct: number) => {
    const mapped = sawServerRemux
      ? Math.max(task.lastPercent, mapOfflineRemuxProgress(100, pct, true))
      : pct;
    task.lastPercent = mapped;
    pushVideoTaskActivity(task, isEn ? 'Saving video offline' : 'Salvando vídeo offline');
    task.onProgress?.(mapped);
  };
  const recordCommittedBytes = (committed: number) => {
    const prev = task.committedBytes;
    task.committedBytes = committed;
    task.receivedBytes = committed;
    if (committed > prev) {
      task.noProgressRetries = 0;
    }
    if (task.storageBackend === 'opfs' && task.opfsFileName && committed > 0) {
      persistPausedOpfsTask(task, false);
    }
  };

  pushVideoTaskActivity(
    task,
    task.committedBytes > 0
      ? (isEn ? 'Resuming...' : 'Retomando...')
      : (isEn ? 'Connecting...' : 'Conectando...'),
  );

  try {
    void navigator.storage?.persist?.().catch(() => false);

    let previousOpfsFileName: string | undefined;
    try {
      const prevRecord = await readStore<OfflineVideoRecord | undefined>('videos', (store) =>
        store.get(video.id),
      );
      previousOpfsFileName = prevRecord?.opfsFileName;
    } catch {
      // Proceed safely if pre-read fails.
    }

    // Prefer Range-capable /stream over /download (which historically dropped Range/MIME).
    // NEVER mutate video.streamUrl in-place — keep per-task resolved URL in task.effectiveStreamUrl.
    const rawSource =
      task.effectiveStreamUrl ||
      video.streamUrl ||
      `/api/videos/${encodeURIComponent(video.id)}/stream`;
    let resolvedSource = resolveApiUrl(rawSource);
    let fallbackAttemptedThisRun = false;
    let versionMismatchRetriedThisRun = Boolean(task.versionMismatchRetried);

    let resumeAt = task.committedBytes > 0 ? task.committedBytes : 0;
    let skipDownload = false;

    // Reconcile OPFS partial file size if resuming from disk
    if (resumeAt > 0 && task.storageBackend === 'opfs' && task.opfsFileName) {
      const realSize = await getOpfsFileSize(task.opfsFileName);
      if (realSize === null || realSize === 0) {
        await resetPartialVideoState(task);
        resumeAt = 0;
      } else if (realSize < resumeAt) {
        task.committedBytes = realSize;
        task.receivedBytes = realSize;
        resumeAt = realSize;
        persistPausedOpfsTask(task, false);
      }
    }

    // Proactively route HLS/DASH streams and volatile remote CDNs through /resolve-offline-video
    // or /offline-mp4 so BOTH Video Gallery and Timeline Playlists work uniformly.
    const unwrappedInitial = unwrapProxyVideoStreamUrl(rawSource);
    const resumeNeedsFreshResolve =
      resumeAt > 0 &&
      !task.effectiveStreamUrl &&
      (isHlsOrMuxedStreamUrl(unwrappedInitial.url) || !isSafeOfflineFetchUrl(resolvedSource));
    if (resumeNeedsFreshResolve) {
      await resetPartialVideoState(task);
      resumeAt = 0;
    }

    if (!unwrappedInitial.wasOfflineMp4 && resumeAt === 0) {
      const isRemoteStream =
        video.storageLocation !== 'local' && /^https?:\/\//i.test(unwrappedInitial.url);
      // ANY stream_url video with a source page URL (including opaque /api/videos/{id}/stream
      // entries from Eporner, Pornhub, xHamster, etc.) proactively renews a fresh link BEFORE
      // downloading so expired/placeholder links (e.g. Eporner /na.mp4) are replaced automatically.
      const isRemoteGalleryStream =
        video.storageLocation === 'stream_url' &&
        /^https?:\/\//i.test((video.sourceUrl || video.url || '').trim());
      const needsProactiveResolve =
        isRemoteGalleryStream ||
        !isSafeOfflineFetchUrl(resolvedSource) ||
        isHlsOrMuxedStreamUrl(unwrappedInitial.url) ||
        (isRemoteStream && isVolatileCdnStreamUrl(unwrappedInitial.url));
      if (needsProactiveResolve) {
        pushVideoTaskActivity(
          task,
          isEn ? 'Preparing offline MP4...' : 'Preparando MP4 offline...',
        );
        const remuxUrl = await resolveOfflineFallbackSource(
          video,
          rawSource,
          abortController.signal,
          resolvedSource,
          task.quality,
        );
        if (remuxUrl) {
          resolvedSource = remuxUrl;
          task.effectiveStreamUrl = remuxUrl;
          if (remuxUrl.includes('/api/profile-hub/timeline/offline-mp4')) {
            fallbackAttemptedThisRun = true;
          }
        }
      }
    }

    // Never fire a direct cross-origin fetch() from Safari to an external watch page.
    if (!isSafeOfflineFetchUrl(resolvedSource)) {
      throw new Error('video_stream_unresolved');
    }

    const preferChunkedWorker = canUseOpfsWorker();
    let chunkSizeBytes = DEFAULT_CHUNK_BYTES;
    let chunkTimeoutMs = DEFAULT_CHUNK_TIMEOUT_MS;
    let consecutiveChunkTimeouts = 0;

    const buildInitialHeaders = (offset: number): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (preferChunkedWorker) {
        const end = offset + chunkSizeBytes - 1;
        headers.Range = `bytes=${offset}-${end}`;
        if (offset > 0) {
          const ifRange = buildIfRangeHeader(task.etag, task.lastModified);
          if (ifRange) headers['If-Range'] = ifRange;
        }
      } else if (offset > 0) {
        headers.Range = `bytes=${offset}-`;
        const ifRange = buildIfRangeHeader(task.etag, task.lastModified);
        if (ifRange) headers['If-Range'] = ifRange;
      }
      return headers;
    };

    const initialHeaders = buildInitialHeaders(resumeAt);
    const initialFetch = await fetchWithOfflineRemuxProgress(
      resolvedSource,
      {
        cache: 'no-store',
        credentials: videoRequestCredentials(),
        headers: Object.keys(initialHeaders).length > 0 ? initialHeaders : undefined,
        signal: abortController.signal,
      },
      task,
      isEn,
    );
    let response = initialFetch.response;
    sawServerRemux = initialFetch.sawServerRemux;

    if (resumeAt > 0 && response.status === 416) {
      const starTotal = parseContentRangeTotalStar(response.headers.get('Content-Range'));
      await response.body?.cancel?.().catch(() => undefined);
      if (starTotal !== null && resumeAt === starTotal) {
        skipDownload = true;
      } else {
        await resetPartialVideoState(task);
        resumeAt = 0;
        const retryHeaders = buildInitialHeaders(0);
        const retry416 = await fetchWithOfflineRemuxProgress(
          resolvedSource,
          {
            cache: 'no-store',
            credentials: videoRequestCredentials(),
            headers: Object.keys(retryHeaders).length > 0 ? retryHeaders : undefined,
            signal: abortController.signal,
          },
          task,
          isEn,
        );
        response = retry416.response;
        sawServerRemux = sawServerRemux || retry416.sawServerRemux;
      }
    }

    // Reactive fallback (1 budget per run, including on Retry/Resume when an earlier token expired):
    // if the server returned an HLS playlist (.m3u8), HTML page, or expired/upstream error,
    // re-resolve from sourceUrl and remux through /api/profile-hub/timeline/offline-mp4 once.
    if (!skipDownload && !fallbackAttemptedThisRun) {
      const initialCt = response.headers.get('Content-Type') || '';
      const isExpiredOrUpstreamErr =
        !response.ok &&
        ([401, 403, 404, 408, 410, 470, 502, 503, 504].includes(response.status) ||
          (response.status === 400 && resumeAt === 0 && isVolatileCdnStreamUrl(unwrappedInitial.url)));
      const isNonMediaCt = response.ok && isInvalidOfflineMediaContentType(initialCt);
      if (isExpiredOrUpstreamErr || isNonMediaCt) {
        const fallbackUrl = await resolveOfflineFallbackSource(
          video,
          rawSource,
          abortController.signal,
          resolvedSource,
          task.quality,
        );
        if (fallbackUrl && fallbackUrl !== resolvedSource) {
          await response.body?.cancel?.().catch(() => undefined);
          if (resumeAt > 0) {
            await resetPartialVideoState(task);
            resumeAt = 0;
          }
          resolvedSource = fallbackUrl;
          task.effectiveStreamUrl = fallbackUrl;
          fallbackAttemptedThisRun = true;
          pushVideoTaskActivity(
            task,
            isEn ? 'Converting stream to offline MP4...' : 'Convertendo vídeo para MP4 offline...',
          );
          const fbHeaders = buildInitialHeaders(0);
          const fbFetch = await fetchWithOfflineRemuxProgress(
            resolvedSource,
            {
              cache: 'no-store',
              credentials: videoRequestCredentials(),
              headers: Object.keys(fbHeaders).length > 0 ? fbHeaders : undefined,
              signal: abortController.signal,
            },
            task,
            isEn,
          );
          response = fbFetch.response;
          sawServerRemux = fbFetch.sawServerRemux;
        }
      }
    }

    if (!skipDownload && !response.ok) {
      const detail = await readResponseErrorDetail(response);
      task.effectiveStreamUrl = undefined;
      if (response.status === 401 || response.status === 403 || response.status === 470) {
        throw new OfflineVideoTypedError(
          'URL_EXPIRED',
          detail ? `video_download_http_${response.status}:${detail}` : `video_download_http_${response.status}`,
        );
      }
      throw new Error(detail ? `video_download_http_${response.status}:${detail}` : `video_download_http_${response.status}`);
    }

    if (!skipDownload) {
      const rawCt = (response.headers.get('Content-Type') || '').toLowerCase();
      // Never save an HLS text playlist (.m3u8), HTML error page, or JSON response as an offline video!
      if (isInvalidOfflineMediaContentType(rawCt)) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new Error(`video_download_invalid_content_type:${rawCt.split(';')[0] || 'unknown'}`);
      }
      let mimeType = normalizeVideoMimeType(response.headers.get('Content-Type'), video, task.mimeType);
      let contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
      let contentLengthHeader = response.headers.get('Content-Length');
      let parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;

      if (resumeAt > 0) {
        const responseEtag = storeStrongEtag(response.headers.get('ETag'));
        const etagMatches = !task.etag || !responseEtag || responseEtag === task.etag;
        const totalMatches =
          contentRange === null ||
          contentRange.total === null ||
          task.expectedTotalBytes <= 0 ||
          contentRange.total === task.expectedTotalBytes;
        const rangeValid =
          response.status === 206 &&
          contentRange !== null &&
          contentRange.start === resumeAt &&
          etagMatches &&
          totalMatches;
        if (!rangeValid) {
          if (!etagMatches || !totalMatches) {
            await response.body?.cancel?.().catch(() => undefined);
            await resetPartialVideoState(task);
            resumeAt = 0;
            if (versionMismatchRetriedThisRun) {
              throw new OfflineVideoTypedError('CACHE_VERSION_MISMATCH', 'cache_version_mismatch');
            }
            versionMismatchRetriedThisRun = true;
            task.versionMismatchRetried = true;
            const retryHeaders = buildInitialHeaders(0);
            const restartFetch = await fetchWithOfflineRemuxProgress(
              resolvedSource,
              {
                cache: 'no-store',
                credentials: videoRequestCredentials(),
                headers: Object.keys(retryHeaders).length > 0 ? retryHeaders : undefined,
                signal: abortController.signal,
              },
              task,
              isEn,
            );
            response = restartFetch.response;
            sawServerRemux = sawServerRemux || restartFetch.sawServerRemux;
          } else if (response.status === 200) {
            await resetPartialVideoState(task);
            resumeAt = 0;
          } else {
            await response.body?.cancel?.().catch(() => undefined);
            await resetPartialVideoState(task);
            resumeAt = 0;
            const retryHeaders = buildInitialHeaders(0);
            // Always route Range mismatch recovery through 2-phase /prepare when /offline-mp4.
            const restartFetch = await fetchWithOfflineRemuxProgress(
              resolvedSource,
              {
                cache: 'no-store',
                credentials: videoRequestCredentials(),
                headers: Object.keys(retryHeaders).length > 0 ? retryHeaders : undefined,
                signal: abortController.signal,
              },
              task,
              isEn,
            );
            response = restartFetch.response;
            sawServerRemux = sawServerRemux || restartFetch.sawServerRemux;
          }
          if (!response.ok) {
            const detail = await readResponseErrorDetail(response);
            throw new Error(detail ? `video_download_http_${response.status}:${detail}` : `video_download_http_${response.status}`);
          }
          const retryCt = (response.headers.get('Content-Type') || '').toLowerCase();
          if (isInvalidOfflineMediaContentType(retryCt)) {
            await response.body?.cancel?.().catch(() => undefined);
            throw new Error(`video_download_invalid_content_type:${retryCt.split(';')[0] || 'unknown'}`);
          }
          mimeType = normalizeVideoMimeType(response.headers.get('Content-Type'), video, 'video/mp4');
          contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
          contentLengthHeader = response.headers.get('Content-Length');
          parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
        } else if (!task.etag && responseEtag) {
          task.etag = responseEtag;
        }
      }

      task.mimeType = mimeType;
      if (resumeAt === 0) {
        task.etag = storeStrongEtag(response.headers.get('ETag'));
        task.lastModified = response.headers.get('Last-Modified');
        const estimatedHeader = Number(response.headers.get('X-ImageX-Estimated-Size') || '0');
        const total =
          contentRange?.total ??
          (Number.isFinite(parsedLength) && parsedLength > 0
            ? parsedLength
            : (Number.isFinite(estimatedHeader) && estimatedHeader > 0
                ? estimatedHeader
                : (video.fileSizeBytes || 0)));
        task.expectedTotalBytes = total;
        await checkAvailableStorage(total);
      } else if (contentRange?.total && contentRange.total > 0) {
        task.expectedTotalBytes = contentRange.total;
      }

      const expectedTotal = task.expectedTotalBytes;
      let bodyTouched = false;
      let paused = false;

      // Determine whether server honored chunked Range 206 so we can download in 4 MiB -> 2 MiB chunks
      // via the multiplexed OPFS Worker (priority over Safari 26 createWritable()).
      const isRange206Chunk =
        preferChunkedWorker &&
        response.status === 206 &&
        contentRange !== null &&
        contentRange.start === resumeAt;

      if (isRange206Chunk) {
        const opfsDir = await getOpfsVideosDirHandle();
        if (opfsDir) {
          const targetFileName =
            task.storageBackend === 'opfs' && task.opfsFileName
              ? task.opfsFileName
              : safeOpfsFileName(video.id);
          try {
            task.storageBackend = 'opfs';
            task.opfsFileName = targetFileName;
            opfsSessionRef.current = await openOpfsWorkerSession(
              video.id,
              targetFileName,
              resumeAt,
              abortController.signal,
            );
            recordCommittedBytes(opfsSessionRef.current.committedBytes);

            let chunkResponse: Response | null = response;
            let chunkRange = contentRange;
            let chunksExecuted = 0;

            while (chunksExecuted < MAX_CHUNKS_PER_RUN_SAFETY) {
              if (shouldPause() || shouldSuspend()) {
                paused = true;
                break;
              }
              ensureNotCancelled();
              chunksExecuted += 1;

              const offset = opfsSessionRef.current.committedBytes;
              if (expectedTotal > 0 && offset >= expectedTotal) {
                break;
              }

              if (!chunkResponse) {
                const end =
                  expectedTotal > 0
                    ? Math.min(offset + chunkSizeBytes - 1, expectedTotal - 1)
                    : offset + chunkSizeBytes - 1;
                const headers: Record<string, string> = {
                  Range: `bytes=${offset}-${end}`,
                };
                const ifRange = buildIfRangeHeader(task.etag, task.lastModified);
                if (ifRange) headers['If-Range'] = ifRange;

                let lastErr: unknown = null;
                for (let attempt = 0; attempt <= 2; attempt += 1) {
                  if (shouldPause() || shouldSuspend()) {
                    paused = true;
                    break;
                  }
                  ensureNotCancelled();
                  try {
                    const res = await fetchChunkWithTimeout(
                      resolvedSource,
                      {
                        cache: 'no-store',
                        credentials: videoRequestCredentials(),
                        headers,
                      },
                      chunkTimeoutMs,
                      abortController.signal,
                    );
                    chunkResponse = res;
                    lastErr = null;
                    break;
                  } catch (chunkErr) {
                    lastErr = chunkErr;
                    if (shouldPause() || shouldSuspend()) {
                      paused = true;
                      break;
                    }
                    if (isStaleOrCancelled()) {
                      throw chunkErr;
                    }
                    const isTimeout =
                      chunkErr instanceof OfflineVideoTypedError &&
                      chunkErr.errorCode === 'NETWORK_TRANSIENT';
                    if (isTimeout) {
                      consecutiveChunkTimeouts += 1;
                      if (
                        consecutiveChunkTimeouts >= TIMEOUTS_BEFORE_CHUNK_DOWNGRADE &&
                        chunkSizeBytes !== FALLBACK_CHUNK_BYTES
                      ) {
                        chunkSizeBytes = FALLBACK_CHUNK_BYTES;
                        chunkTimeoutMs = FALLBACK_CHUNK_TIMEOUT_MS;
                      }
                    }
                    if (attempt >= 2) {
                      throw lastErr;
                    }
                    const backoffMs = Math.min(3000, 400 * Math.pow(2, attempt));
                    await sleepWithAbort(backoffMs, abortController.signal);
                  }
                }
                if (paused) break;
                if (!chunkResponse) {
                  throw lastErr ?? new OfflineVideoTypedError('NETWORK_TRANSIENT', 'video_chunk_failed');
                }

                if (chunkResponse.status === 416) {
                  const starTotal = parseContentRangeTotalStar(chunkResponse.headers.get('Content-Range'));
                  await chunkResponse.body?.cancel?.().catch(() => undefined);
                  chunkResponse = null;
                  if (starTotal !== null && offset >= starTotal) {
                    task.expectedTotalBytes = starTotal;
                    break;
                  }
                  throw new OfflineVideoTypedError('CACHE_VERSION_MISMATCH', 'cache_version_mismatch');
                }
                if (!chunkResponse.ok) {
                  const detail = await readResponseErrorDetail(chunkResponse);
                  const status = chunkResponse.status;
                  chunkResponse = null;
                  if (status === 401 || status === 403 || status === 470) {
                    throw new OfflineVideoTypedError(
                      'URL_EXPIRED',
                      detail ? `video_download_http_${status}:${detail}` : `video_download_http_${status}`,
                    );
                  }
                  throw new Error(detail ? `video_download_http_${status}:${detail}` : `video_download_http_${status}`);
                }
                const cType = (chunkResponse.headers.get('Content-Type') || '').toLowerCase();
                if (isInvalidOfflineMediaContentType(cType)) {
                  await chunkResponse.body?.cancel?.().catch(() => undefined);
                  chunkResponse = null;
                  throw new Error(`video_download_invalid_content_type:${cType.split(';')[0] || 'unknown'}`);
                }
                chunkRange = parseContentRangeHeader(chunkResponse.headers.get('Content-Range'));
                const chunkEtag = storeStrongEtag(chunkResponse.headers.get('ETag'));
                const etagOk = !task.etag || !chunkEtag || chunkEtag === task.etag;
                const totalOk =
                  chunkRange === null ||
                  chunkRange.total === null ||
                  task.expectedTotalBytes <= 0 ||
                  chunkRange.total === task.expectedTotalBytes;
                if (!etagOk || !totalOk) {
                  await chunkResponse.body?.cancel?.().catch(() => undefined);
                  chunkResponse = null;
                  throw new OfflineVideoTypedError('CACHE_VERSION_MISMATCH', 'cache_version_mismatch');
                }
                if (chunkResponse.status !== 206 || !chunkRange || chunkRange.start !== offset) {
                  await chunkResponse.body?.cancel?.().catch(() => undefined);
                  chunkResponse = null;
                  throw new OfflineVideoTypedError('CACHE_VERSION_MISMATCH', 'cache_version_mismatch');
                }
                if (!task.etag && chunkEtag) {
                  task.etag = chunkEtag;
                }
                if (chunkRange.total && chunkRange.total > 0) {
                  task.expectedTotalBytes = chunkRange.total;
                }
              }

              bodyTouched = true;
              let bytes: Uint8Array;
              try {
                bytes = await readResponseBodyBytesWithTimeout(
                  chunkResponse,
                  chunkTimeoutMs,
                  abortController.signal,
                );
              } catch (readErr) {
                if (shouldPause() || shouldSuspend()) {
                  paused = true;
                  chunkResponse = null;
                  break;
                }
                const isTimeout =
                  readErr instanceof Error && readErr.message === 'video_stream_timeout';
                if (isTimeout) {
                  consecutiveChunkTimeouts += 1;
                  if (
                    consecutiveChunkTimeouts >= TIMEOUTS_BEFORE_CHUNK_DOWNGRADE &&
                    chunkSizeBytes !== FALLBACK_CHUNK_BYTES
                  ) {
                    chunkSizeBytes = FALLBACK_CHUNK_BYTES;
                    chunkTimeoutMs = FALLBACK_CHUNK_TIMEOUT_MS;
                  }
                }
                chunkResponse = null;
                throw readErr;
              }
              chunkResponse = null;

              if (bytes.byteLength === 0) {
                if (expectedTotal > 0 && offset < expectedTotal) {
                  throw new OfflineVideoTypedError('NETWORK_TRANSIENT', 'video_chunk_empty');
                }
                break;
              }

              consecutiveChunkTimeouts = 0;
              const committed = await opfsSessionRef.current.writeChunk(bytes, abortController.signal);
              recordCommittedBytes(committed);

              const activeTotal = chunkRange?.total || task.expectedTotalBytes || expectedTotal;
              if (activeTotal > 0) {
                const pct = Math.min(99, Math.round((committed * 100) / activeTotal));
                updateProgress(pct);
                if (committed >= activeTotal) break;
              } else {
                // Unknown total length: stop if we received less than a full chunk
                if (bytes.byteLength < chunkSizeBytes) break;
              }
            }

            if (paused || shouldPause() || shouldSuspend()) {
              const committed = await opfsSessionRef.current.suspend();
              opfsSessionRef.current = null;
              recordCommittedBytes(committed);
            } else {
              const committed = await opfsSessionRef.current.close();
              opfsSessionRef.current = null;
              recordCommittedBytes(committed);
            }
          } catch (err) {
            if (isQuotaExceededError(err) || isOpfsLockError(err)) {
              // NEVER fall back to IDB on QuotaExceededError or OPFS_LOCKED!
              if (opfsSessionRef.current) {
                if (isOpfsLockError(err) && task.committedBytes > 0) {
                  await opfsSessionRef.current.suspend().catch(() => undefined);
                } else {
                  await opfsSessionRef.current.abort().catch(() => undefined);
                }
                opfsSessionRef.current = null;
              }
              throw err;
            }
            if (isCacheVersionMismatchError(err)) {
              if (opfsSessionRef.current) {
                await opfsSessionRef.current.abort().catch(() => undefined);
                opfsSessionRef.current = null;
              }
              await resetPartialVideoState(task);
              if (!versionMismatchRetriedThisRun) {
                versionMismatchRetriedThisRun = true;
                task.versionMismatchRetried = true;
                task.pendingResume = true;
                return;
              }
              throw err;
            }
            if (shouldPause() || shouldSuspend()) {
              paused = true;
              if (opfsSessionRef.current) {
                const committed = await opfsSessionRef.current.suspend().catch(() => task.committedBytes);
                opfsSessionRef.current = null;
                recordCommittedBytes(committed);
              }
            } else if (
              !bodyTouched &&
              !response.bodyUsed &&
              !response.body?.locked &&
              !abortController.signal.aborted &&
              resumeAt === 0
            ) {
              // Capability-only fallback to IDB when OPFS Worker could not open before touching bytes.
              if (opfsSessionRef.current) {
                await opfsSessionRef.current.abort().catch(() => undefined);
                opfsSessionRef.current = null;
              }
              task.storageBackend = 'idb';
              task.opfsFileName = undefined;
              clearPersistedPausedOpfsTask(video.id);
            } else {
              if (opfsSessionRef.current) {
                const isCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
                const preserve =
                  !isStaleOrCancelled() &&
                  !isCrash &&
                  task.committedBytes > 0;
                if (isCrash) {
                  opfsSessionRef.current.release();
                  opfsSessionRef.current = null;
                  if (!shouldPause() && !shouldSuspend() && !isOpfsLockError(err)) {
                    await deleteOpfsFileQuietly(targetFileName);
                    task.opfsFileName = undefined;
                    task.storageBackend = null;
                  }
                } else if (preserve) {
                  const committed = await opfsSessionRef.current.suspend().catch(() => task.committedBytes);
                  recordCommittedBytes(committed);
                  opfsSessionRef.current = null;
                } else {
                  await opfsSessionRef.current.abort().catch(() => undefined);
                  opfsSessionRef.current = null;
                }
              }
              throw err;
            }
          }
        } else {
          task.storageBackend = 'idb';
        }
      } else if (task.storageBackend === null) {
        const opfsDir = await getOpfsVideosDirHandle();
        if (opfsDir) {
          const candidateFileName = safeOpfsFileName(video.id);
          // ALWAYS prioritize OPFS Worker (createSyncAccessHandle) over createWritable() when Worker is available!
          if (canUseOpfsWorker()) {
            try {
              task.storageBackend = 'opfs';
              task.opfsFileName = candidateFileName;
              const res = await streamResponseToOpfsViaWorker(response, candidateFileName, expectedTotal, {
                downloadId: video.id,
                resumeAt: 0,
                shouldPause,
                shouldSuspend,
                onCommitted: recordCommittedBytes,
                onProgress: updateProgress,
                onBodyTouched: () => {
                  bodyTouched = true;
                },
                signal: abortController.signal,
              });
              recordCommittedBytes(res.received);
              paused = res.paused;
            } catch (err) {
              if (isQuotaExceededError(err) || isOpfsLockError(err)) {
                // NEVER fall back to IDB on QuotaExceededError or OPFS_LOCKED!
                throw err;
              }
              if (Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed) && !shouldPause() && !shouldSuspend()) {
                task.opfsFileName = undefined;
                task.storageBackend = null;
                throw err;
              }
              if (
                !bodyTouched &&
                !response.bodyUsed &&
                !response.body?.locked &&
                !abortController.signal.aborted
              ) {
                task.storageBackend = 'idb';
                task.opfsFileName = undefined;
                clearPersistedPausedOpfsTask(video.id);
              } else {
                throw err;
              }
            }
          } else if (supportsMainThreadOpfsWrite()) {
            try {
              task.storageBackend = 'opfs';
              task.opfsFileName = candidateFileName;
              const res = await streamResponseToOpfs(response, opfsDir, candidateFileName, expectedTotal, {
                resumeAt: 0,
                shouldPause: () => shouldPause() || shouldSuspend(),
                onBytes: recordCommittedBytes,
                onProgress: updateProgress,
                onBodyTouched: () => {
                  bodyTouched = true;
                },
                signal: abortController.signal,
              });
              recordCommittedBytes(res.received);
              paused = res.paused;
            } catch (err) {
              if (isQuotaExceededError(err) || isOpfsLockError(err)) {
                throw err;
              }
              if (
                !bodyTouched &&
                !response.bodyUsed &&
                !response.body?.locked &&
                !abortController.signal.aborted
              ) {
                task.storageBackend = 'idb';
                task.opfsFileName = undefined;
                clearPersistedPausedOpfsTask(video.id);
              } else {
                throw err;
              }
            }
          } else {
            task.storageBackend = 'idb';
          }
        } else {
          task.storageBackend = 'idb';
        }
      } else if (task.storageBackend === 'opfs' && task.opfsFileName) {
        const opfsDir = await getOpfsVideosDirHandle();
        if (!opfsDir) {
          throw new OfflineVideoTypedError('OPFS_CAPABILITY', 'opfs_unavailable_on_resume');
        }
        if (canUseOpfsWorker()) {
          const res = await streamResponseToOpfsViaWorker(response, task.opfsFileName, expectedTotal, {
            downloadId: video.id,
            resumeAt,
            shouldPause,
            shouldSuspend,
            onCommitted: recordCommittedBytes,
            onProgress: updateProgress,
            onBodyTouched: () => {
              bodyTouched = true;
            },
            signal: abortController.signal,
          });
          recordCommittedBytes(res.received);
          paused = res.paused;
        } else if (supportsMainThreadOpfsWrite()) {
          const res = await streamResponseToOpfs(response, opfsDir, task.opfsFileName, expectedTotal, {
            resumeAt,
            shouldPause: () => shouldPause() || shouldSuspend(),
            onBytes: recordCommittedBytes,
            onProgress: updateProgress,
            onBodyTouched: () => {
              bodyTouched = true;
            },
            signal: abortController.signal,
          });
          recordCommittedBytes(res.received);
          paused = res.paused;
        } else {
          throw new OfflineVideoTypedError('OPFS_CAPABILITY', 'opfs_unavailable_on_resume');
        }
      }

      if (task.storageBackend === 'idb') {
        ensureNotCancelled();
        if (shouldPause() || shouldSuspend()) {
          paused = true;
        } else if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          let lastPct = expectedTotal > 0 ? Math.min(99, Math.round((task.receivedBytes * 100) / expectedTotal)) : -1;
          try {
            while (true) {
              if (shouldPause() || shouldSuspend()) {
                paused = true;
                break;
              }
              ensureNotCancelled();
              let readRes: ReadableStreamReadResult<Uint8Array>;
              try {
                readRes = await readChunkWithTimeout(reader);
              } catch (readErr) {
                if (shouldPause() || shouldSuspend()) {
                  paused = true;
                  break;
                }
                throw readErr;
              }
              if (readRes.done) break;
              if (readRes.value && readRes.value.byteLength > 0) {
                task.chunks.push(readRes.value as Uint8Array<ArrayBuffer>);
                task.receivedBytes += readRes.value.byteLength;
                task.committedBytes = task.receivedBytes;
                if (expectedTotal > 0) {
                  const pct = Math.min(99, Math.round((task.receivedBytes * 100) / expectedTotal));
                  if (pct !== lastPct) {
                    lastPct = pct;
                    updateProgress(pct);
                  }
                }
              }
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // Ignore already released lock.
            }
          }
          if (!paused && task.receivedBytes === 0) throw new Error('video_empty_response');
        } else {
          const blob = await response.blob();
          if (!blob.size) throw new Error('video_empty_response');
          task.chunks.push(blob);
          task.receivedBytes += blob.size;
          task.committedBytes = task.receivedBytes;
        }
      }

      if (paused || shouldPause() || shouldSuspend()) {
        if (task.committedBytes === 0 && task.receivedBytes === 0) {
          await resetPartialVideoState(task);
        }
        const userPaused = shouldPause();
        task.status = 'paused';
        task.pausedByUser = userPaused;
        persistPausedOpfsTask(task, userPaused);
        if (userPaused) {
          pushVideoTaskActivity(task, isEn ? 'Paused' : 'Pausado');
          emitBackgroundNotification({
            type: 'info',
            title: isEn ? 'Video download paused' : 'Download de vídeo pausado',
            message: video.title || video.filename || video.id,
            isNsfw: Boolean(video.contentSafety?.isNsfw),
            category: 'local',
            silent: true,
          });
          settleVideoWaiters(task, new OfflineVideoPausedError());
        } else {
          pushVideoTaskActivity(
            task,
            isEn ? 'Paused · resumes automatically' : 'Pausado · retomada automática',
          );
          settleVideoWaiters(task, new OfflineVideoPausedError());
        }
        return;
      }
    }

    ensureNotCancelled();
    const storageBackend: 'opfs' | 'idb' = task.storageBackend === 'opfs' && task.opfsFileName ? 'opfs' : 'idb';
    const opfsFileName = storageBackend === 'opfs' ? task.opfsFileName : undefined;
    let videoBlob: Blob | undefined;
    if (storageBackend === 'idb') {
      videoBlob = new Blob(task.chunks, { type: task.mimeType });
      // Release chunk array reference BEFORE copying into ArrayBuffer to halve peak RAM.
      task.chunks = [];
    }
    // Guard against mislabeled HLS manifests / tiny HTML or JSON errors saved with video/mp4 Content-Type
    const finalSize = storageBackend === 'idb' ? (videoBlob?.size || 0) : task.committedBytes;
    if (finalSize < 16384 && video.format !== 'gif') {
      if (storageBackend === 'opfs') {
        await deleteOpfsFileQuietly(task.opfsFileName);
      }
      if (videoBlob) {
        const headText = await videoBlob.slice(0, 64).text().catch(() => '');
        if (headText.trimStart().startsWith('#EXTM3U') || headText.trimStart().startsWith('<') || headText.trimStart().startsWith('{')) {
          throw new Error('video_download_not_media_payload');
        }
      }
      throw new Error(`video_download_too_small_${finalSize}`);
    }
    const totalBytes = storageBackend === 'idb' ? (videoBlob?.size || task.receivedBytes) : task.committedBytes;
    if (totalBytes <= 0) throw new Error('video_empty_response');

    // Best-effort thumbnail download so offline cards look identical to online cards.
    let thumbnailBlob: Blob | undefined;
    if (video.thumbnailUrl && !video.thumbnailUrl.startsWith('blob:')) {
      try {
        const thumbRes = await fetch(resolveApiUrl(video.thumbnailUrl), {
          cache: 'force-cache',
          signal: abortController.signal,
        });
        if (thumbRes.ok) {
          const candidate = await thumbRes.blob();
          if (candidate.size > 0 && candidate.type.startsWith('image/')) {
            thumbnailBlob = candidate;
          }
        }
      } catch {
        // Video still saves cleanly without a thumbnail unless the user explicitly paused/cancelled.
        if (shouldPause() || isStaleOrCancelled()) {
          throw new DOMException('Paused or cancelled during thumbnail fetch', 'AbortError');
        }
      }
    }

    ensureNotCancelled();

    // Convert Blobs to ArrayBuffer BEFORE opening any IndexedDB readwrite transaction (INV-006 iOS WebKit safety).
    let storedThumb: StoredMediaBytes | undefined;
    if (thumbnailBlob && thumbnailBlob.size > 0) {
      try {
        const thumbBuf = await thumbnailBlob.arrayBuffer();
        if (thumbBuf.byteLength > 0) {
          storedThumb = {
            buffer: thumbBuf,
            mimeType: thumbnailBlob.type || 'image/jpeg',
          };
        }
      } catch {
        storedThumb = undefined;
      }
    }

    let storedVideo: StoredMediaBytes | undefined;
    if (storageBackend === 'idb' && videoBlob && videoBlob.size > 0) {
      const videoBuf = await videoBlob.arrayBuffer();
      videoBlob = undefined;
      storedVideo = {
        buffer: videoBuf,
        mimeType: task.mimeType,
      };
    }

    const record: OfflineVideoRecord = {
      id: video.id,
      title: video.title,
      filename: video.filename,
      folder: video.folder || (getActivityLanguage() === 'en-US' ? 'General' : 'Geral'),
      fileSizeBytes: video.fileSizeBytes || totalBytes,
      format: video.format || 'MP4',
      isFavorite: Boolean(video.isFavorite),
      createdAt: video.createdAt || new Date().toISOString(),
      updatedAt: video.updatedAt,
      width: video.width,
      height: video.height,
      fps: video.fps,
      durationSeconds: video.durationSeconds,
      savedAt: new Date().toISOString(),
      totalBytes,
      mimeType: task.mimeType,
      hasThumbnail: Boolean(storedThumb),
      storageBackend,
      opfsFileName,
      isNsfw: Boolean(video.contentSafety?.isNsfw),
    };

    try {
      await writeAtomic((videos, blobs, tx) => {
        if (isStaleOrCancelled()) {
          tx.abort();
          return;
        }
        videos.put(record);
        if (storageBackend === 'opfs') {
          if (storedThumb) {
            blobs.put({ thumbnail: storedThumb }, video.id);
          } else {
            blobs.delete(video.id);
          }
        } else if (storedVideo) {
          blobs.put(
            storedThumb ? { video: storedVideo, thumbnail: storedThumb } : { video: storedVideo },
            video.id,
          );
        }
      });
    } catch (err) {
      // Isolate thumbnail write failures when video bytes are already safely stored in OPFS.
      if (storageBackend === 'opfs' && storedThumb) {
        const recordWithoutThumb: OfflineVideoRecord = { ...record, hasThumbnail: false };
        try {
          await writeAtomic((videos, blobs, tx) => {
            if (isStaleOrCancelled()) {
              tx.abort();
              return;
            }
            videos.put(recordWithoutThumb);
            blobs.delete(video.id);
          });
        } catch (retryErr) {
          if (opfsFileName) {
            await deleteOpfsFileQuietly(opfsFileName);
          }
          throw retryErr;
        }
      } else {
        if (opfsFileName) {
          await deleteOpfsFileQuietly(opfsFileName);
        }
        throw err;
      }
    }

    if (previousOpfsFileName && previousOpfsFileName !== opfsFileName) {
      await deleteOpfsFileQuietly(previousOpfsFileName);
    }

    task.chunks = [];
    task.receivedBytes = totalBytes;
    task.committedBytes = totalBytes;
    task.expectedTotalBytes = totalBytes;
    task.noProgressRetries = 0;
    task.versionMismatchRetried = false;
    task.lastPercent = 100;
    task.status = 'completed';
    clearPersistedPausedOpfsTask(video.id);
    pushVideoTaskActivity(task, isEn ? 'Saved offline' : 'Salvo offline');
    emitBackgroundNotification({
      type: 'success',
      title: isEn ? 'Video saved offline' : 'Vídeo salvo offline',
      message: isEn
        ? `"${video.title || video.filename || video.id}" is ready offline.`
        : `"${video.title || video.filename || video.id}" está disponível offline.`,
      linkViewId: 'videos',
      isNsfw: Boolean(video.contentSafety?.isNsfw),
      category: 'local',
    });
    task.onProgress?.(100);
    emitChanged();
    settleVideoWaiters(task);
    void sweepOrphanOpfsVideoFiles();
  } catch (err) {
    if (opfsSessionRef.current) {
      const isCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
      if (isCrash) {
        opfsSessionRef.current.release();
        opfsSessionRef.current = null;
        if (!shouldPause() && !shouldSuspend() && !isOpfsLockError(err) && task.opfsFileName) {
          await deleteOpfsFileQuietly(task.opfsFileName);
          task.opfsFileName = undefined;
          task.storageBackend = null;
        }
      } else if (shouldPause() || shouldSuspend()) {
        const committed = await opfsSessionRef.current.suspend().catch(() => task.committedBytes);
        recordCommittedBytes(committed);
        opfsSessionRef.current = null;
      } else {
        const preserve =
          !isQuotaExceededError(err) &&
          !isStaleOrCancelled() &&
          task.committedBytes > 0;
        if (preserve) {
          const committed = await opfsSessionRef.current.suspend().catch(() => task.committedBytes);
          recordCommittedBytes(committed);
        } else {
          await opfsSessionRef.current.abort().catch(() => undefined);
        }
        opfsSessionRef.current = null;
      }
    }

    if (shouldPause()) {
      task.status = 'paused';
      persistPausedOpfsTask(task, true);
      pushVideoTaskActivity(task, isEn ? 'Paused' : 'Pausado');
      emitBackgroundNotification({
        type: 'info',
        title: isEn ? 'Video download paused' : 'Download de vídeo pausado',
        message: video.title || video.filename || video.id,
        isNsfw: Boolean(video.contentSafety?.isNsfw),
        category: 'local',
        silent: true,
      });
      settleVideoWaiters(task, new OfflineVideoPausedError());
      return;
    }

    if (shouldSuspend()) {
      task.status = 'paused';
      task.pausedByUser = false;
      persistPausedOpfsTask(task, false);
      pushVideoTaskActivity(
        task,
        isEn ? 'Paused · resumes automatically' : 'Pausado · retomada automática',
      );
      settleVideoWaiters(task, new OfflineVideoPausedError());
      return;
    }

    const aborted =
      task.cancelledByUser ||
      isStaleOrCancelled() ||
      (err as { name?: string })?.name === 'AbortError' ||
      abortController.signal.aborted;
    const isQuota = isQuotaExceededError(err);
    const isLocked = isOpfsLockError(err);
    const errMsg = err instanceof Error ? err.message : String(err || '');
    const errCode = getOfflineVideoErrorCode(err);
    const isFatalHttp =
      errCode === 'URL_EXPIRED' ||
      errCode === 'NO_PROGRESS_EXHAUSTED' ||
      /video_download_http_(401|403|404|410|470)|resolve_offline_http_(401|403|404|409|410)|source_unavailable|video_download_invalid_content_type|video_download_not_media_payload/.test(errMsg);
    const isWorkerCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
    const madeProgress = task.committedBytes > startingCommittedBytes;

    // Asymmetric noProgressRetries policy (MAX_NO_PROGRESS_RETRIES = 3)
    const shouldCountNoProgress = !aborted && !isQuota && !isFatalHttp && !madeProgress;
    if (shouldCountNoProgress) {
      task.noProgressRetries += 1;
    }
    const exhaustedNoProgress =
      shouldCountNoProgress && task.noProgressRetries >= MAX_NO_PROGRESS_RETRIES;

    const shouldPreservePartial =
      !aborted &&
      !isQuota &&
      !isFatalHttp &&
      !isWorkerCrash &&
      !exhaustedNoProgress &&
      (task.committedBytes > 0 || isLocked);

    if (!shouldPreservePartial && !exhaustedNoProgress && !isLocked) {
      await resetPartialVideoState(task);
    }

    if (aborted) {
      task.status = 'cancelled';
      pushVideoTaskActivity(task, isEn ? 'Cancelled' : 'Cancelado');
      emitBackgroundNotification({
        type: 'info',
        title: isEn ? 'Video download canceled' : 'Download de vídeo cancelado',
        message: video.title || video.filename || video.id,
        isNsfw: Boolean(video.contentSafety?.isNsfw),
        category: 'local',
        silent: true,
      });
      settleVideoWaiters(task, err);
    } else if (exhaustedNoProgress) {
      const exhaustedErr = new OfflineVideoTypedError(
        'NO_PROGRESS_EXHAUSTED',
        'no_progress_exhausted',
        err,
      );
      const msg = formatOfflineVideoError(exhaustedErr, isEn);
      task.status = 'failed';
      persistPausedOpfsTask(task, true);
      pushVideoTaskActivity(task, msg, msg);
      emitBackgroundNotification({
        type: 'error',
        title: isEn ? 'Video offline save failed' : 'Falha ao salvar vídeo offline',
        message: msg,
        linkViewId: 'videos',
        isNsfw: Boolean(video.contentSafety?.isNsfw),
        category: 'local',
      });
      settleVideoWaiters(task, exhaustedErr);
    } else if (shouldPreservePartial) {
      const msg = isLocked
        ? formatOfflineVideoError(new OfflineVideoTypedError('OPFS_LOCKED', 'opfs_locked', err), isEn)
        : (isEn
            ? 'Connection interrupted · resumes automatically'
            : 'Conexão interrompida · retomada automática');
      task.status = 'paused';
      task.pausedByUser = false;
      persistPausedOpfsTask(task, false);
      pushVideoTaskActivity(task, msg, msg);
      emitBackgroundNotification({
        type: 'error',
        title: isEn ? 'Video download paused' : 'Download de vídeo pausado',
        message: msg,
        linkViewId: 'videos',
        isNsfw: Boolean(video.contentSafety?.isNsfw),
        category: 'local',
      });
      settleVideoWaiters(task, err);
    } else {
      const msg = formatOfflineVideoError(err, isEn);
      task.status = 'failed';
      pushVideoTaskActivity(task, msg, msg);
      emitBackgroundNotification({
        type: 'error',
        title: isEn ? 'Video offline save failed' : 'Falha ao salvar vídeo offline',
        message: msg,
        linkViewId: 'videos',
        isNsfw: Boolean(video.contentSafety?.isNsfw),
        category: 'local',
      });
      settleVideoWaiters(task, err);
    }
  } finally {
    releaseWakeLock(wakeToken);
    if (task.controller === abortController) {
      task.controller = null;
    }
    task.running = false;
    resolveSuspendRef.current?.();
    task.suspendPromise = null;
    if (task.pendingResume && !task.cancelledByUser && !isStaleOrCancelled()) {
      task.pendingResume = false;
      void runVideoTaskLoop(task);
    }
  }
}

export function saveVideoOffline(
  video: VideoItem,
  onProgress?: (percent: number) => void,
  options?: { quality?: OfflineVideoQuality; manual?: boolean; restart?: boolean },
): Promise<void> {
  const existing = videoTasks.get(video.id);
  if (existing && (existing.running || existing.status === 'paused')) {
    if (onProgress) existing.onProgress = onProgress;
    if (options?.manual) {
      existing.noProgressRetries = 0;
    }
    const nextQuality = options?.quality
      ? normalizeOfflineVideoQuality(options.quality)
      : undefined;
    const qualityChanged = Boolean(
      nextQuality && existing.quality && nextQuality !== existing.quality,
    );
    if (nextQuality) {
      existing.quality = nextQuality;
    }
    return new Promise<void>((resolve, reject) => {
      existing.waiters.push({ resolve, reject });
      if (existing.status === 'paused' && !existing.running) {
        if (qualityChanged || options?.restart) {
          void resetPartialVideoState(existing).finally(() => {
            existing.noProgressRetries = 0;
            existing.effectiveStreamUrl = undefined;
            void runVideoTaskLoop(existing);
          });
        } else {
          void runVideoTaskLoop(existing);
        }
      }
    });
  }

  const persisted = options?.restart ? undefined : readPersistedPausedOpfsTasks()[video.id];
  const hasPersistedOpfs = Boolean(persisted?.opfsFileName && persisted.committedBytes > 0);
  const chosenQuality = options?.quality
    ? normalizeOfflineVideoQuality(options.quality)
    : (hasPersistedOpfs && persisted?.quality
        ? normalizeOfflineVideoQuality(persisted.quality)
        : getDefaultOfflineVideoQuality());
  const qualityMismatchWithPersisted = Boolean(
    hasPersistedOpfs &&
    persisted?.quality &&
    normalizeOfflineVideoQuality(persisted.quality) !== chosenQuality,
  );
  const usePersisted = hasPersistedOpfs && !qualityMismatchWithPersisted;
  const epoch = saveEpochs.get(video.id) ?? 0;
  const task: VideoSaveTask = {
    video,
    epoch,
    running: false,
    status: 'running',
    pausedByUser: false,
    suspendedBySystem: false,
    cancelledByUser: false,
    controller: null,
    suspendPromise: null,
    storageBackend: usePersisted ? 'opfs' : null,
    opfsFileName: usePersisted ? persisted!.opfsFileName : undefined,
    chunks: [],
    receivedBytes: usePersisted ? persisted!.committedBytes : 0,
    committedBytes: usePersisted ? persisted!.committedBytes : 0,
    expectedTotalBytes: (usePersisted && persisted!.expectedTotalBytes > 0) ? persisted!.expectedTotalBytes : (video.fileSizeBytes || 0),
    mimeType: (usePersisted && persisted!.mimeType) ? persisted!.mimeType : 'video/mp4',
    etag: usePersisted ? persisted!.etag : null,
    lastModified: usePersisted ? persisted!.lastModified : null,
    effectiveStreamUrl: usePersisted ? persisted!.effectiveStreamUrl : undefined,
    quality: chosenQuality,
    noProgressRetries: options?.manual ? 0 : (usePersisted ? (persisted!.noProgressRetries ?? 0) : 0),
    lastPercent: usePersisted && persisted!.expectedTotalBytes > 0
      ? Math.min(99, Math.round((persisted!.committedBytes * 100) / persisted!.expectedTotalBytes))
      : 0,
    onProgress,
    waiters: [],
  };
  videoTasks.set(video.id, task);
  return new Promise<void>((resolve, reject) => {
    task.waiters.push({ resolve, reject });
    if (qualityMismatchWithPersisted && persisted?.opfsFileName) {
      void deleteOpfsFileQuietly(persisted.opfsFileName)
        .then(() => clearPersistedPausedOpfsTask(video.id))
        .finally(() => void runVideoTaskLoop(task));
    } else {
      void runVideoTaskLoop(task);
    }
  });
}

let resumeInFlight: Promise<number> | null = null;
let resumeCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
let offlineAutoResumeCleanup: (() => void) | null = null;

function scheduleCoalescedResume(): void {
  if (resumeCoalesceTimer !== null) {
    clearTimeout(resumeCoalesceTimer);
  }
  resumeCoalesceTimer = setTimeout(() => {
    resumeCoalesceTimer = null;
    void reacquireWakeLockIfHeld();
    void resumeSystemPausedOfflineVideos();
  }, RESUME_COALESCE_MS);
}

export function resumeSystemPausedOfflineVideos(): Promise<number> {
  if (resumeInFlight) {
    return resumeInFlight;
  }
  const run = (async (): Promise<number> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 0;
    }
    let resumed = 0;
    const handledIds = new Set<string>();

    for (const task of videoTasks.values()) {
      if (
        task.status === 'paused' &&
        !task.running &&
        !task.pausedByUser &&
        !task.cancelledByUser &&
        task.committedBytes > 0 &&
        task.noProgressRetries < MAX_NO_PROGRESS_RETRIES
      ) {
        handledIds.add(task.video.id);
        resumed += 1;
        // Auto-resume preserves noProgressRetries (resets only when committedBytes advances).
        resumeOfflineVideoSave(task.video.id, { manual: false });
      }
    }

    const persisted = readPersistedPausedOpfsTasks();
    const rawEntries = Object.values(persisted).filter(
      (entry) =>
        entry &&
        entry.id &&
        entry.video &&
        entry.opfsFileName &&
        entry.pausedByUser !== true &&
        (entry.noProgressRetries ?? 0) < MAX_NO_PROGRESS_RETRIES &&
        !handledIds.has(entry.id),
    );

    if (rawEntries.length > 0) {
      let existingIds = new Set<string>();
      try {
        existingIds = await listOfflineVideoIds();
      } catch {
        existingIds = new Set<string>();
      }

      for (const rawEntry of rawEntries) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          break;
        }
        if (existingIds.has(rawEntry.id)) {
          clearPersistedPausedOpfsTask(rawEntry.id);
          continue;
        }
        const entry = await reconcileLegacyPersistedTask(rawEntry);
        if (!entry || entry.committedBytes <= 0) {
          continue;
        }
        const live = videoTasks.get(entry.id);
        if (live && (live.running || live.cancelledByUser || live.pausedByUser)) {
          continue;
        }
        resumed += 1;
        void saveVideoOffline(entry.video, undefined, {
          quality: entry.quality,
          manual: false,
        }).catch(() => undefined);
      }
    }

    return resumed;
  })();

  resumeInFlight = run;
  void run.finally(() => {
    if (resumeInFlight === run) {
      resumeInFlight = null;
    }
  });
  return run;
}

export function initOfflineAutoResume(): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  if (offlineAutoResumeCleanup) {
    return offlineAutoResumeCleanup;
  }

  const onVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      void suspendActiveOpfsTasks();
    } else if (document.visibilityState === 'visible') {
      scheduleCoalescedResume();
    }
  };
  const onPageHide = () => {
    void suspendActiveOpfsTasks();
  };
  const onResumeTrigger = () => {
    scheduleCoalescedResume();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onResumeTrigger);
  window.addEventListener('focus', onResumeTrigger);
  window.addEventListener('online', onResumeTrigger);

  const cleanup = () => {
    if (resumeCoalesceTimer !== null) {
      clearTimeout(resumeCoalesceTimer);
      resumeCoalesceTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onResumeTrigger);
    window.removeEventListener('focus', onResumeTrigger);
    window.removeEventListener('online', onResumeTrigger);
    if (offlineAutoResumeCleanup === cleanup) {
      offlineAutoResumeCleanup = null;
    }
  };
  offlineAutoResumeCleanup = cleanup;

  if (
    (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  ) {
    scheduleCoalescedResume();
  }

  return cleanup;
}

export async function hydrateOfflineVideosAsVideoItems(): Promise<{
  items: VideoItem[];
  revokeAll: () => void;
}> {
  const records = await listOfflineVideos();
  const createdUrls: string[] = [];
  const items: VideoItem[] = [];
  const defaultFolder = getActivityLanguage() === 'en-US' ? 'General' : 'Geral';

  for (const record of records) {
    const blobs = await getOfflineVideoBlobs(record.id);
    const mediaBlob = blobs?.video;
    if (!mediaBlob || mediaBlob.size === 0) continue;

    const videoUrl = URL.createObjectURL(mediaBlob);
    createdUrls.push(videoUrl);

    let thumbUrl = '';
    if (blobs?.thumbnail && blobs.thumbnail.size > 0) {
      thumbUrl = URL.createObjectURL(blobs.thumbnail);
      createdUrls.push(thumbUrl);
    }

    items.push({
      id: record.id,
      title: record.title,
      filename: record.filename,
      folder: record.folder || defaultFolder,
      fileSizeBytes: record.totalBytes || record.fileSizeBytes,
      format: record.format || 'MP4',
      isFavorite: record.isFavorite,
      createdAt: record.createdAt || record.savedAt,
      updatedAt: record.updatedAt || record.savedAt,
      relPath: '',
      storageLocation: 'local',
      sourceOrigin: 'pc',
      streamUrl: videoUrl,
      downloadUrl: videoUrl,
      thumbnailUrl: thumbUrl,
      width: record.width || 0,
      height: record.height || 0,
      fps: record.fps || 0,
      durationSeconds: record.durationSeconds || 0,
      contentSafety: {
        isNsfw: Boolean(record.isNsfw),
        override: 'auto',
        reason: 'offline_record',
        source: 'offline_record',
      },
    });
  }

  return {
    items,
    revokeAll: () => {
      for (const u of createdUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore already revoked URLs.
        }
      }
    },
  };
}

export async function updateOfflineVideoSafety(id: string, isNsfw: boolean): Promise<boolean> {
  const key = String(id || '').trim();
  if (!key || typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  let changed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['videos'], 'readwrite');
      const store = tx.objectStore('videos');
      const req = store.get(key);
      req.onerror = () => reject(req.error ?? new Error('video_read_failed'));
      req.onsuccess = () => {
        const existing = req.result as OfflineVideoRecord | undefined;
        if (!existing) return;
        const nextIsNsfw = Boolean(isNsfw);
        if (Boolean(existing.isNsfw) === nextIsNsfw) return;
        const putReq = store.put({ ...existing, isNsfw: nextIsNsfw });
        putReq.onerror = () => reject(putReq.error ?? new Error('video_put_failed'));
        changed = true;
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('video_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('video_transaction_aborted'));
    });
  } finally {
    db.close();
  }
  if (changed) {
    emitChanged();
  }
  return changed;
}

export async function updateOfflineVideosSafetyBatch(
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
      const tx = db.transaction(['videos'], 'readwrite');
      const store = tx.objectStore('videos');
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err || 'video_batch_failed')));
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      tx.onerror = () => fail(tx.error ?? new Error('video_transaction_error'));
      tx.onabort = () => fail(tx.error ?? new Error('video_transaction_aborted'));
      for (const key of keys) {
        const req = store.get(key);
        req.onerror = () => fail(req.error ?? new Error('video_read_failed'));
        req.onsuccess = () => {
          const existing = req.result as OfflineVideoRecord | undefined;
          if (!existing) return;
          if (Boolean(existing.isNsfw) === nextIsNsfw) return;
          const putReq = store.put({ ...existing, isNsfw: nextIsNsfw });
          putReq.onerror = () => fail(putReq.error ?? new Error('video_put_failed'));
          changedCount++;
        };
      }
    });
  } finally {
    db.close();
  }
  if (changedCount > 0) {
    emitChanged();
  }
  return changedCount;
}

export async function reconcileOfflineVideoSafety(
  resolveIsNsfw: (id: string) => boolean | undefined,
): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  const db = await openDb();
  let changedCount = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['videos'], 'readwrite');
      const store = tx.objectStore('videos');
      const req = store.getAll();
      req.onerror = () => reject(req.error ?? new Error('video_read_failed'));
      req.onsuccess = () => {
        const rows = (req.result as OfflineVideoRecord[] | undefined) || [];
        for (const existing of rows) {
          const resolved = resolveIsNsfw(existing.id);
          if (typeof resolved !== 'boolean') continue;
          if (Boolean(existing.isNsfw) === resolved) continue;
          const putReq = store.put({ ...existing, isNsfw: resolved });
          putReq.onerror = () => reject(putReq.error ?? new Error('video_put_failed'));
          changedCount++;
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('video_transaction_error'));
      tx.onabort = () => reject(tx.error ?? new Error('video_transaction_aborted'));
    });
  } finally {
    db.close();
  }
  if (changedCount > 0) {
    emitChanged();
  }
  return changedCount;
}
