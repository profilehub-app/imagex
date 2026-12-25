import type { VideoItem } from '../types';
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

interface OfflineVideoBlobs {
  video?: Blob;
  thumbnail?: Blob;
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
    request.onsuccess = () => resolve(request.result);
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

async function writeAtomic(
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
  const [record, blobs] = await Promise.all([
    readStore<OfflineVideoRecord | undefined>('videos', (store) => store.get(id)).catch(() => undefined),
    readStore<OfflineVideoBlobs | undefined>('blobs', (store) => store.get(id)).catch(() => undefined),
  ]);
  let video = blobs?.video;
  if ((!video || video.size === 0) && record?.storageBackend === 'opfs' && record.opfsFileName) {
    video = await readOpfsVideoFile(record.opfsFileName, record.mimeType || 'video/mp4');
  }
  if (!video && !blobs?.thumbnail) return undefined;
  return {
    ...(blobs || {}),
    video,
    thumbnail: blobs?.thumbnail,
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

const STREAM_CHUNK_TIMEOUT_MS = 30_000;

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
  const updateProgress = (pct: number) => {
    task.lastPercent = pct;
    pushVideoTaskActivity(task, isEn ? 'Saving video offline' : 'Salvando vídeo offline');
    task.onProgress?.(pct);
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
    const rawSource =
      video.streamUrl ||
      `/api/videos/${encodeURIComponent(video.id)}/stream`;
    const resolvedSource = resolveApiUrl(rawSource);

    let resumeAt = task.receivedBytes > 0 ? task.receivedBytes : 0;
    let skipDownload = false;

    const requestHeaders: Record<string, string> = {};
    if (resumeAt > 0) {
      requestHeaders.Range = `bytes=${resumeAt}-`;
      if (task.etag) {
        requestHeaders['If-Range'] = task.etag;
      } else if (task.lastModified) {
        requestHeaders['If-Range'] = task.lastModified;
      }
    }

    let response = await fetch(resolvedSource, {
      cache: 'no-store',
      credentials: videoRequestCredentials(),
      headers: Object.keys(requestHeaders).length > 0 ? requestHeaders : undefined,
      signal: abortController.signal,
    });

    if (resumeAt > 0 && response.status === 416) {
      const starTotal = parseContentRangeTotalStar(response.headers.get('Content-Range'));
      await response.body?.cancel?.().catch(() => undefined);
      if (starTotal !== null && resumeAt === starTotal) {
        skipDownload = true;
      } else {
        await resetPartialVideoState(task);
        resumeAt = 0;
        response = await fetch(resolvedSource, {
          cache: 'no-store',
          credentials: videoRequestCredentials(),
          signal: abortController.signal,
        });
      }
    }

    if (!skipDownload && !response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`video_download_http_${response.status}`);
    }

    if (!skipDownload) {
      const rawCt = (response.headers.get('Content-Type') || '').toLowerCase();
      // Never save an HLS text playlist (.m3u8), HTML error page, or JSON response as an offline video!
      if (
        rawCt.includes('mpegurl') ||
        rawCt.includes('text/html') ||
        rawCt.includes('application/json') ||
        rawCt.includes('text/plain')
      ) {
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
      hasThumbnail: Boolean(thumbnailBlob),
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
          if (thumbnailBlob) {
            blobs.put({ thumbnail: thumbnailBlob }, video.id);
          } else {
            blobs.delete(video.id);
          }
        } else if (videoBlob) {
          blobs.put(
            thumbnailBlob ? { video: videoBlob, thumbnail: thumbnailBlob } : { video: videoBlob },
            video.id,
          );
        }
      });
    } catch (err) {
      if (opfsFileName) {
        await deleteOpfsFileQuietly(opfsFileName);
      }
      throw err;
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
    const isFatalHttp = /video_download_http_(401|403|404|410)/.test(errMsg);
    const isWorkerCrash = Boolean((err as { opfsWorkerFailed?: boolean })?.opfsWorkerFailed);
    const shouldPreservePartial = !aborted && !isQuota && !isFatalHttp && !isWorkerCrash && task.receivedBytes > 0;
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
      const msg = isQuota
        ? (isEn ? 'Storage is full on this device.' : 'Espaço insuficiente neste aparelho.')
        : (isEn ? 'Could not save video offline.' : 'Não foi possível salvar o vídeo offline.');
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
): Promise<void> {
  const existing = videoTasks.get(video.id);
  if (existing && (existing.running || existing.status === 'paused')) {
    if (onProgress) existing.onProgress = onProgress;
    return new Promise<void>((resolve, reject) => {
      existing.waiters.push({ resolve, reject });
      if (existing.status === 'paused' && !existing.running) {
        void runVideoTaskLoop(existing);
      }
    });
  }

  const persisted = readPersistedPausedOpfsTasks()[video.id];
  const hasPersistedOpfs = Boolean(persisted?.opfsFileName && persisted.receivedBytes > 0);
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
