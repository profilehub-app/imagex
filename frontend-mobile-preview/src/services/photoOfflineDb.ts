import type { Album, ImageItem } from '../types';
import { isAndroidEmbeddedApp, resolveApiUrl } from './apiBase';

export const OFFLINE_PHOTOS_CHANGED_EVENT = 'imagex:photo-offline-changed';

export type OfflinePhotoSavePhase = 'manifest' | 'downloading' | 'verifying' | 'saving';

export interface OfflinePhotoProgress {
  phase: OfflinePhotoSavePhase;
  saved: number;
  total: number;
  bytesLoaded: number;
  percent: number;
}

export interface OfflinePhotoSaveResult {
  total: number;
  bytesLoaded: number;
  isNsfw: boolean;
}

export class OfflinePhotoSaveError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly detail?: string;

  constructor(code: string, options?: { status?: number; detail?: string; message?: string }) {
    super(options?.message || code);
    this.name = 'OfflinePhotoSaveError';
    this.code = code;
    this.status = options?.status;
    this.detail = options?.detail;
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

export type OfflinePhotoAlbum = PhotoManifest & { cover: PhotoBytes };

export interface OfflinePhotoAlbumSummary {
  id: string;
  title: string;
  photoCount: number;
  totalBytes: number;
  isNsfw: boolean;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('imagex-offline-photos', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('albums', { keyPath: 'id' });
      request.result.createObjectStore('originals');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('photo_database_blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}

async function read<T>(store: string, query: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = query(db.transaction(store).objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

async function write(update: (albums: IDBObjectStore, originals: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['albums', 'originals'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      try { update(tx.objectStore('albums'), tx.objectStore('originals')); }
      catch (error) { tx.abort(); reject(error); }
    });
  } finally {
    db.close();
  }
}

export function listOfflinePhotoAlbums(): Promise<OfflinePhotoAlbum[]> {
  return read('albums', store => store.getAll());
}

export async function listOfflinePhotoAlbumIds(): Promise<Set<string>> {
  const items = await listOfflinePhotoAlbums();
  return new Set(items.map(item => item.id));
}

export function readOfflinePhoto(id: string, index: number): Promise<PhotoBytes | undefined> {
  return read('originals', store => store.get(id)).then((items) => (items as PhotoBytes[] | undefined)?.[index]);
}

export async function readOfflineAlbumPhotos(id: string): Promise<PhotoBytes[] | undefined> {
  return read('originals', store => store.get(id));
}

export async function removeOfflinePhotoAlbum(id: string): Promise<void> {
  await write((albums, originals) => { albums.delete(id); originals.delete(id); });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
}

export function photoObjectUrl(photo: PhotoBytes): string {
  return URL.createObjectURL(new Blob([photo.bytes], { type: photo.type }));
}

export async function getOfflinePhotoAlbumSummary(id: string): Promise<OfflinePhotoAlbumSummary | null> {
  const items = await listOfflinePhotoAlbums();
  const manifest = items.find(item => item.id === id);
  if (!manifest) return null;
  const originals = await readOfflineAlbumPhotos(id);
  const totalBytes = Array.isArray(originals)
    ? originals.reduce((sum, p) => sum + (p?.bytes?.byteLength || 0), 0)
    : (manifest.cover?.bytes?.byteLength || 0);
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
    const albums: Album[] = items.map(item => {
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
        totalSizeBytes: item.cover.bytes.byteLength,
        createdAt: '',
        updatedAt: '',
        isFavorite: false,
        folder: 'Offline',
        mediaType: 'photo',
        images: [],
        tags: ['offline'],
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
  const items = await listOfflinePhotoAlbums();
  const manifest = items.find(item => item.id === id);
  if (!manifest) return null;
  const originals = (await readOfflineAlbumPhotos(id)) || [];
  if (!originals.length) return null;

  const createdUrls: string[] = [];
  const images: ImageItem[] = manifest.photos.map((photo, index) => {
    const bytes = originals[index] || manifest.cover;
    const url = photoObjectUrl(bytes);
    createdUrls.push(url);
    const rawExt = (bytes.type.split('/')[1] || 'jpeg').toLowerCase();
    const safeFormat: ImageItem['format'] =
      rawExt === 'png' || rawExt === 'webp' || rawExt === 'avif' || rawExt === 'apng' || rawExt === 'gif'
        ? rawExt
        : 'jpeg';
    return {
      id: photo.id,
      title: photo.title || `#${index + 1}`,
      thumbnailUrl: url,
      previewUrl: url,
      originalUrl: url,
      rawThumbnailUrl: url,
      rawOriginalUrl: url,
      width: 0,
      height: 0,
      fileSizeBytes: bytes.bytes.byteLength,
      aspectRatio: '1:1',
      megapixels: 0,
      format: safeFormat,
      isResolvedOriginal: true,
      status: 'resolved',
      aestheticScore: 0,
      sharpnessScore: 0,
      colorPalette: [],
      tags: ['offline'],
      isFavorite: false,
      mediaType: 'image',
    };
  });
  const totalBytes = originals.reduce((sum, p) => sum + (p?.bytes?.byteLength || 0), 0);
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
      totalSizeBytes: totalBytes,
      createdAt: '',
      updatedAt: '',
      isFavorite: false,
      folder: 'Offline',
      mediaType: 'photo',
      images,
      tags: ['offline'],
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

const SUPPORTED_OFFLINE_IMAGE_MIME = /^image\/(jpe?g|png|webp|avif|bmp|tiff|gif|heic)$/i;
const OFFLINE_DOWNLOAD_CONCURRENCY = 3;

function requestCredentials(): RequestCredentials {
  return isAndroidEmbeddedApp() ? 'include' : 'same-origin';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Offline save aborted', 'AbortError');
  }
}

async function readErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const contentType = response.headers.get('Content-Type') || '';
    if (contentType.includes('application/json')) {
      const payload = await response.json();
      if (typeof payload?.detail === 'string' && payload.detail.trim()) return payload.detail.trim();
      if (typeof payload?.detail?.code === 'string') return payload.detail.code;
      if (typeof payload?.error === 'string' && payload.error.trim()) return payload.error.trim();
      if (typeof payload?.code === 'string' && payload.code.trim()) return payload.code.trim();
    }
    const text = (await response.text()).trim();
    return text ? text.slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

async function verifyDecodedImage(photo: PhotoBytes, signal?: AbortSignal): Promise<void> {
  const url = photoObjectUrl(photo);
  try {
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
      if (image.naturalWidth > 0 && image.naturalHeight > 0) return;
    } catch {
      // Fallback for iOS Safari / WebView where decode() can reject valid progressive/detached images.
    }
    throwIfAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const loader = new Image();
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new OfflinePhotoSaveError('decode_failed'));
      }, 10000);
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => finish(new DOMException('Offline save aborted', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      loader.onload = () => {
        if (loader.naturalWidth > 0 && loader.naturalHeight > 0) finish();
        else finish(new OfflinePhotoSaveError('decode_failed'));
      };
      loader.onerror = () => finish(new OfflinePhotoSaveError('decode_failed'));
      loader.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fetchOriginal(path: string, signal?: AbortSignal): Promise<PhotoBytes> {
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
  const type = (response.headers.get('Content-Type')?.split(';')[0] || '').trim().toLowerCase();
  if (response.status !== 200) {
    const detail = await readErrorDetail(response);
    if (response.status === 403 && detail && /safe|nsfw/i.test(detail)) {
      throw new OfflinePhotoSaveError('safe_mode_blocked', { status: response.status, detail });
    }
    if (response.status === 409 || detail === 'offline_photo_manifest_changed') {
      throw new OfflinePhotoSaveError('manifest_changed', { status: response.status, detail });
    }
    throw new OfflinePhotoSaveError(`photo_response_${response.status}`, { status: response.status, detail });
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
  await verifyDecodedImage({ bytes, type: normalizedType }, signal);
  return { bytes, type: normalizedType };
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
      if (manifest.id !== id || typeof manifest.title !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.revision)
        || !Array.isArray(manifest.photos) || !manifest.photos.length
        || !Number.isInteger(manifest.coverIndex) || !manifest.photos[manifest.coverIndex]
        || manifest.photos.some(photo => !/^[a-f0-9]{64}$/.test(photo?.id))
        || new Set(manifest.photos.map(photo => photo.id)).size !== manifest.photos.length) {
        throw new OfflinePhotoSaveError('photo_manifest_invalid');
      }
      return manifest;
    };

    onProgress(0, 0, { phase: 'manifest', saved: 0, total: 0, bytesLoaded: 0, percent: 0 });
    const manifest = await loadManifest();
    const total = manifest.photos.length;
    const images: PhotoBytes[] = new Array(total);
    let saved = 0;
    let bytesLoaded = 0;
    let nextIndex = 0;
    let firstError: unknown = null;

    onProgress(0, total, { phase: 'downloading', saved: 0, total, bytesLoaded: 0, percent: 0 });

    const workerCount = Math.min(OFFLINE_DOWNLOAD_CONCURRENCY, total);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (firstError !== null || internalController.signal.aborted) return;
        const currentIndex = nextIndex++;
        if (currentIndex >= total) return;
        const photo = manifest.photos[currentIndex];
        try {
          const downloaded = await fetchOriginal(
            `${path}/${photo.id}?revision=${manifest.revision}`,
            internalController.signal,
          );
          images[currentIndex] = downloaded;
          saved += 1;
          bytesLoaded += downloaded.bytes.byteLength;
          onProgress(saved, total, {
            phase: 'downloading',
            saved,
            total,
            bytesLoaded,
            percent: Math.min(96, Math.round((saved / total) * 96)),
          });
        } catch (err) {
          if (firstError === null) {
            firstError = err;
            internalController.abort();
          }
          return;
        }
      }
    });

    await Promise.all(workers);
    if (firstError !== null) throw firstError;
    throwIfAborted(internalController.signal);

    onProgress(total, total, { phase: 'verifying', saved: total, total, bytesLoaded, percent: 97 });
    if ((await loadManifest()).revision !== manifest.revision) {
      throw new OfflinePhotoSaveError('manifest_changed');
    }

    onProgress(total, total, { phase: 'saving', saved: total, total, bytesLoaded, percent: 99 });
    await write((albums, originals) => {
      albums.put({ ...manifest, isNsfw: Boolean(manifest.isNsfw), cover: images[manifest.coverIndex] });
      originals.put(images, id);
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
    }
    onProgress(total, total, { phase: 'saving', saved: total, total, bytesLoaded, percent: 100 });
    return { total, bytesLoaded, isNsfw: Boolean(manifest.isNsfw) };
  })().finally(() => {
    callerSignal?.removeEventListener('abort', onCallerAbort);
    inFlight.delete(id);
  });

  if (!callerSignal) inFlight.set(id, save);
  return save;
}
