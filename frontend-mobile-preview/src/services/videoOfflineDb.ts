import type { VideoItem } from '../types';
import { resolveApiUrl } from './apiBase';

export const VIDEO_OFFLINE_DB_NAME = 'imagex-offline-videos';
export const VIDEO_OFFLINE_CHANGED_EVENT = 'imagex:video-offline-changed';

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
}

interface OfflineVideoBlobs {
  video: Blob;
  thumbnail?: Blob;
}

function emitChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(VIDEO_OFFLINE_CHANGED_EVENT));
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
  await writeAtomic((videos, blobs) => {
    videos.delete(id);
    blobs.delete(id);
  });
  emitChanged();
}

const inFlightSaves = new Map<string, Promise<void>>();

export function saveVideoOffline(
  video: VideoItem,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const existing = inFlightSaves.get(video.id);
  if (existing) return existing;

  const task = (async () => {
    void navigator.storage?.persist?.().catch(() => false);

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

    let videoBlob: Blob;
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
    } else {
      videoBlob = await response.blob();
      if (!videoBlob.size) throw new Error('video_empty_response');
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
      fileSizeBytes: video.fileSizeBytes || videoBlob.size,
      format: video.format || 'MP4',
      isFavorite: Boolean(video.isFavorite),
      createdAt: video.createdAt || new Date().toISOString(),
      updatedAt: video.updatedAt,
      width: video.width,
      height: video.height,
      fps: video.fps,
      durationSeconds: video.durationSeconds,
      savedAt: new Date().toISOString(),
      totalBytes: videoBlob.size,
      mimeType,
      hasThumbnail: Boolean(thumbnailBlob),
    };

    await writeAtomic((videos, blobs) => {
      videos.put(record);
      blobs.put(
        thumbnailBlob ? { video: videoBlob, thumbnail: thumbnailBlob } : { video: videoBlob },
        video.id,
      );
    });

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
    if (!blobs?.video || blobs.video.size === 0) continue;
    const videoUrl = URL.createObjectURL(blobs.video);
    createdUrls.push(videoUrl);

    let thumbUrl = '';
    if (blobs.thumbnail && blobs.thumbnail.size > 0) {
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
