/**
 * Zero-dependency IndexedDB persistence layer for Music Library Lab (Stage S4).
 *
 * Database: imagex_music_offline_v1
 * Stores: recordings, releases, liked_tracks, user_playlists, offline_index, audio_blobs, cover_blobs
 * Works 100% offline with network and PC/backend turned off.
 */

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

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Pure helper: reorder entries (fromIndex -> toIndex) and renumber playlist_position 1..N.
 * Never mutates album track_number.
 */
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

export async function requestPersistentStorageAndEstimate(): Promise<StorageQuotaStatus> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  let persisted = false;
  let persistSupported = false;
  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;

  if (storage) {
    if (typeof storage.persist === 'function') {
      persistSupported = true;
      try {
        persisted = await storage.persist();
      } catch {
        persisted = false;
      }
    }
    if (typeof storage.estimate === 'function') {
      try {
        const est = await storage.estimate();
        usageBytes = typeof est.usage === 'number' ? est.usage : null;
        quotaBytes = typeof est.quota === 'number' && est.quota > 0 ? est.quota : null;
      } catch {
        // Ignore quota estimation errors on restricted browsers (e.g. iOS Safari private mode)
      }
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

export async function putRelease(release: MusicReleaseEdition): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.releases, STORE_NAMES.recordings], 'readwrite');
  tx.objectStore(STORE_NAMES.releases).put(release);
  for (const rt of release.tracks) {
    if (rt.recording) {
      tx.objectStore(STORE_NAMES.recordings).put(rt.recording);
    }
  }
  await txDone(tx);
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

export async function saveOfflineTrack(
  indexRecord: OfflineIndexRecord,
  audioBlob: StoredAudioBlob,
  coverBlob?: StoredCoverBlob | null,
  recording?: MusicRecording | null,
): Promise<void> {
  const db = await openMusicOfflineDb();
  const stores: MusicStoreName[] = [
    STORE_NAMES.offline_index,
    STORE_NAMES.audio_blobs,
    STORE_NAMES.cover_blobs,
    STORE_NAMES.recordings,
  ];
  const tx = db.transaction(stores, 'readwrite');
  tx.objectStore(STORE_NAMES.audio_blobs).put(audioBlob);
  if (coverBlob) {
    tx.objectStore(STORE_NAMES.cover_blobs).put(coverBlob);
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
  return reqToPromise(tx.objectStore(STORE_NAMES.audio_blobs).get(blobKey));
}

export async function getCoverBlob(coverKey: string): Promise<StoredCoverBlob | undefined> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.cover_blobs, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.cover_blobs).get(coverKey));
}

/**
 * Remove offline binary data for a track while preserving liked_tracks and user_playlists!
 */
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
