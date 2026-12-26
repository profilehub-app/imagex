import type { Album, ImageItem } from '../types';
import { isAndroidEmbeddedApp, resolveApiUrl } from './apiBase';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
  type BackgroundActivityStatus,
} from './backgroundActivityStore';
import { isSafeModeLocked } from './safeModeRuntime';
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

export type OfflinePhotoAlbum = PhotoManifest & { cover: PhotoBytes; totalBytes?: number };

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
        // Closed unexpectedly by iOS WebKit; next openDb() opens a fresh connection.
      };
      resolve(db);
    };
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

async function write(update: (albums: IDBObjectStore, originals: IDBObjectStore, tx: IDBTransaction) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['albums', 'originals'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('photo_transaction_aborted'));
      try { update(tx.objectStore('albums'), tx.objectStore('originals'), tx); }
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

export async function updateOfflinePhotoAlbumSafety(id: string, isNsfw: boolean): Promise<boolean> {
  const key = String(id || '').trim();
  if (!key || typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  let changed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['albums'], 'readwrite');
      const store = tx.objectStore('albums');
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
  } finally {
    db.close();
  }
  if (changed && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
  }
  return changed;
}

export async function reconcileOfflinePhotoAlbumSafety(
  resolveIsNsfw: (id: string) => boolean | undefined,
): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  const db = await openDb();
  let changedCount = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['albums'], 'readwrite');
      const store = tx.objectStore('albums');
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
  } finally {
    db.close();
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
      isAnimated: safeFormat === 'gif',
      isResolvedOriginal: true,
      status: 'resolved',
      aestheticScore: 0,
      sharpnessScore: 0,
      colorPalette: [],
      tags: [],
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

const SUPPORTED_OFFLINE_IMAGE_MIME = /^image\/(jpe?g|png|webp|avif|bmp|tiff|gif|heic)$/i;
const OFFLINE_DOWNLOAD_CONCURRENCY = 2;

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

async function verifyDecodedImage(photo: PhotoBytes, signal?: AbortSignal): Promise<void> {
  const url = photoObjectUrl(photo);
  try {
    const image = new Image();
    image.src = url;
    try {
      throwIfAborted(signal);
      if (signal) {
        await Promise.race([
          image.decode(),
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          }),
        ]);
      } else {
        await image.decode();
      }
      if (image.naturalWidth > 0 && image.naturalHeight > 0) return;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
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
            wakeBackgroundNetworkWaiters();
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

export interface OfflinePhotoTaskSnapshot {
  id: string;
  title: string;
  isNsfw: boolean;
  status: BackgroundActivityStatus;
  phase: OfflinePhotoSavePhase;
  saved: number;
  total: number;
  bytesLoaded: number;
  percent: number;
  errorCode?: string;
  errorStatus?: number;
  errorMessage?: string;
}

interface InternalPhotoTask extends OfflinePhotoTaskSnapshot {
  manifest?: PhotoManifest;
  images: Array<PhotoBytes | undefined>;
  controller: AbortController | null;
  pausedByUser: boolean;
  cancelledByUser: boolean;
  pendingResume?: boolean;
  running: boolean;
  updatedAt: number;
  hostCooldownUntil: number;
  effectiveConcurrency: number;
  consecutiveHealthyCount: number;
}

const photoTasks = new Map<string, InternalPhotoTask>();
const photoTaskSnapshots = new Map<string, OfflinePhotoTaskSnapshot>();
const photoTaskListeners = new Set<() => void>();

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
        paused: 'Paused',
        savedTitle: 'Album saved offline',
        saved: 'Album saved on this device.',
        savedMsg: (count: number, size: string, title: string) =>
          `${count} photos (${size}) from "${title}" are available offline.`,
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
        paused: 'Pausado',
        savedTitle: 'Álbum salvo offline',
        saved: 'Álbum salvo neste aparelho.',
        savedMsg: (count: number, size: string, title: string) =>
          `${count} fotos (${size}) de "${title}" estão disponíveis sem conexão.`,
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
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return { code: 'quota', message: c.quota };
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
    const total = context?.total ?? 0;
    const saved = context?.saved ?? 0;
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
  task.updatedAt = Date.now();
  const snap: OfflinePhotoTaskSnapshot = {
    id: task.id,
    title: task.title,
    isNsfw: task.isNsfw,
    status: task.status,
    phase: task.phase,
    saved: task.saved,
    total: task.total,
    bytesLoaded: task.bytesLoaded,
    percent: task.percent,
    errorCode: task.errorCode,
    errorStatus: task.errorStatus,
    errorMessage: task.errorMessage,
  };
  photoTaskSnapshots.set(task.id, snap);

  const c = getPhotoCopy();
  const subtitle =
    task.status === 'paused'
      ? c.paused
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
    percent: task.status === 'running' && task.phase === 'manifest' ? null : task.percent,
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

async function runPhotoTaskLoop(task: InternalPhotoTask): Promise<void> {
  if (task.running) return;
  task.running = true;
  task.pausedByUser = false;
  task.cancelledByUser = false;
  task.errorCode = undefined;
  task.errorStatus = undefined;
  task.errorMessage = undefined;
  const controller = new AbortController();
  task.controller = controller;
  task.status = 'running';

  const path = `/api/albums/${encodeURIComponent(task.id)}/offline`;
  let firstError: unknown = null;
  try {
    void navigator.storage?.persist?.().catch(() => false);
    if (task.isNsfw && isSafeModeLocked()) {
      throw new OfflinePhotoSaveError('safe_mode_blocked', { status: 403 });
    }

    if (!task.manifest) {
      task.phase = 'manifest';
      publishPhotoTask(task);
      const manifest = await fetchManifestForTask(task.id, controller.signal);
      task.manifest = manifest;
      task.title = task.title || manifest.title;
      task.isNsfw = Boolean(task.isNsfw || manifest.isNsfw);
      task.total = manifest.photos.length;
      if (task.images.length !== manifest.photos.length) {
        task.images = new Array(manifest.photos.length);
        task.saved = 0;
        task.bytesLoaded = 0;
      }
    }

    const manifest = task.manifest;
    const total = manifest.photos.length;
    task.phase = 'downloading';
    task.percent = total > 0 ? Math.min(96, Math.round((task.saved / total) * 96)) : 0;
    publishPhotoTask(task);

    const pendingIndices: number[] = [];
    for (let i = 0; i < total; i += 1) {
      if (!task.images[i]) pendingIndices.push(i);
    }

    let cursor = 0;
    const workerCount = Math.min(OFFLINE_DOWNLOAD_CONCURRENCY, Math.max(1, pendingIndices.length));

    if (pendingIndices.length > 0) {
      const hasRemainingWork = () =>
        firstError === null &&
        !controller.signal.aborted &&
        !task.pausedByUser &&
        !task.cancelledByUser &&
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
            if (task.images[idx]) continue;
            task.images[idx] = downloaded;
            task.saved += 1;
            task.bytesLoaded += downloaded.bytes.byteLength;
            task.percent = Math.min(96, Math.round((task.saved / total) * 96));
            task.consecutiveHealthyCount += 1;
            if (
              task.effectiveConcurrency < OFFLINE_DOWNLOAD_CONCURRENCY &&
              task.consecutiveHealthyCount >= HEALTHY_RECOVERY_COUNT
            ) {
              task.effectiveConcurrency = OFFLINE_DOWNLOAD_CONCURRENCY;
            }
            publishPhotoTask(task);
          } catch (err) {
            if (task.pausedByUser || task.cancelledByUser) {
              wakeBackgroundNetworkWaiters();
              return;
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

    if (task.pausedByUser) {
      task.status = 'paused';
      publishPhotoTask(task);
      return;
    }
    if (task.cancelledByUser) {
      task.status = 'cancelled';
      task.images = [];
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
      return;
    }
    if (firstError !== null) throw firstError;
    throwIfAborted(controller.signal);

    task.phase = 'verifying';
    task.percent = 97;
    publishPhotoTask(task);
    const fresh = await fetchManifestForTask(task.id, controller.signal);
    if (fresh.revision !== manifest.revision) {
      throw new OfflinePhotoSaveError('manifest_changed');
    }

    task.phase = 'saving';
    task.percent = 99;
    publishPhotoTask(task);
    const completeImages = task.images as PhotoBytes[];
    if (completeImages.length !== total || completeImages.some((img) => !img)) {
      throw new OfflinePhotoSaveError('photo_incomplete');
    }
    const totalBytes = completeImages.reduce((sum, img) => sum + (img?.bytes?.byteLength || 0), 0);
    await write((albums, originals, tx) => {
      if (task.cancelledByUser || task.pausedByUser || controller.signal.aborted) {
        tx.abort();
        return;
      }
      albums.put({ ...manifest, isNsfw: Boolean(manifest.isNsfw), cover: completeImages[manifest.coverIndex], totalBytes });
      originals.put(completeImages, task.id);
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(OFFLINE_PHOTOS_CHANGED_EVENT));
    }

    task.status = 'completed';
    task.percent = 100;
    task.images = [];
    task.manifest = undefined;
    publishPhotoTask(task);

    const c = getPhotoCopy();
    emitBackgroundNotification({
      type: 'success',
      title: c.savedTitle,
      message: `${c.saved} ${c.savedMsg(total, formatSimpleBytes(task.bytesLoaded), task.title)}`,
      linkViewId: 'album-detail',
      linkAlbumId: task.id,
      isNsfw: task.isNsfw,
      category: 'local',
    });
  } catch (err) {
    if (task.pausedByUser) {
      task.status = 'paused';
      publishPhotoTask(task);
      return;
    }
    if (task.cancelledByUser) {
      task.status = 'cancelled';
      task.images = [];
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
      return;
    }
    // Preserve the originating worker error if a sibling worker rejected with AbortError
    // because the first worker aborted the shared controller.
    const effectiveErr =
      firstError !== null && (err as { name?: string })?.name === 'AbortError'
        ? firstError
        : err;
    if ((effectiveErr as { name?: string })?.name === 'AbortError') {
      task.status = 'cancelled';
      task.images = [];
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
      return;
    }
    const info = describePhotoError(effectiveErr, { saved: task.saved, total: task.total });
    const isPermanentFailure =
      info.status === 401 ||
      info.status === 403 ||
      info.status === 404 ||
      info.status === 410 ||
      info.code === 'manifest_changed' ||
      info.code === 'quota' ||
      info.code === 'quota_exceeded' ||
      info.code === 'safe_mode_blocked';
    task.errorCode = info.code;
    task.errorStatus = info.status;
    task.errorMessage = info.message;
    // Keep manifest even when transient failure hits photo 0 so Try again resumes seamlessly.
    if (!isPermanentFailure && task.manifest) {
      task.status = 'paused';
    } else {
      task.status = 'failed';
      task.images = [];
      task.manifest = undefined;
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
    if (task.controller === controller) task.controller = null;
    task.running = false;
    if (task.pendingResume && !task.cancelledByUser && task.status === 'paused') {
      task.pendingResume = false;
      void runPhotoTaskLoop(task);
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
  if (existing && existing.status === 'paused' && existing.manifest) {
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
    total: meta?.photoCount || existing?.total || 0,
    bytesLoaded: 0,
    percent: 0,
    images: [],
    controller: null,
    pausedByUser: false,
    cancelledByUser: false,
    running: false,
    updatedAt: Date.now(),
    hostCooldownUntil: 0,
    effectiveConcurrency: OFFLINE_DOWNLOAD_CONCURRENCY,
    consecutiveHealthyCount: 0,
  };
  photoTasks.set(id, task);
  publishPhotoTask(task);
  void runPhotoTaskLoop(task);
}

export function pauseOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (!task || !task.running) return;
  task.pausedByUser = true;
  task.status = 'paused';
  task.controller?.abort();
  publishPhotoTask(task);
}

export function resumeOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (!task) return;
  if (task.running) {
    if (task.pausedByUser && !task.cancelledByUser) {
      task.pendingResume = true;
    }
    return;
  }
  if (task.status !== 'paused') return;
  task.pendingResume = false;
  void runPhotoTaskLoop(task);
}

export function cancelOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (!task) return;
  task.cancelledByUser = true;
  task.pausedByUser = false;
  if (task.running) {
    task.controller?.abort();
  } else {
    task.status = 'cancelled';
    task.images = [];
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
  }
}

export function dismissOfflinePhotoSave(id: string): void {
  const task = photoTasks.get(id);
  if (task?.running) return;
  photoTasks.delete(id);
  photoTaskSnapshots.delete(id);
  removeBackgroundActivity(photoActivityId(id));
  for (const listener of photoTaskListeners) listener();
}
