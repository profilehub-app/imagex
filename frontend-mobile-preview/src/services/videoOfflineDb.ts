import type { OfflineVideoQuality, VideoItem } from '../types';
import { isAndroidEmbeddedApp, resolveApiUrl } from './apiBase';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
} from './backgroundActivityStore';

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

async function readOpfsVideoFile(fileName: string, mimeType: string): Promise<Blob | undefined> {
  try {
    const dir = await getOpfsVideosDirHandle();
    if (!dir) return undefined;
    const handle = await dir.getFileHandle(fileName, { create: false });
    const file = await handle.getFile();
    if (!file || file.size === 0) return undefined;
    // Preserve MIME type on the disk-backed File slice without copying bytes into RAM.
    return file.type === mimeType ? file : file.slice(0, file.size, mimeType);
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
  expectedTotalBytes: number;
  mimeType: string;
  etag: string | null;
  lastModified: string | null;
  effectiveStreamUrl?: string;
  quality?: OfflineVideoQuality;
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
      out[key] = {
        ...(entry as PersistedPausedOpfsTask),
        // Legacy entries without pausedByUser default to false so interrupted downloads can auto-resume.
        pausedByUser: entry.pausedByUser === true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function persistPausedOpfsTask(task: VideoSaveTask, pausedByUserOverride?: boolean): void {
  if (typeof localStorage === 'undefined') return;
  if (task.storageBackend !== 'opfs' || !task.opfsFileName || task.receivedBytes <= 0) return;
  try {
    const all = readPersistedPausedOpfsTasks();
    all[task.video.id] = {
      id: task.video.id,
      video: task.video,
      opfsFileName: task.opfsFileName,
      receivedBytes: task.receivedBytes,
      expectedTotalBytes: task.expectedTotalBytes,
      mimeType: task.mimeType,
      etag: task.etag ?? null,
      lastModified: task.lastModified ?? null,
      effectiveStreamUrl: task.effectiveStreamUrl,
      quality: task.quality,
      savedAt: Date.now(),
      pausedByUser: pausedByUserOverride ?? task.pausedByUser,
    };
    localStorage.setItem(PAUSED_OPFS_TASKS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors for optional resume metadata.
  }
}

function persistActiveOpfsTasksForSuspension(): void {
  for (const task of videoTasks.values()) {
    if (
      task.running &&
      !task.cancelledByUser &&
      !task.pausedByUser &&
      task.storageBackend === 'opfs' &&
      task.opfsFileName &&
      task.receivedBytes > 0
    ) {
      persistPausedOpfsTask(task, false);
    }
  }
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
    const dir = (await getOpfsVideosDirHandle()) as (FileSystemDirectoryHandle & {
      keys?: () => AsyncIterableIterator<string>;
    }) | null;
    if (!dir || typeof dir.keys !== 'function') return 0;
    const records = await listOfflineVideos();
    const keep = new Set<string>();
    for (const r of records) {
      if (r.opfsFileName) keep.add(r.opfsFileName);
    }
    for (const t of videoTasks.values()) {
      if (t.opfsFileName && (t.running || t.status === 'paused' || t.status === 'running')) {
        keep.add(t.opfsFileName);
      }
    }
    const persisted = readPersistedPausedOpfsTasks();
    for (const p of Object.values(persisted)) {
      if (p?.opfsFileName) keep.add(p.opfsFileName);
    }
    let removed = 0;
    for await (const name of dir.keys()) {
      if (keep.has(name)) continue;
      if (!name.startsWith('vid_')) continue;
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
  cancelledByUser: boolean;
  pendingResume?: boolean;
  controller: AbortController | null;
  storageBackend: 'opfs' | 'idb' | null;
  opfsFileName?: string;
  chunks: BlobPart[];
  receivedBytes: number;
  expectedTotalBytes: number;
  mimeType: string;
  etag?: string | null;
  lastModified?: string | null;
  effectiveStreamUrl?: string;
  quality?: OfflineVideoQuality;
  lastPercent: number;
  onProgress?: (percent: number) => void;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

const videoTasks = new Map<string, VideoSaveTask>();
const saveEpochs = new Map<string, number>();
const WORKER_ABORT_TIMEOUT_MS = 2500;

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

async function streamResponseToOpfsViaWorker(
  response: Response,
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
  if (typeof Worker === 'undefined') {
    throw new Error('worker_unavailable');
  }
  const worker = new Worker(new URL('./videoOfflineOpfsWorker.ts', import.meta.url), {
    type: 'module',
  });
  let nextId = 1;
  let workerFailed = false;
  let terminated = false;
  const pending = new Map<number, {
    resolve: (data: { type: string; received?: number }) => void;
    reject: (err: Error) => void;
  }>();

  const rejectAll = (err: Error) => {
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const terminateWorker = () => {
    if (terminated) return;
    terminated = true;
    rejectAll(new Error('opfs_worker_terminated'));
    worker.terminate();
  };

  worker.onmessage = (event: MessageEvent<{ type: string; id: number; received?: number; message?: string }>) => {
    const msg = event.data;
    if (!msg) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.type === 'error') {
      entry.reject(new Error(msg.message || 'opfs_worker_error'));
    } else {
      entry.resolve(msg);
    }
  };
  worker.onerror = (event) => {
    workerFailed = true;
    const err = new Error(event?.message || 'opfs_worker_load_failed') as Error & { opfsWorkerFailed?: boolean };
    err.opfsWorkerFailed = true;
    rejectAll(err);
  };
  worker.onmessageerror = () => {
    workerFailed = true;
    const err = new Error('opfs_worker_message_error') as Error & { opfsWorkerFailed?: boolean };
    err.opfsWorkerFailed = true;
    rejectAll(err);
  };

  const send = (
    payload: Record<string, unknown>,
    transfer?: Transferable[],
    timeoutMs?: number,
  ) =>
    new Promise<{ type: string; received?: number }>((resolve, reject) => {
      if (workerFailed || terminated) {
        reject(new Error('opfs_worker_failed'));
        return;
      }
      const id = nextId++;
      let timer: number | undefined;
      const wrappedResolve = (data: { type: string; received?: number }) => {
        if (timer !== undefined) window.clearTimeout(timer);
        resolve(data);
      };
      const wrappedReject = (err: Error) => {
        if (timer !== undefined) window.clearTimeout(timer);
        reject(err);
      };
      pending.set(id, { resolve: wrappedResolve, reject: wrappedReject });
      if (timeoutMs && timeoutMs > 0 && typeof window !== 'undefined') {
        timer = window.setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error('opfs_worker_timeout'));
          }
        }, timeoutMs);
      }
      try {
        worker.postMessage({ ...payload, id }, transfer || []);
      } catch (err) {
        if (timer !== undefined) window.clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  let opened = false;
  let openAttempted = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let received = resumeAt;
  let paused = false;
  try {
    // Open SyncAccessHandle BEFORE touching response.body so failures fall back cleanly to IndexedDB.
    openAttempted = true;
    await send({ type: 'open', dirName: OPFS_VIDEOS_DIR, fileName, resumeAt });
    opened = true;

    let lastPct = expectedTotal > 0 ? Math.min(99, Math.round((received * 100) / expectedTotal)) : -1;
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
          const chunkLen = value.byteLength;
          const exactBuffer =
            value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
              ? value.buffer
              : value.slice().buffer;
          const ack = await send({ type: 'chunk', buffer: exactBuffer }, [exactBuffer]);
          received = ack.received ?? (received + chunkLen);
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
        const buffer = await blob.arrayBuffer();
        const ack = await send({ type: 'chunk', buffer }, [buffer]);
        received = ack.received ?? (received + blob.size);
        onBytes(received);
      }
    }

    if (!paused && received === 0) {
      throw new Error('video_empty_response');
    }
    const closed = await send({ type: 'close' });
    opened = false;
    return { received: closed.received ?? received, paused };
  } catch (err) {
    if (shouldPause() && opened && !workerFailed && !terminated) {
      try {
        const closed = await send({ type: 'close' }, undefined, WORKER_ABORT_TIMEOUT_MS);
        opened = false;
        return { received: closed.received ?? received, paused: true };
      } catch {
        // Fall through to abort + cleanup if flush failed.
      }
    }
    const isQuota = err instanceof DOMException && err.name === 'QuotaExceededError';
    const isAborted = Boolean(signal?.aborted) || (err as { name?: string })?.name === 'AbortError';
    const isWorkerCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
    const preservePartial = !isQuota && !isAborted && !isWorkerCrash && received > 0;
    if (preservePartial && opened && !workerFailed && !terminated) {
      try {
        await send({ type: 'close' }, undefined, WORKER_ABORT_TIMEOUT_MS);
        opened = false;
      } catch {
        // Best-effort flush; terminate below releases the lock so outer catch can resume or clean up.
      }
      terminateWorker();
      throw err;
    }
    if (opened && !workerFailed && !terminated) {
      try {
        await send({ type: 'abort' }, undefined, WORKER_ABORT_TIMEOUT_MS);
      } catch {
        // Best-effort abort; terminate below releases any SyncAccessHandle lock before delete.
      }
    }
    terminateWorker();
    if (openAttempted && !shouldPause() && !preservePartial) {
      await deleteOpfsFileQuietly(fileName);
    }
    throw err;
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // Ignore already released lock.
    }
    terminateWorker();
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
    onResume: task.status === 'paused' ? () => resumeOfflineVideoSave(videoId) : undefined,
    onCancel:
      task.status === 'running' || task.status === 'paused'
        ? () => cancelOfflineVideoSave(videoId)
        : undefined,
    onRetry:
      task.status === 'failed' || task.status === 'cancelled'
        ? () => {
            void saveVideoOffline(task.video);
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
  task.lastPercent = 0;
  task.storageBackend = null;
  task.etag = null;
  task.lastModified = null;
}

export function pauseOfflineVideoSave(videoId: string): void {
  const task = videoTasks.get(videoId);
  if (!task || !task.running) return;
  task.pausedByUser = true;
  task.pendingResume = false;
  task.status = 'paused';
  persistPausedOpfsTask(task, true);
  task.controller?.abort();
  const isEn = getActivityLanguage() === 'en-US';
  pushVideoTaskActivity(task, isEn ? 'Paused' : 'Pausado');
}

export function resumeOfflineVideoSave(videoId: string): void {
  const task = videoTasks.get(videoId);
  if (!task || task.status !== 'paused') return;
  if (task.running) {
    task.pendingResume = true;
    task.pausedByUser = false;
    task.status = 'running';
    return;
  }
  task.pausedByUser = false;
  task.pendingResume = false;
  void runVideoTaskLoop(task);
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
      let idleCount = 0;
      let reprepared = false;
      while (true) {
        if (init.signal?.aborted) {
          throw new DOMException('Save cancelled', 'AbortError');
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

async function runVideoTaskLoop(task: VideoSaveTask): Promise<void> {
  if (task.running) return;
  const video = task.video;
  const isEn = getActivityLanguage() === 'en-US';
  task.running = true;
  task.pausedByUser = false;
  task.cancelledByUser = false;
  task.status = 'running';
  const abortController = new AbortController();
  task.controller = abortController;
  const epoch = task.epoch;

  const isStaleOrCancelled = () =>
    task.cancelledByUser || (saveEpochs.get(video.id) ?? 0) !== epoch;
  const shouldPause = () => task.pausedByUser && !isStaleOrCancelled();
  const ensureNotCancelled = () => {
    if (isStaleOrCancelled() || (abortController.signal.aborted && !task.pausedByUser)) {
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

  pushVideoTaskActivity(
    task,
    task.receivedBytes > 0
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

    let resumeAt = task.receivedBytes > 0 ? task.receivedBytes : 0;
    let skipDownload = false;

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
          // Only consume the fallback budget if proactive resolve already routed to /offline-mp4;
          // if it returned /api/proxy-video-stream and that proxy auto-re-resolves to HLS (.m3u8),
          // reactive fallback MUST still run to remux it into MP4.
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

    const requestHeaders: Record<string, string> = {};
    if (resumeAt > 0) {
      requestHeaders.Range = `bytes=${resumeAt}-`;
      if (task.etag) {
        requestHeaders['If-Range'] = task.etag;
      } else if (task.lastModified) {
        requestHeaders['If-Range'] = task.lastModified;
      }
    }

    const initialFetch = await fetchWithOfflineRemuxProgress(
      resolvedSource,
      {
        cache: 'no-store',
        credentials: videoRequestCredentials(),
        headers: Object.keys(requestHeaders).length > 0 ? requestHeaders : undefined,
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
        const retry416 = await fetchWithOfflineRemuxProgress(
          resolvedSource,
          {
            cache: 'no-store',
            credentials: videoRequestCredentials(),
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
          const fbFetch = await fetchWithOfflineRemuxProgress(
            resolvedSource,
            {
              cache: 'no-store',
              credentials: videoRequestCredentials(),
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
        const responseEtag = response.headers.get('ETag');
        const etagMatches =
          !task.etag ||
          !responseEtag ||
          responseEtag === task.etag;
        const totalMatches =
          contentRange === null ||
          contentRange.total === null ||
          task.expectedTotalBytes <= 0 ||
          contentRange.total === task.expectedTotalBytes ||
          Boolean(task.etag && responseEtag && responseEtag === task.etag);
        const rangeValid =
          response.status === 206 &&
          contentRange !== null &&
          contentRange.start === resumeAt &&
          etagMatches &&
          totalMatches;
        if (!rangeValid) {
          // Server ignored Range or returned a mismatched slice — safely restart from byte 0.
          if (response.status === 200) {
            await resetPartialVideoState(task);
            resumeAt = 0;
          } else {
            await response.body?.cancel?.().catch(() => undefined);
            await resetPartialVideoState(task);
            resumeAt = 0;
            response = await fetch(resolvedSource, {
              cache: 'no-store',
              credentials: videoRequestCredentials(),
              signal: abortController.signal,
            });
            if (!response.ok) {
              await response.body?.cancel?.().catch(() => undefined);
              throw new Error(`video_download_http_${response.status}`);
            }
            const retryCt = (response.headers.get('Content-Type') || '').toLowerCase();
            if (
              retryCt.includes('mpegurl') ||
              retryCt.includes('text/html') ||
              retryCt.includes('application/json') ||
              retryCt.includes('text/plain')
            ) {
              await response.body?.cancel?.().catch(() => undefined);
              throw new Error(`video_download_invalid_content_type:${retryCt.split(';')[0] || 'unknown'}`);
            }
            // Re-parse headers from the fresh byte-0 response instead of stale discarded headers.
            mimeType = normalizeVideoMimeType(response.headers.get('Content-Type'), video, 'video/mp4');
            contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
            contentLengthHeader = response.headers.get('Content-Length');
            parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
          }
        } else if (!task.etag && responseEtag) {
          task.etag = responseEtag;
        }
      }

      task.mimeType = mimeType;
      if (resumeAt === 0) {
        task.etag = response.headers.get('ETag');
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

      if (task.storageBackend === null) {
        const opfsDir = await getOpfsVideosDirHandle();
        if (opfsDir) {
          const candidateFileName = safeOpfsFileName(video.id);
          if (supportsMainThreadOpfsWrite()) {
            try {
              task.storageBackend = 'opfs';
              task.opfsFileName = candidateFileName;
              const res = await streamResponseToOpfs(response, opfsDir, candidateFileName, expectedTotal, {
                resumeAt: 0,
                shouldPause,
                onBytes: (b) => {
                  task.receivedBytes = b;
                },
                onProgress: updateProgress,
                onBodyTouched: () => {
                  bodyTouched = true;
                },
                signal: abortController.signal,
              });
              task.receivedBytes = res.received;
              paused = res.paused;
            } catch (err) {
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
                const innerAlreadyDeleted =
                  (err instanceof DOMException && err.name === 'QuotaExceededError') ||
                  abortController.signal.aborted ||
                  (err as { name?: string })?.name === 'AbortError' ||
                  Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed) ||
                  task.receivedBytes === 0;
                if (innerAlreadyDeleted && !shouldPause()) {
                  task.opfsFileName = undefined;
                  task.storageBackend = null;
                }
                throw err;
              }
            }
          } else if (typeof Worker !== 'undefined') {
            try {
              task.storageBackend = 'opfs';
              task.opfsFileName = candidateFileName;
              const res = await streamResponseToOpfsViaWorker(response, candidateFileName, expectedTotal, {
                resumeAt: 0,
                shouldPause,
                onBytes: (b) => {
                  task.receivedBytes = b;
                },
                onProgress: updateProgress,
                onBodyTouched: () => {
                  bodyTouched = true;
                },
                signal: abortController.signal,
              });
              task.receivedBytes = res.received;
              paused = res.paused;
            } catch (err) {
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
                const innerAlreadyDeleted =
                  (err instanceof DOMException && err.name === 'QuotaExceededError') ||
                  abortController.signal.aborted ||
                  (err as { name?: string })?.name === 'AbortError' ||
                  Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed) ||
                  task.receivedBytes === 0;
                if (innerAlreadyDeleted && !shouldPause()) {
                  task.opfsFileName = undefined;
                  task.storageBackend = null;
                }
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
          throw new Error('opfs_unavailable_on_resume');
        }
        try {
          if (supportsMainThreadOpfsWrite()) {
            const res = await streamResponseToOpfs(response, opfsDir, task.opfsFileName, expectedTotal, {
              resumeAt,
              shouldPause,
              onBytes: (b) => {
                task.receivedBytes = b;
              },
              onProgress: updateProgress,
              onBodyTouched: () => {
                bodyTouched = true;
              },
              signal: abortController.signal,
            });
            task.receivedBytes = res.received;
            paused = res.paused;
          } else if (typeof Worker !== 'undefined') {
            const res = await streamResponseToOpfsViaWorker(response, task.opfsFileName, expectedTotal, {
              resumeAt,
              shouldPause,
              onBytes: (b) => {
                task.receivedBytes = b;
              },
              onProgress: updateProgress,
              onBodyTouched: () => {
                bodyTouched = true;
              },
              signal: abortController.signal,
            });
            task.receivedBytes = res.received;
            paused = res.paused;
          } else {
            throw new Error('opfs_unavailable_on_resume');
          }
        } catch (err) {
          const innerAlreadyDeleted =
            (err instanceof DOMException && err.name === 'QuotaExceededError') ||
            abortController.signal.aborted ||
            (err as { name?: string })?.name === 'AbortError' ||
            Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed) ||
            task.receivedBytes === 0;
          if (innerAlreadyDeleted && !shouldPause()) {
            task.opfsFileName = undefined;
            task.storageBackend = null;
          }
          throw err;
        }
      }

      if (task.storageBackend === 'idb') {
        ensureNotCancelled();
        if (shouldPause()) {
          paused = true;
        } else if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          let lastPct = expectedTotal > 0 ? Math.min(99, Math.round((task.receivedBytes * 100) / expectedTotal)) : -1;
          try {
            while (true) {
              if (shouldPause()) {
                paused = true;
                break;
              }
              ensureNotCancelled();
              let readRes: ReadableStreamReadResult<Uint8Array>;
              try {
                readRes = await reader.read();
              } catch (readErr) {
                if (shouldPause()) {
                  paused = true;
                  break;
                }
                throw readErr;
              }
              if (readRes.done) break;
              if (readRes.value && readRes.value.byteLength > 0) {
                task.chunks.push(readRes.value as Uint8Array<ArrayBuffer>);
                task.receivedBytes += readRes.value.byteLength;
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
        }
      }

      if (paused || shouldPause()) {
        if (task.receivedBytes === 0) {
          await resetPartialVideoState(task);
        }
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
        return;
      }
    }

    ensureNotCancelled();
    const storageBackend: 'opfs' | 'idb' = task.storageBackend === 'opfs' && task.opfsFileName ? 'opfs' : 'idb';
    const opfsFileName = storageBackend === 'opfs' ? task.opfsFileName : undefined;
    const videoBlob = storageBackend === 'idb' ? new Blob(task.chunks, { type: task.mimeType }) : undefined;
    // Guard against mislabeled HLS manifests / tiny HTML or JSON errors saved with video/mp4 Content-Type
    const finalSize = storageBackend === 'idb' ? (videoBlob?.size || 0) : task.receivedBytes;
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
    const totalBytes = storageBackend === 'idb' ? (videoBlob?.size || task.receivedBytes) : task.receivedBytes;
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
      storedVideo = {
        buffer: videoBuf,
        mimeType: task.mimeType,
      };
    }

    const record: OfflineVideoRecord = {
      id: video.id,
      title: video.title,
      filename: video.filename,
      folder: video.folder || 'Geral',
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
    task.expectedTotalBytes = totalBytes;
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
      return;
    }
    const aborted =
      task.cancelledByUser ||
      isStaleOrCancelled() ||
      (err as { name?: string })?.name === 'AbortError' ||
      abortController.signal.aborted;
    const isQuota = err instanceof DOMException && err.name === 'QuotaExceededError';
    const errMsg = err instanceof Error ? err.message : String(err || '');
    const isFatalHttp = /video_download_http_(401|403|404|410|470)|resolve_offline_http_(401|403|404|409|410)|source_unavailable|video_download_invalid_content_type|video_download_not_media_payload/.test(errMsg);
    const isStreamTimeout = /video_stream_timeout/i.test(errMsg);
    const isWorkerCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
    const shouldPreservePartial = !aborted && !isQuota && !isFatalHttp && !isWorkerCrash && task.receivedBytes > 0;
    if (shouldPreservePartial && isStreamTimeout && !task.pendingResume && !(task as VideoSaveTask & { _retriedTimeoutOnce?: boolean })._retriedTimeoutOnce) {
      (task as VideoSaveTask & { _retriedTimeoutOnce?: boolean })._retriedTimeoutOnce = true;
      task.pendingResume = true;
      task.status = 'running';
      persistPausedOpfsTask(task, false);
      return;
    }
    if (!shouldPreservePartial) {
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
    } else if (shouldPreservePartial) {
      const msg = isEn
        ? 'Connection interrupted · resumes automatically'
        : 'Conexão interrompida · retomada automática';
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
    }
    settleVideoWaiters(task, err);
  } finally {
    if (task.controller === abortController) {
      task.controller = null;
    }
    task.running = false;
    if (task.pendingResume && !task.cancelledByUser && !isStaleOrCancelled()) {
      task.pendingResume = false;
      void runVideoTaskLoop(task);
    }
  }
}

export function saveVideoOffline(
  video: VideoItem,
  onProgress?: (percent: number) => void,
  options?: { quality?: OfflineVideoQuality },
): Promise<void> {
  const existing = videoTasks.get(video.id);
  if (existing && (existing.running || existing.status === 'paused')) {
    if (onProgress) existing.onProgress = onProgress;
    if (options?.quality) existing.quality = normalizeOfflineVideoQuality(options.quality);
    return new Promise<void>((resolve, reject) => {
      existing.waiters.push({ resolve, reject });
      if (existing.status === 'paused' && !existing.running) {
        void runVideoTaskLoop(existing);
      }
    });
  }

  const persisted = readPersistedPausedOpfsTasks()[video.id];
  const hasPersistedOpfs = Boolean(persisted?.opfsFileName && persisted.receivedBytes > 0);
  const chosenQuality = options?.quality
    ? normalizeOfflineVideoQuality(options.quality)
    : (hasPersistedOpfs && persisted.quality
        ? normalizeOfflineVideoQuality(persisted.quality)
        : getDefaultOfflineVideoQuality());
  const epoch = saveEpochs.get(video.id) ?? 0;
  const task: VideoSaveTask = {
    video,
    epoch,
    running: false,
    status: 'running',
    pausedByUser: false,
    cancelledByUser: false,
    controller: null,
    storageBackend: hasPersistedOpfs ? 'opfs' : null,
    opfsFileName: hasPersistedOpfs ? persisted.opfsFileName : undefined,
    chunks: [],
    receivedBytes: hasPersistedOpfs ? persisted.receivedBytes : 0,
    expectedTotalBytes: (hasPersistedOpfs && persisted.expectedTotalBytes > 0) ? persisted.expectedTotalBytes : (video.fileSizeBytes || 0),
    mimeType: (hasPersistedOpfs && persisted.mimeType) ? persisted.mimeType : 'video/mp4',
    etag: hasPersistedOpfs ? persisted.etag : null,
    lastModified: hasPersistedOpfs ? persisted.lastModified : null,
    effectiveStreamUrl: hasPersistedOpfs ? persisted.effectiveStreamUrl : undefined,
    quality: chosenQuality,
    lastPercent: hasPersistedOpfs && persisted.expectedTotalBytes > 0
      ? Math.min(99, Math.round((persisted.receivedBytes * 100) / persisted.expectedTotalBytes))
      : 0,
    onProgress,
    waiters: [],
  };
  videoTasks.set(video.id, task);
  return new Promise<void>((resolve, reject) => {
    task.waiters.push({ resolve, reject });
    void runVideoTaskLoop(task);
  });
}

let resumeSystemPausedPromise: Promise<number> | null = null;
let offlineAutoResumeCleanup: (() => void) | null = null;

export function resumeSystemPausedOfflineVideos(): Promise<number> {
  if (resumeSystemPausedPromise) {
    return resumeSystemPausedPromise;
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
        task.receivedBytes > 0
      ) {
        handledIds.add(task.video.id);
        resumed += 1;
        resumeOfflineVideoSave(task.video.id);
      }
    }

    const persisted = readPersistedPausedOpfsTasks();
    const persistedEntries = Object.values(persisted).filter(
      (entry) =>
        entry &&
        entry.id &&
        entry.video &&
        entry.opfsFileName &&
        entry.receivedBytes > 0 &&
        entry.pausedByUser !== true &&
        !handledIds.has(entry.id),
    );

    if (persistedEntries.length > 0) {
      let existingIds = new Set<string>();
      try {
        existingIds = await listOfflineVideoIds();
      } catch {
        existingIds = new Set<string>();
      }

      for (const entry of persistedEntries) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          break;
        }
        if (existingIds.has(entry.id)) {
          clearPersistedPausedOpfsTask(entry.id);
          continue;
        }
        const live = videoTasks.get(entry.id);
        if (live && (live.running || live.cancelledByUser || live.pausedByUser)) {
          continue;
        }
        resumed += 1;
        void saveVideoOffline(entry.video).catch(() => undefined);
      }
    }

    return resumed;
  })();

  resumeSystemPausedPromise = run;
  void run.finally(() => {
    if (resumeSystemPausedPromise === run) {
      resumeSystemPausedPromise = null;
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
      persistActiveOpfsTasksForSuspension();
    } else if (document.visibilityState === 'visible') {
      void resumeSystemPausedOfflineVideos();
    }
  };
  const onPageHide = () => {
    persistActiveOpfsTasksForSuspension();
  };
  const onResumeTrigger = () => {
    void resumeSystemPausedOfflineVideos();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onResumeTrigger);
  window.addEventListener('focus', onResumeTrigger);
  window.addEventListener('online', onResumeTrigger);

  const cleanup = () => {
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
    void resumeSystemPausedOfflineVideos();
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

  for (const record of records) {
    const blobs = await getOfflineVideoBlobs(record.id);
    let mediaBlob: Blob | undefined;

    if (record.storageBackend === 'opfs' && record.opfsFileName) {
      mediaBlob = await readOpfsVideoFile(record.opfsFileName, record.mimeType || 'video/mp4');
    }
    if (!mediaBlob && blobs?.video && blobs.video.size > 0) {
      mediaBlob = blobs.video;
    }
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
      folder: record.folder || 'Geral',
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
