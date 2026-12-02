/**
 * Zero-dependency IndexedDB persistence layer for Music Library Lab (Stage S4 + iOS WebKit hardening).
 *
 * Stores binary payloads as ArrayBuffer (converted back to Blob on read) to avoid
 * iOS Safari / standalone PWA WebKit IndexedDB Blob-serialization hangs on consecutive writes.
 */

import { mergeReleaseEdition, recoverReleaseTracksFromOffline } from './musicReleaseMerge';
import type {
  LikedTrackRecord,
  MusicPlaylistEntry,
  MusicRecording,
  MusicReleaseEdition,
  MusicUserPlaylist,
  OfflineIndexRecord,
  StorageQuotaStatus,
  StoredAudioBlob,
  StoredCoverBlob,
} from '../types/musicLab';

export const MUSIC_OFFLINE_DB_NAME = 'imagex_music_offline_v1';
export const MUSIC_OFFLINE_DB_VERSION = 1;

export const STORE_NAMES = {
  recordings: 'recordings',
  releases: 'releases',
  liked_tracks: 'liked_tracks',
  user_playlists: 'user_playlists',
  offline_index: 'offline_index',
  audio_blobs: 'audio_blobs',
  cover_blobs: 'cover_blobs',
} as const;

export type MusicStoreName = (typeof STORE_NAMES)[keyof typeof STORE_NAMES];

interface RawStoredAudioRecord {
  blob_key: string;
  data?: ArrayBuffer;
  blob?: Blob;
  mime_type: string;
  byte_size: number;
  sha256: string;
}

interface RawStoredCoverRecord {
  cover_key: string;
  data?: ArrayBuffer;
  blob?: Blob;
  mime_type: string;
  width: number;
  height: number;
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function reorderPlaylistEntries(
  entries: readonly MusicPlaylistEntry[],
  fromIndex: number,
  toIndex: number,
): MusicPlaylistEntry[] {
  const list = [...entries];
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return list.map((item, idx) => ({ ...item, playlist_position: idx + 1 }));
  }
  const [moved] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, moved);
  return list.map((item, idx) => ({ ...item, playlist_position: idx + 1 }));
}

export function sanitizePlaylistName(rawName: string): string {
  const cleaned = (rawName || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 120);
  if (!cleaned) {
    throw new Error('playlist_name_required');
  }
  return cleaned;
}

export function createPlaylistRecord(name: string, description = ''): MusicUserPlaylist {
  const now = Date.now();
  return {
    playlist_id: generateId(),
    name: sanitizePlaylistName(name),
    description: (description || '').trim().slice(0, 500),
    cover_blob_key: null,
    created_at: now,
    updated_at: now,
    entries: [],
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(fallback);
      });
  });
}

export async function requestPersistentStorageAndEstimate(): Promise<StorageQuotaStatus> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  let persisted = false;
  let persistSupported = false;
  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;

  if (storage) {
    if (typeof storage.persist === 'function') {
      persistSupported = true;
      persisted = await withTimeout(storage.persist(), 1200, false);
    }
    if (typeof storage.estimate === 'function') {
      const est = await withTimeout(storage.estimate(), 1200, {} as StorageEstimate);
      usageBytes = typeof est.usage === 'number' ? est.usage : null;
      quotaBytes = typeof est.quota === 'number' && est.quota > 0 ? est.quota : null;
    }
  }

  const usageRatio =
    usageBytes !== null && quotaBytes !== null && quotaBytes > 0
      ? usageBytes / quotaBytes
      : null;

  return {
    persisted,
    persistSupported,
    usageBytes,
    quotaBytes,
    usageRatio,
    nearLimit: usageRatio !== null && usageRatio >= 0.85,
  };
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexeddb_request_failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('indexeddb_transaction_failed'));
    tx.onabort = () => reject(tx.error || new Error('indexeddb_transaction_aborted'));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openMusicOfflineDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('indexeddb_unavailable'));
  }

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(MUSIC_OFFLINE_DB_NAME, MUSIC_OFFLINE_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAMES.recordings)) {
        const s = db.createObjectStore(STORE_NAMES.recordings, { keyPath: 'recording_id' });
        s.createIndex('by_artist', 'track_artists', { multiEntry: true });
        s.createIndex('by_isrc', 'isrc', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.releases)) {
        const s = db.createObjectStore(STORE_NAMES.releases, { keyPath: 'release_id' });
        s.createIndex('by_album_artist', 'album_artist', { unique: false });
        s.createIndex('by_status', 'verification_status', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.liked_tracks)) {
        const s = db.createObjectStore(STORE_NAMES.liked_tracks, { keyPath: 'recording_id' });
        s.createIndex('by_liked_at', 'liked_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.user_playlists)) {
        const s = db.createObjectStore(STORE_NAMES.user_playlists, { keyPath: 'playlist_id' });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.offline_index)) {
        const s = db.createObjectStore(STORE_NAMES.offline_index, { keyPath: 'recording_id' });
        s.createIndex('by_release_id', 'release_id', { unique: false });
        s.createIndex('by_saved_at', 'saved_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.audio_blobs)) {
        db.createObjectStore(STORE_NAMES.audio_blobs, { keyPath: 'blob_key' });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.cover_blobs)) {
        db.createObjectStore(STORE_NAMES.cover_blobs, { keyPath: 'cover_key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('indexeddb_open_failed'));
    };
  });

  return dbPromise;
}

export async function putRecording(recording: MusicRecording): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recordings, 'readwrite');
  tx.objectStore(STORE_NAMES.recordings).put(recording);
  await txDone(tx);
}

export async function listRecordings(): Promise<MusicRecording[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recordings, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.recordings).getAll());
}

/**
 * Atomically merge incoming release metadata with any persisted release in IndexedDB
 * (and recover tracks from offline_index + recordings if empty) inside a single readwrite
 * transaction. Guarantees network responses with tracks: [] can NEVER overwrite persisted
 * tracks even if they arrive before hydrateOfflineLibrary() completes.
 */
export async function putRelease(release: MusicReleaseEdition): Promise<MusicReleaseEdition> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [STORE_NAMES.releases, STORE_NAMES.recordings, STORE_NAMES.offline_index],
    'readwrite',
  );
  const relStore = tx.objectStore(STORE_NAMES.releases);
  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const offStore = tx.objectStore(STORE_NAMES.offline_index);

  const persistedExisting: MusicReleaseEdition | undefined = await reqToPromise(
    relStore.get(release.release_id),
  );
  let merged = mergeReleaseEdition(persistedExisting, release);

  if (!merged.tracks || merged.tracks.length === 0) {
    const [allOffline, allRecs]: [OfflineIndexRecord[], MusicRecording[]] = await Promise.all([
      reqToPromise(offStore.getAll()),
      reqToPromise(recStore.getAll()),
    ]);
    const offlineMap: Record<string, OfflineIndexRecord> = {};
    for (const item of allOffline) offlineMap[item.recording_id] = item;
    const recMap: Record<string, MusicRecording> = {};
    for (const rec of allRecs) recMap[rec.recording_id] = rec;

    const recovered = recoverReleaseTracksFromOffline(merged, offlineMap, recMap);
    if (recovered.length > 0) {
      merged = {
        ...merged,
        tracks: recovered,
        total_tracks: merged.total_tracks ?? recovered.length,
      };
    }
  }

  relStore.put(merged);
  for (const rt of merged.tracks) {
    if (rt.recording) {
      recStore.put(rt.recording);
    }
  }
  await txDone(tx);
  return merged;
}

export async function listReleases(): Promise<MusicReleaseEdition[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.releases, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.releases).getAll());
}

export async function toggleLikeTrack(record: LikedTrackRecord): Promise<boolean> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.liked_tracks, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.liked_tracks);
  const existing = await reqToPromise(store.get(record.recording_id));
  let liked = false;
  if (existing) {
    store.delete(record.recording_id);
    liked = false;
  } else {
    store.put(record);
    liked = true;
  }
  await txDone(tx);
  return liked;
}

export async function listLikedTracks(): Promise<LikedTrackRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.liked_tracks, 'readonly');
  const rows: LikedTrackRecord[] = await reqToPromise(tx.objectStore(STORE_NAMES.liked_tracks).getAll());
  return rows.sort((a, b) => b.liked_at - a.liked_at);
}

export async function createUserPlaylist(name: string, description = ''): Promise<MusicUserPlaylist> {
  const playlist = createPlaylistRecord(name, description);
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  tx.objectStore(STORE_NAMES.user_playlists).put(playlist);
  await txDone(tx);
  return playlist;
}

export async function listUserPlaylists(): Promise<MusicUserPlaylist[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readonly');
  const rows: MusicUserPlaylist[] = await reqToPromise(tx.objectStore(STORE_NAMES.user_playlists).getAll());
  return rows.sort((a, b) => b.updated_at - a.updated_at);
}

export async function updateUserPlaylist(
  playlistId: string,
  changes: { name?: string; description?: string; entries?: MusicPlaylistEntry[] },
): Promise<MusicUserPlaylist> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.user_playlists);
  const existing: MusicUserPlaylist | undefined = await reqToPromise(store.get(playlistId));
  if (!existing) {
    throw new Error('playlist_not_found');
  }
  const updated: MusicUserPlaylist = {
    ...existing,
    name: changes.name !== undefined ? sanitizePlaylistName(changes.name) : existing.name,
    description: changes.description !== undefined ? changes.description.trim().slice(0, 500) : existing.description,
    entries:
      changes.entries !== undefined
        ? changes.entries.map((entry, idx) => ({ ...entry, playlist_position: idx + 1 }))
        : existing.entries,
    updated_at: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function addTrackToPlaylist(
  playlistId: string,
  recordingId: string,
  releaseId: string | null = null,
): Promise<MusicUserPlaylist> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.user_playlists);
  const existing: MusicUserPlaylist | undefined = await reqToPromise(store.get(playlistId));
  if (!existing) {
    throw new Error('playlist_not_found');
  }
  const entry: MusicPlaylistEntry = {
    entry_id: generateId(),
    recording_id: recordingId,
    release_id: releaseId,
    playlist_position: existing.entries.length + 1,
    added_at: Date.now(),
  };
  const updated: MusicUserPlaylist = {
    ...existing,
    entries: [...existing.entries, entry],
    updated_at: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function reorderUserPlaylist(
  playlistId: string,
  fromIndex: number,
  toIndex: number,
): Promise<MusicUserPlaylist> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.user_playlists);
  const existing: MusicUserPlaylist | undefined = await reqToPromise(store.get(playlistId));
  if (!existing) {
    throw new Error('playlist_not_found');
  }
  const updated: MusicUserPlaylist = {
    ...existing,
    entries: reorderPlaylistEntries(existing.entries, fromIndex, toIndex),
    updated_at: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function deleteUserPlaylist(playlistId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  tx.objectStore(STORE_NAMES.user_playlists).delete(playlistId);
  await txDone(tx);
}

/**
 * Convert Blob to ArrayBuffer BEFORE opening the IDB transaction so iOS WebKit
 * never hangs on Blob serialization or auto-commits the transaction prematurely.
 */
export async function saveOfflineTrack(
  indexRecord: OfflineIndexRecord,
  audioBlob: StoredAudioBlob,
  coverBlob?: StoredCoverBlob | null,
  recording?: MusicRecording | null,
): Promise<void> {
  const audioBuffer = await audioBlob.blob.arrayBuffer();
  const coverBuffer = coverBlob ? await coverBlob.blob.arrayBuffer() : null;

  const rawAudio: RawStoredAudioRecord = {
    blob_key: audioBlob.blob_key,
    data: audioBuffer,
    mime_type: audioBlob.mime_type,
    byte_size: audioBlob.byte_size,
    sha256: audioBlob.sha256,
  };
  const rawCover: RawStoredCoverRecord | null =
    coverBlob && coverBuffer
      ? {
          cover_key: coverBlob.cover_key,
          data: coverBuffer,
          mime_type: coverBlob.mime_type,
          width: coverBlob.width,
          height: coverBlob.height,
        }
      : null;

  const db = await openMusicOfflineDb();
  const stores: MusicStoreName[] = [
    STORE_NAMES.offline_index,
    STORE_NAMES.audio_blobs,
    STORE_NAMES.cover_blobs,
    STORE_NAMES.recordings,
  ];
  const tx = db.transaction(stores, 'readwrite');
  tx.objectStore(STORE_NAMES.audio_blobs).put(rawAudio);
  if (rawCover) {
    tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
  }
  if (recording) {
    tx.objectStore(STORE_NAMES.recordings).put(recording);
  }
  tx.objectStore(STORE_NAMES.offline_index).put(indexRecord);
  await txDone(tx);
}

export async function listOfflineIndex(): Promise<OfflineIndexRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.offline_index, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.offline_index).getAll());
}

export async function getAudioBlob(blobKey: string): Promise<StoredAudioBlob | undefined> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audio_blobs, 'readonly');
  const raw: RawStoredAudioRecord | undefined = await reqToPromise(
    tx.objectStore(STORE_NAMES.audio_blobs).get(blobKey),
  );
  if (!raw) return undefined;
  const blob =
    raw.blob instanceof Blob
      ? raw.blob
      : raw.data instanceof ArrayBuffer
        ? new Blob([raw.data], { type: raw.mime_type || 'audio/mpeg' })
        : undefined;
  if (!blob) return undefined;
  return {
    blob_key: raw.blob_key,
    blob,
    mime_type: raw.mime_type,
    byte_size: raw.byte_size,
    sha256: raw.sha256,
  };
}

export async function getCoverBlob(coverKey: string): Promise<StoredCoverBlob | undefined> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.cover_blobs, 'readonly');
  const raw: RawStoredCoverRecord | undefined = await reqToPromise(
    tx.objectStore(STORE_NAMES.cover_blobs).get(coverKey),
  );
  if (!raw) return undefined;
  const blob =
    raw.blob instanceof Blob
      ? raw.blob
      : raw.data instanceof ArrayBuffer
        ? new Blob([raw.data], { type: raw.mime_type || 'image/jpeg' })
        : undefined;
  if (!blob) return undefined;
  return {
    cover_key: raw.cover_key,
    blob,
    mime_type: raw.mime_type,
    width: raw.width,
    height: raw.height,
  };
}

export async function removeOfflineTrack(recordingId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.offline_index, STORE_NAMES.audio_blobs], 'readwrite');
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const existing: OfflineIndexRecord | undefined = await reqToPromise(idxStore.get(recordingId));
  if (existing) {
    tx.objectStore(STORE_NAMES.audio_blobs).delete(existing.blob_key);
    idxStore.delete(recordingId);
  }
  await txDone(tx);
}

/**
 * Save a validated cover ArrayBuffer in IndexedDB and link cover_blob_key onto all
 * already-saved offline_index entries belonging to releaseId (without re-downloading audio).
 */
export async function saveCoverAndLinkReleaseOffline(
  releaseId: string,
  coverBlob: StoredCoverBlob,
): Promise<OfflineIndexRecord[]> {
  const coverBuffer = await coverBlob.blob.arrayBuffer();
  const rawCover: RawStoredCoverRecord = {
    cover_key: coverBlob.cover_key,
    data: coverBuffer,
    mime_type: coverBlob.mime_type,
    width: coverBlob.width,
    height: coverBlob.height,
  };
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.cover_blobs, STORE_NAMES.offline_index], 'readwrite');
  tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const allOffline: OfflineIndexRecord[] = await reqToPromise(idxStore.getAll());
  const updated: OfflineIndexRecord[] = [];
  for (const item of allOffline) {
    if (item.release_id === releaseId) {
      const next = { ...item, cover_blob_key: coverBlob.cover_key };
      idxStore.put(next);
      updated.push(next);
    }
  }
  await txDone(tx);
  return updated;
}
