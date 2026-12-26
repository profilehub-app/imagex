/**
 * Dedicated IndexedDB storage for offline Timeline Watch metadata, comments, and deduplicated creator/artist avatars.
 *
 * Architecture & Invariants:
 * - Separate DB `imagex-offline-watch-meta` (v1) to avoid blocking `imagex-offline-videos` (INV-007 / iOS Safari PWA).
 * - INV-006: Converts Blob -> ArrayBuffer BEFORE opening any `readwrite` transaction; reconstructs Blob on read
 *   with cross-realm `isArrayBufferLike` check; attaches `onclose`, `onversionchange`, and `onblocked`.
 * - INV-023: Avatar ObjectURLs are ref-counted exclusively through `offlineBlobUrlRegistry.ts`.
 * - Safe Mode fail-closed: Readers return null/empty when `__imagexSafeModeLocked` is active; teardown clears RAM
 *   and revokes active avatar ObjectURLs without deleting user downloads on disk.
 */

import type { WatchVideoDetails } from './profileHubWatchApi';
import type { SourceCommentReactions, SourceTimelineComment } from './profileHubComments';
import {
  getOfflineAvatarBlobUrlSync,
  type OfflineBlobOwner,
  releaseAllOfflineAvatarBlobUrls,
  retainOfflineAvatarBlobUrl,
} from './offlineBlobUrlRegistry';

export const OFFLINE_WATCH_META_DB_NAME = 'imagex-offline-watch-meta';
export const OFFLINE_WATCH_META_DB_VERSION = 1;
export const LEGACY_OFFLINE_WATCH_META_STORAGE_KEY = 'imagex_offline_timeline_watch_meta_v1';

const WATCH_META_STORE = 'watch_meta';
const AVATAR_BLOBS_STORE = 'avatar_blobs';
const META_STATE_STORE = 'meta_state';
const MIGRATION_STATE_ID = 'migration_v1';

const MAX_AVATAR_DIMENSION_PX = 160;
const MAX_FALLBACK_AVATAR_BYTES = 512 * 1024;

export type OfflineMetaStatus =
  | 'complete'
  | 'partial'
  | 'missing'
  | 'pending_backfill'
  | 'unsupported';

export type OfflineDetailsStatus = 'ready' | 'unsupported' | 'failed' | 'missing';

export type OfflineCommentsStatus =
  | 'ready'
  | 'empty'
  | 'unsupported'
  | 'disabled'
  | 'failed'
  | 'missing';

export interface OfflineSavedComment {
  id: string;
  parent: string;
  author: string;
  handle?: string;
  author_url?: string | null;
  avatarKey?: string | null;
  time: string;
  likes: string;
  text: string;
  reactions?: SourceCommentReactions;
  hidden?: boolean;
  reply_count?: number | null;
  replies?: OfflineSavedComment[];
}

export interface OfflineTimelineWatchMetaV2 {
  schemaVersion: 2;
  offlineVideoId: string;
  sourceUrl?: string;
  canonicalSourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  creatorAvatarKey?: string | null;
  artistAvatarKeys?: Record<string, string>;
  details?: WatchVideoDetails | null;
  detailsStatus: OfflineDetailsStatus;
  comments?: OfflineSavedComment[];
  commentsStatus: OfflineCommentsStatus;
  commentsReportedTotal?: number | null;
  commentsComplete: boolean;
  repliesTruncated: boolean;
  metaStatus: OfflineMetaStatus;
  metaAttemptCount: number;
  metaLastAttemptAt?: number;
  metaNextRetryAt?: number;
  savedAt: number;
  metaUpdatedAt: number;
}

export interface StoredOfflineAvatarBlob {
  avatarKey: string;
  buffer: ArrayBuffer;
  mimeType: string;
  byteLength: number;
  updatedAt: number;
}

export interface OfflineWatchMetaSummary {
  offlineVideoId: string;
  canonicalSourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  creatorAvatarKey?: string | null;
  metaStatus: OfflineMetaStatus;
  detailsStatus: OfflineDetailsStatus;
  commentsStatus: OfflineCommentsStatus;
  commentsCount: number;
  commentsReportedTotal?: number | null;
}

export interface HydratedOfflineWatchMeta {
  meta: OfflineTimelineWatchMetaV2;
  creatorAvatarUrl: string | null;
  artistAvatarUrls: Record<string, string>;
}

interface LegacyOfflineTimelineWatchMeta {
  offlineVideoId: string;
  sourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  creatorAvatarDataUrl?: string;
  details?: WatchVideoDetails | null;
  comments?: SourceTimelineComment[];
  commentsReportedTotal?: number | null;
  savedAt?: number;
}

function isSafeModeLocked(): boolean {
  try {
    return Boolean((globalThis as { __imagexSafeModeLocked?: boolean }).__imagexSafeModeLocked);
  } catch {
    return false;
  }
}

function isIndexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

export function isArrayBufferLike(val: unknown): val is ArrayBuffer {
  if (!val || typeof val !== 'object') return false;
  if (val instanceof ArrayBuffer) return true;
  return Object.prototype.toString.call(val) === '[object ArrayBuffer]';
}

export function canonicalizeWatchSourceUrl(raw?: string | null): string | undefined {
  const clean = (raw || '').trim();
  if (!clean) return undefined;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return clean;
    parsed.hash = '';
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${host}${path}${parsed.search}`;
  } catch {
    return clean;
  }
}

export function canonicalizeAvatarKey(raw?: string | null): string | null {
  const clean = (raw || '').trim();
  if (!clean) return null;
  if (clean.startsWith('legacy-avatar:')) return clean;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    parsed.hash = '';
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${host}${path}${parsed.search}`;
  } catch {
    return null;
  }
}

export function isMeaningfulCreatorName(raw?: string | null): boolean {
  const clean = (raw || '').trim();
  if (!clean) return false;
  return !/^(unknown creator|criador desconhecido|unknown|canal não informado na origem|uploader not listed by source)$/i.test(
    clean,
  );
}

// ---------------------------------------------------------------------------
// Sync Summary Cache (useSyncExternalStore-compatible, RAM-only, no comments[])
// ---------------------------------------------------------------------------

const summaryByVideoId = new Map<string, OfflineWatchMetaSummary>();
const summaryByCanonicalUrl = new Map<string, OfflineWatchMetaSummary>();
const summaryListeners = new Set<() => void>();
let summaryVersion = 0;

function emitSummaryChange(): void {
  summaryVersion += 1;
  for (const listener of summaryListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function toOfflineWatchMetaSummary(meta: OfflineTimelineWatchMetaV2): OfflineWatchMetaSummary {
  return {
    offlineVideoId: meta.offlineVideoId,
    canonicalSourceUrl: meta.canonicalSourceUrl,
    creatorName: meta.creatorName,
    creatorUrl: meta.creatorUrl,
    creatorAvatarKey: meta.creatorAvatarKey ?? null,
    metaStatus: meta.metaStatus,
    detailsStatus: meta.detailsStatus,
    commentsStatus: meta.commentsStatus,
    commentsCount: Array.isArray(meta.comments) ? meta.comments.length : 0,
    commentsReportedTotal: meta.commentsReportedTotal ?? null,
  };
}

function cacheSummary(summary: OfflineWatchMetaSummary): void {
  summaryByVideoId.set(summary.offlineVideoId, summary);
  if (summary.canonicalSourceUrl) {
    summaryByCanonicalUrl.set(summary.canonicalSourceUrl, summary);
  }
}

function uncacheSummary(offlineVideoId: string): void {
  const prev = summaryByVideoId.get(offlineVideoId);
  summaryByVideoId.delete(offlineVideoId);
  if (prev?.canonicalSourceUrl) {
    const mapped = summaryByCanonicalUrl.get(prev.canonicalSourceUrl);
    if (mapped?.offlineVideoId === offlineVideoId) {
      summaryByCanonicalUrl.delete(prev.canonicalSourceUrl);
    }
  }
}

export function subscribeOfflineWatchMetaSummaries(listener: () => void): () => void {
  summaryListeners.add(listener);
  return () => {
    summaryListeners.delete(listener);
  };
}

export function getOfflineWatchMetaSummaryVersion(): number {
  return summaryVersion;
}

export function getOfflineWatchMetaSummarySync(
  offlineVideoId?: string | null,
  sourceUrl?: string | null,
): OfflineWatchMetaSummary | null {
  if (isSafeModeLocked()) return null;
  if (offlineVideoId) {
    const direct = summaryByVideoId.get(offlineVideoId);
    if (direct) return direct;
  }
  const canonical = canonicalizeWatchSourceUrl(sourceUrl);
  if (canonical) {
    return summaryByCanonicalUrl.get(canonical) ?? null;
  }
  return null;
}

export function getOfflineAvatarUrlSync(avatarKey?: string | null): string | null {
  if (isSafeModeLocked()) return null;
  return getOfflineAvatarBlobUrlSync(avatarKey);
}

// ---------------------------------------------------------------------------
// IndexedDB Connection & Helpers (INV-006)
// ---------------------------------------------------------------------------

let migrationPromise: Promise<void> | null = null;

function openWatchMetaDb(): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable()) {
    return Promise.reject(new Error('offline_watch_meta_idb_unavailable'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_WATCH_META_DB_NAME, OFFLINE_WATCH_META_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WATCH_META_STORE)) {
        const store = db.createObjectStore(WATCH_META_STORE, { keyPath: 'offlineVideoId' });
        store.createIndex('by_canonicalSourceUrl', 'canonicalSourceUrl', { unique: false });
        store.createIndex('by_avatarKey', 'creatorAvatarKey', { unique: false });
        store.createIndex('by_metaStatus', 'metaStatus', { unique: false });
      }
      if (!db.objectStoreNames.contains(AVATAR_BLOBS_STORE)) {
        db.createObjectStore(AVATAR_BLOBS_STORE, { keyPath: 'avatarKey' });
      }
      if (!db.objectStoreNames.contains(META_STATE_STORE)) {
        db.createObjectStore(META_STATE_STORE, { keyPath: 'id' });
      }
    };
    request.onerror = () => reject(request.error ?? new Error('offline_watch_meta_db_open_failed'));
    request.onblocked = () => reject(new Error('offline_watch_meta_db_blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore close errors during version change.
        }
      };
      db.onclose = () => {
        // Fresh connection will be opened on next call.
      };
      resolve(db);
    };
  });
}

function decodeDataUrlToBytes(dataUrl: string): { buffer: ArrayBuffer; mimeType: string } | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const base64 = match[2].replace(/\s+/g, '');
  try {
    const binary = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.byteLength > 0 ? { buffer: bytes.buffer, mimeType } : null;
  } catch {
    return null;
  }
}

function normalizeLegacyComment(
  comment: SourceTimelineComment,
  parent = 'root',
  idx = 0,
): OfflineSavedComment {
  const id = comment.id || `legacy:${parent}:${idx}`;
  return {
    id,
    parent: comment.parent || parent,
    author: comment.author || '',
    handle: comment.handle || undefined,
    author_url: comment.author_url ?? null,
    avatarKey: canonicalizeAvatarKey(comment.avatar),
    time: comment.time || '',
    likes: comment.likes || '',
    text: comment.text || '',
    reactions: comment.reactions,
    hidden: comment.hidden === true ? true : undefined,
    reply_count: Array.isArray(comment.replies) ? comment.replies.length : null,
    replies: Array.isArray(comment.replies)
      ? comment.replies.map((r, rIdx) => normalizeLegacyComment(r, id, rIdx))
      : [],
  };
}

export async function migrateLegacyLocalStorageWatchMeta(): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  if (migrationPromise) return migrationPromise;
  migrationPromise = (async () => {
    let db: IDBDatabase | null = null;
    try {
      db = await openWatchMetaDb();
      const existingState = await new Promise<{ id: string; migratedFromLocalStorage?: boolean } | undefined>(
        (resolve, reject) => {
          const tx = db!.transaction(META_STATE_STORE, 'readonly');
          const req = tx.objectStore(META_STATE_STORE).get(MIGRATION_STATE_ID);
          req.onsuccess = () => resolve(req.result as { id: string; migratedFromLocalStorage?: boolean } | undefined);
          req.onerror = () => reject(req.error);
        },
      );
      if (existingState?.migratedFromLocalStorage) {
        return;
      }

      let parsedMap: Record<string, LegacyOfflineTimelineWatchMeta> = {};
      if (typeof localStorage !== 'undefined') {
        try {
          const raw = localStorage.getItem(LEGACY_OFFLINE_WATCH_META_STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsedMap = parsed as Record<string, LegacyOfflineTimelineWatchMeta>;
            }
          }
        } catch {
          parsedMap = {};
        }
      }

      // Prepare all ArrayBuffers BEFORE opening the IDB readwrite transaction (INV-006).
      const now = Date.now();
      const metaRecords: OfflineTimelineWatchMetaV2[] = [];
      const avatarRecords: StoredOfflineAvatarBlob[] = [];

      for (const [key, entry] of Object.entries(parsedMap)) {
        if (!entry || typeof entry !== 'object') continue;
        const offlineVideoId = entry.offlineVideoId || key;
        if (!offlineVideoId) continue;

        let creatorAvatarKey: string | null = null;
        if (typeof entry.creatorAvatarDataUrl === 'string' && entry.creatorAvatarDataUrl.startsWith('data:image/')) {
          const decoded = decodeDataUrlToBytes(entry.creatorAvatarDataUrl);
          if (decoded) {
            creatorAvatarKey =
              canonicalizeAvatarKey(entry.details?.author_avatar_url) || `legacy-avatar:${offlineVideoId}`;
            avatarRecords.push({
              avatarKey: creatorAvatarKey,
              buffer: decoded.buffer,
              mimeType: decoded.mimeType,
              byteLength: decoded.buffer.byteLength,
              updatedAt: now,
            });
          }
        }

        const hasDetails = Boolean(entry.details && entry.details.status === 'ready');
        const comments = Array.isArray(entry.comments)
          ? entry.comments.map((c, idx) => normalizeLegacyComment(c, 'root', idx))
          : [];
        const hasComments = comments.length > 0;
        const creatorName = isMeaningfulCreatorName(entry.creatorName)
          ? entry.creatorName!.trim()
          : isMeaningfulCreatorName(entry.details?.author_name)
            ? entry.details!.author_name!.trim()
            : undefined;

        const isComplete = Boolean(hasDetails && creatorName && creatorAvatarKey);
        metaRecords.push({
          schemaVersion: 2,
          offlineVideoId,
          sourceUrl: entry.sourceUrl,
          canonicalSourceUrl: canonicalizeWatchSourceUrl(entry.sourceUrl),
          creatorName,
          creatorUrl: entry.creatorUrl || entry.details?.author_url || undefined,
          creatorAvatarKey,
          details: entry.details ?? null,
          detailsStatus: hasDetails ? 'ready' : entry.details?.status === 'unsupported' ? 'unsupported' : 'missing',
          comments,
          commentsStatus: hasComments ? 'ready' : 'missing',
          commentsReportedTotal: entry.commentsReportedTotal ?? (hasComments ? comments.length : null),
          commentsComplete: false,
          repliesTruncated: false,
          metaStatus: isComplete ? 'complete' : 'pending_backfill',
          metaAttemptCount: 0,
          savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : now,
          metaUpdatedAt: now,
        });
      }

      await new Promise<void>((resolve, reject) => {
        const tx = db!.transaction([WATCH_META_STORE, AVATAR_BLOBS_STORE, META_STATE_STORE], 'readwrite');
        const watchStore = tx.objectStore(WATCH_META_STORE);
        const avatarStore = tx.objectStore(AVATAR_BLOBS_STORE);
        const stateStore = tx.objectStore(META_STATE_STORE);
        for (const avatar of avatarRecords) {
          avatarStore.put(avatar);
        }
        for (const meta of metaRecords) {
          watchStore.put(meta);
        }
        stateStore.put({ id: MIGRATION_STATE_ID, migratedFromLocalStorage: true, completedAt: now });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('offline_watch_meta_migration_failed'));
        tx.onabort = () => reject(tx.error ?? new Error('offline_watch_meta_migration_aborted'));
      });

      // Only delete legacy localStorage AFTER IDB transaction commits cleanly.
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.removeItem(LEGACY_OFFLINE_WATCH_META_STORAGE_KEY);
        } catch {
          // Ignore storage removal errors.
        }
      }
    } catch {
      // Migration is best-effort; retry on next session if IDB was temporarily unavailable.
      migrationPromise = null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  })();
  return migrationPromise;
}

// ---------------------------------------------------------------------------
// Avatar Downscale & Encoding (INV-006)
// ---------------------------------------------------------------------------

export async function downscaleAndEncodeAvatar(
  blob: Blob,
  avatarKey: string,
): Promise<StoredOfflineAvatarBlob | null> {
  if (!blob || blob.size <= 0) return null;
  const rawType = (blob.type || '').toLowerCase();
  if (rawType && !rawType.startsWith('image/')) return null;

  let encodedBlob: Blob | null = null;
  if (
    typeof document !== 'undefined' &&
    typeof createImageBitmap === 'function' &&
    rawType !== 'image/svg+xml'
  ) {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(blob);
      const srcW = bitmap.width || 0;
      const srcH = bitmap.height || 0;
      if (srcW > 0 && srcH > 0) {
        const scale = Math.min(1, MAX_AVATAR_DIMENSION_PX / Math.max(srcW, srcH));
        const targetW = Math.max(1, Math.round(srcW * scale));
        const targetH = Math.max(1, Math.round(srcH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, targetW, targetH);
          const toCanvasBlob = (mime: string, quality: number) =>
            new Promise<Blob | null>((resolve) => {
              try {
                canvas.toBlob((out) => resolve(out && out.size > 0 ? out : null), mime, quality);
              } catch {
                resolve(null);
              }
            });
          const webp = await toCanvasBlob('image/webp', 0.82);
          encodedBlob = webp || (await toCanvasBlob('image/jpeg', 0.85));
        }
      }
    } catch {
      encodedBlob = null;
    } finally {
      try {
        bitmap?.close();
      } catch {
        // ignore
      }
    }
  }

  const chosen = encodedBlob && encodedBlob.size > 0 ? encodedBlob : blob;
  if (chosen.size > MAX_FALLBACK_AVATAR_BYTES) {
    return null;
  }

  try {
    const buffer = await chosen.arrayBuffer();
    if (!isArrayBufferLike(buffer) || buffer.byteLength <= 0) return null;
    const mimeType = chosen.type || rawType || 'image/jpeg';
    return {
      avatarKey,
      buffer,
      mimeType,
      byteLength: buffer.byteLength,
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function putOfflineAvatarBlob(record: StoredOfflineAvatarBlob): Promise<void> {
  if (!isIndexedDbAvailable() || !isArrayBufferLike(record.buffer) || record.buffer.byteLength <= 0) {
    return;
  }
  await migrateLegacyLocalStorageWatchMeta();
  const db = await openWatchMetaDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(AVATAR_BLOBS_STORE, 'readwrite');
      tx.objectStore(AVATAR_BLOBS_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('offline_avatar_write_failed'));
      tx.onabort = () => reject(tx.error ?? new Error('offline_avatar_write_aborted'));
    });
  } finally {
    db.close();
  }
}

export async function readOfflineAvatarBlob(avatarKey?: string | null): Promise<Blob | null> {
  if (isSafeModeLocked() || !avatarKey || !isIndexedDbAvailable()) return null;
  await migrateLegacyLocalStorageWatchMeta();
  const db = await openWatchMetaDb();
  try {
    const raw = await new Promise<StoredOfflineAvatarBlob | undefined>((resolve, reject) => {
      const tx = db.transaction(AVATAR_BLOBS_STORE, 'readonly');
      const req = tx.objectStore(AVATAR_BLOBS_STORE).get(avatarKey);
      req.onsuccess = () => resolve(req.result as StoredOfflineAvatarBlob | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!raw || !isArrayBufferLike(raw.buffer) || raw.buffer.byteLength <= 0) return null;
    return new Blob([raw.buffer], { type: raw.mimeType || 'image/jpeg' });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function retainOfflineAvatarUrlFromDb(
  avatarKey: string | null | undefined,
  owner: OfflineBlobOwner,
): Promise<string | null> {
  if (isSafeModeLocked() || !avatarKey) return null;
  const existing = getOfflineAvatarBlobUrlSync(avatarKey);
  if (existing) {
    return retainOfflineAvatarBlobUrl(avatarKey, owner);
  }
  const blob = await readOfflineAvatarBlob(avatarKey);
  if (!blob) return null;
  if (isSafeModeLocked()) return null;
  return retainOfflineAvatarBlobUrl(avatarKey, owner, blob);
}

// ---------------------------------------------------------------------------
// Watch Meta CRUD & Orphan Avatar GC
// ---------------------------------------------------------------------------

export async function putOfflineWatchMeta(meta: OfflineTimelineWatchMetaV2): Promise<void> {
  const normalized: OfflineTimelineWatchMetaV2 = {
    ...meta,
    schemaVersion: 2,
    canonicalSourceUrl: meta.canonicalSourceUrl || canonicalizeWatchSourceUrl(meta.sourceUrl),
    metaUpdatedAt: meta.metaUpdatedAt || Date.now(),
  };
  if (isIndexedDbAvailable()) {
    await migrateLegacyLocalStorageWatchMeta();
    const db = await openWatchMetaDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(WATCH_META_STORE, 'readwrite');
        tx.objectStore(WATCH_META_STORE).put(normalized);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('offline_watch_meta_write_failed'));
        tx.onabort = () => reject(tx.error ?? new Error('offline_watch_meta_write_aborted'));
      });
    } finally {
      db.close();
    }
  }
  if (!isSafeModeLocked()) {
    cacheSummary(toOfflineWatchMetaSummary(normalized));
    emitSummaryChange();
  }
}

export async function readOfflineWatchMetaRecord(
  offlineVideoId?: string | null,
  sourceUrl?: string | null,
): Promise<OfflineTimelineWatchMetaV2 | null> {
  if (isSafeModeLocked() || !isIndexedDbAvailable()) return null;
  await migrateLegacyLocalStorageWatchMeta();
  const db = await openWatchMetaDb();
  try {
    if (offlineVideoId) {
      const byId = await new Promise<OfflineTimelineWatchMetaV2 | undefined>((resolve, reject) => {
        const tx = db.transaction(WATCH_META_STORE, 'readonly');
        const req = tx.objectStore(WATCH_META_STORE).get(offlineVideoId);
        req.onsuccess = () => resolve(req.result as OfflineTimelineWatchMetaV2 | undefined);
        req.onerror = () => reject(req.error);
      });
      if (byId) return byId;
    }
    const canonical = canonicalizeWatchSourceUrl(sourceUrl);
    if (canonical) {
      const byUrl = await new Promise<OfflineTimelineWatchMetaV2 | undefined>((resolve, reject) => {
        const tx = db.transaction(WATCH_META_STORE, 'readonly');
        const idx = tx.objectStore(WATCH_META_STORE).index('by_canonicalSourceUrl');
        const req = idx.get(canonical);
        req.onsuccess = () => resolve(req.result as OfflineTimelineWatchMetaV2 | undefined);
        req.onerror = () => reject(req.error);
      });
      if (byUrl) return byUrl;
    }
    return null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function loadOfflineWatchMetaFull(
  offlineVideoId?: string | null,
  sourceUrl?: string | null,
  avatarOwner: OfflineBlobOwner = 'library-watch',
): Promise<HydratedOfflineWatchMeta | null> {
  if (isSafeModeLocked()) return null;
  const meta = await readOfflineWatchMetaRecord(offlineVideoId, sourceUrl);
  if (!meta) return null;
  cacheSummary(toOfflineWatchMetaSummary(meta));

  let creatorAvatarUrl: string | null = null;
  if (meta.creatorAvatarKey) {
    creatorAvatarUrl = await retainOfflineAvatarUrlFromDb(meta.creatorAvatarKey, avatarOwner);
  }

  const artistAvatarUrls: Record<string, string> = {};
  if (meta.artistAvatarKeys && typeof meta.artistAvatarKeys === 'object') {
    await Promise.all(
      Object.entries(meta.artistAvatarKeys).map(async ([artistUrl, avatarKey]) => {
        if (!avatarKey) return;
        const resolved = await retainOfflineAvatarUrlFromDb(avatarKey, avatarOwner);
        if (resolved) {
          artistAvatarUrls[artistUrl] = resolved;
        }
      }),
    );
  }

  if (isSafeModeLocked()) return null;
  return { meta, creatorAvatarUrl, artistAvatarUrls };
}

export async function hydrateOfflineWatchMetaSummaries(
  offlineVideoIds: string[],
  owner: OfflineBlobOwner = 'library-list',
): Promise<void> {
  if (isSafeModeLocked() || !isIndexedDbAvailable() || offlineVideoIds.length === 0) return;
  await migrateLegacyLocalStorageWatchMeta();
  const uniqueIds = Array.from(new Set(offlineVideoIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;

  const db = await openWatchMetaDb();
  const foundMetas: OfflineTimelineWatchMetaV2[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WATCH_META_STORE, 'readonly');
      const store = tx.objectStore(WATCH_META_STORE);
      for (const id of uniqueIds) {
        const req = store.get(id);
        req.onsuccess = () => {
          const val = req.result as OfflineTimelineWatchMetaV2 | undefined;
          if (val) foundMetas.push(val);
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return;
  } finally {
    db.close();
  }

  if (isSafeModeLocked() || foundMetas.length === 0) return;
  const avatarKeys = new Set<string>();
  for (const meta of foundMetas) {
    cacheSummary(toOfflineWatchMetaSummary(meta));
    if (meta.creatorAvatarKey) avatarKeys.add(meta.creatorAvatarKey);
  }

  await Promise.all(
    Array.from(avatarKeys).map((key) => retainOfflineAvatarUrlFromDb(key, owner).catch(() => null)),
  );
  if (!isSafeModeLocked()) {
    emitSummaryChange();
  }
}

export async function deleteOfflineWatchMeta(offlineVideoId: string): Promise<void> {
  if (!offlineVideoId) return;
  uncacheSummary(offlineVideoId);
  emitSummaryChange();
  if (!isIndexedDbAvailable()) return;
  await migrateLegacyLocalStorageWatchMeta();

  const db = await openWatchMetaDb();
  try {
    const existing = await new Promise<OfflineTimelineWatchMetaV2 | undefined>((resolve, reject) => {
      const tx = db.transaction(WATCH_META_STORE, 'readonly');
      const req = tx.objectStore(WATCH_META_STORE).get(offlineVideoId);
      req.onsuccess = () => resolve(req.result as OfflineTimelineWatchMetaV2 | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!existing) return;

    const candidateAvatarKeys = new Set<string>();
    if (existing.creatorAvatarKey) candidateAvatarKeys.add(existing.creatorAvatarKey);
    if (existing.artistAvatarKeys) {
      for (const key of Object.values(existing.artistAvatarKeys)) {
        if (key) candidateAvatarKeys.add(key);
      }
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([WATCH_META_STORE, AVATAR_BLOBS_STORE], 'readwrite');
      const watchStore = tx.objectStore(WATCH_META_STORE);
      const avatarStore = tx.objectStore(AVATAR_BLOBS_STORE);
      watchStore.delete(offlineVideoId);

      if (candidateAvatarKeys.size > 0) {
        const allReq = watchStore.getAll();
        allReq.onsuccess = () => {
          const remaining = (allReq.result as OfflineTimelineWatchMetaV2[]) || [];
          const stillUsed = new Set<string>();
          for (const row of remaining) {
            if (!row || row.offlineVideoId === offlineVideoId) continue;
            if (row.creatorAvatarKey) stillUsed.add(row.creatorAvatarKey);
            if (row.artistAvatarKeys) {
              for (const k of Object.values(row.artistAvatarKeys)) {
                if (k) stillUsed.add(k);
              }
            }
          }
          for (const candidate of candidateAvatarKeys) {
            if (!stillUsed.has(candidate)) {
              avatarStore.delete(candidate);
            }
          }
        };
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Ignore cleanup errors.
  } finally {
    db.close();
  }
}

export async function listAllOfflineWatchMeta(): Promise<OfflineTimelineWatchMetaV2[]> {
  if (isSafeModeLocked() || !isIndexedDbAvailable()) return [];
  await migrateLegacyLocalStorageWatchMeta();
  const db = await openWatchMetaDb();
  try {
    return await new Promise<OfflineTimelineWatchMetaV2[]>((resolve, reject) => {
      const tx = db.transaction(WATCH_META_STORE, 'readonly');
      const req = tx.objectStore(WATCH_META_STORE).getAll();
      req.onsuccess = () => resolve((req.result as OfflineTimelineWatchMetaV2[]) || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function teardownOfflineWatchMetaRuntime(): void {
  summaryByVideoId.clear();
  summaryByCanonicalUrl.clear();
  releaseAllOfflineAvatarBlobUrls();
  emitSummaryChange();
}

export function resetOfflineWatchMetaStateForTests(): void {
  migrationPromise = null;
  summaryByVideoId.clear();
  summaryByCanonicalUrl.clear();
  summaryListeners.clear();
  summaryVersion = 0;
}
