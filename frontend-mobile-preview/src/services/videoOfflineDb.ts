import type { VideoItem } from '../types';
import { resolveApiUrl } from './apiBase';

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

async function getOpfsVideosDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined') return null;
  const storage = navigator.storage as (StorageManager & {
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  }) | undefined;
  if (!storage || typeof storage.getDirectory !== 'function') {
    return null;
  }
  try {
    const root = await storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_VIDEOS_DIR, { create: true });
    // Probe createWritable support on FileSystemFileHandle prototype before claiming OPFS write support.
    if (
      typeof FileSystemFileHandle !== 'undefined' &&
      typeof FileSystemFileHandle.prototype.createWritable !== 'function'
    ) {
      return null;
    }
    return dir;
  } catch {
    return null;
  }
}

async function deleteOpfsFileQuietly(fileName?: string): Promise<void> {
  if (!fileName) return;
  try {
    const dir = await getOpfsVideosDir();
    if (!dir) return;
    await dir.removeEntry(fileName);
  } catch {
    // File may not exist or OPFS may be unavailable.
  }
}

async function readOpfsVideoFile(fileName: string, mimeType: string): Promise<Blob | undefined> {
  try {
    const dir = await getOpfsVideosDir();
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
  update: (videos: IDBObjectStore, blobs: IDBObjectStore) => void,
): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['videos', 'blobs'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('video_transaction_aborted'));
      tx.onerror = () => reject(tx.error ?? new Error('video_transaction_error'));
      try {
        update(tx.objectStore('videos'), tx.objectStore('blobs'));
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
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
  return readStore('blobs', (store) => store.get(id));
}

export async function removeOfflineVideo(id: string): Promise<void> {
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

const inFlightSaves = new Map<string, Promise<void>>();

async function streamResponseToOpfs(
  response: Response,
  opfsDir: FileSystemDirectoryHandle,
  fileName: string,
  expectedTotal: number,
  onProgress?: (percent: number) => void,
): Promise<number> {
  const fileHandle = await opfsDir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  let received = 0;
  let lastPct = -1;
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await writable.write(value);
          received += value.byteLength;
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
      const blob = await response.blob();
      if (blob.size > 0) {
        await writable.write(blob);
        received = blob.size;
      }
    }
    if (received === 0) {
      throw new Error('video_empty_response');
    }
    await writable.close();
    return received;
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      // Ignore abort failure.
    }
    await deleteOpfsFileQuietly(fileName);
    throw error;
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

export function saveVideoOffline(
  video: VideoItem,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const existing = inFlightSaves.get(video.id);
  if (existing) return existing;

  const task = (async () => {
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

    const rawSource =
      video.downloadUrl ||
      video.streamUrl ||
      `/api/videos/${encodeURIComponent(video.id)}/stream`;
    const resolvedSource = resolveApiUrl(rawSource);

    const response = await fetch(resolvedSource, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`video_download_http_${response.status}`);
    }

    const mimeType =
      (response.headers.get('Content-Type') || 'video/mp4').split(';')[0].trim() || 'video/mp4';
    const contentLengthHeader = response.headers.get('Content-Length');
    const expectedTotal = contentLengthHeader ? Number(contentLengthHeader) : (video.fileSizeBytes || 0);
    await checkAvailableStorage(expectedTotal);

    let storageBackend: 'opfs' | 'idb' = 'idb';
    let opfsFileName: string | undefined;
    let totalBytes = 0;
    let videoBlob: Blob | undefined;

    const opfsDir = await getOpfsVideosDir();
    if (opfsDir) {
      const candidateFileName = safeOpfsFileName(video.id);
      try {
        totalBytes = await streamResponseToOpfs(
          response,
          opfsDir,
          candidateFileName,
          expectedTotal,
          onProgress,
        );
        storageBackend = 'opfs';
        opfsFileName = candidateFileName;
      } catch (err) {
        // If body was not consumed (e.g. createWritable threw before reading), fall back to IndexedDB.
        if (!response.bodyUsed) {
          storageBackend = 'idb';
        } else {
          throw err;
        }
      }
    }

    if (storageBackend === 'idb') {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks: BlobPart[] = [];
        let received = 0;
        let lastPct = -1;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            if (expectedTotal > 0 && onProgress) {
              const pct = Math.min(99, Math.round((received * 100) / expectedTotal));
              if (pct !== lastPct) {
                lastPct = pct;
                onProgress(pct);
              }
            }
          }
        }
        if (received === 0) throw new Error('video_empty_response');
        videoBlob = new Blob(chunks, { type: mimeType });
        totalBytes = videoBlob.size;
      } else {
        videoBlob = await response.blob();
        if (!videoBlob.size) throw new Error('video_empty_response');
        totalBytes = videoBlob.size;
      }
    }

    // Best-effort thumbnail download so offline cards look identical to online cards.
    let thumbnailBlob: Blob | undefined;
    if (video.thumbnailUrl && !video.thumbnailUrl.startsWith('blob:')) {
      try {
        const thumbRes = await fetch(resolveApiUrl(video.thumbnailUrl), { cache: 'force-cache' });
        if (thumbRes.ok) {
          const candidate = await thumbRes.blob();
          if (candidate.size > 0 && candidate.type.startsWith('image/')) {
            thumbnailBlob = candidate;
          }
        }
      } catch {
        // Video still saves cleanly without a thumbnail.
      }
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
      mimeType,
      hasThumbnail: Boolean(thumbnailBlob),
      storageBackend,
      opfsFileName,
    };

    try {
      await writeAtomic((videos, blobs) => {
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

    onProgress?.(100);
    emitChanged();
  })().finally(() => {
    inFlightSaves.delete(video.id);
  });

  inFlightSaves.set(video.id, task);
  return task;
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
