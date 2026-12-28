/**
 * Zero-dependency IndexedDB persistence layer for Music Library Lab (Stage S4 + iOS WebKit hardening).
 *
 * Stores binary payloads as ArrayBuffer (converted back to Blob on read) to avoid
 * iOS Safari / standalone PWA WebKit IndexedDB Blob-serialization hangs on consecutive writes.
 */

import { mergeReleaseEdition, recoverReleaseTracksFromOffline } from './musicReleaseMerge';
import { joinPlayerSession, splitPlayerSession, validatedSegmentKeys, type PlayerQueueSegment, type SegmentedPlayerSession } from './musicPlayerSessionSegments';
import type { SavedCatalogPlaylist } from './musicApi';
import { catalogEntry, compatibleRecording, planCompletion, MAX_CATALOG_PLAYLIST_TRACKS, CATALOG_PLAYLIST_LIMIT_ERROR } from './musicPlaylistCompletion';
import { extractIdbCoverKey, matchesReleaseId } from './musicCoverArt';
import { computeSha256Hex } from './musicSha256';
import {
  buildPlaylistEntryFromRef,
  mergeRecordingPreservingLocal,
  sanitizeCorruptedRecording,
  type PlaylistTrackImportRef,
} from './musicQueueRecording';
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
import type {
  AudiobookBookmarkRecord,
  AudiobookRecord,
  CollaborationMetaRecord,
  EntityAliasRecord,
  ImportLinkRecord,
  LastPlayerSessionRecord,
  ListeningEventRecord,
  ListeningHistoryRecord,
  LyricsCacheRecord,
  PinnedItemRecord,
  PlaylistFolderRecord,
  PodcastEpisodeRecord,
  PodcastProgressRecord,
  PodcastShowRecord,
  PodcastSubscriptionRecord,
  PresavedReleaseRecord,
  RecentSearchRecord,
  RecommendationFeedbackRecord,
  SavedAlbumRecord,
  SavedArtistRecord,
} from '../types/musicHub';

export const MUSIC_OFFLINE_DB_NAME = 'imagex_music_offline_v1';
export const MUSIC_OFFLINE_DB_VERSION = 5;

export const STORE_NAMES = {
  recordings: 'recordings',
  releases: 'releases',
  liked_tracks: 'liked_tracks',
  user_playlists: 'user_playlists',
  offline_index: 'offline_index',
  audio_blobs: 'audio_blobs',
  cover_blobs: 'cover_blobs',
  // Schema v2 stores (Phase 3 / C4)
  listening_history: 'listening_history',
  listening_events: 'listening_events',
  last_player_session: 'last_player_session',
  saved_albums: 'saved_albums',
  saved_artists: 'saved_artists',
  playlist_folders: 'playlist_folders',
  pinned_items: 'pinned_items',
  recent_searches: 'recent_searches',
  import_links: 'import_links',
  entity_aliases: 'entity_aliases',
  recommendation_feedback: 'recommendation_feedback',
  // Schema v3 stores (Phase 7 / F3 / P1)
  podcast_shows: 'podcast_shows',
  podcast_episodes: 'podcast_episodes',
  podcast_subscriptions: 'podcast_subscriptions',
  podcast_progress: 'podcast_progress',
  // Schema v4 stores (Phase 11 / U7)
  lyrics_cache: 'lyrics_cache',
  audiobooks: 'audiobooks',
  audiobook_bookmarks: 'audiobook_bookmarks',
  presaved_releases: 'presaved_releases',
  // Schema v5 stores (Phase 13 / U9)
  collaboration_meta: 'collaboration_meta',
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

export function createPlaylistRecord(
  name: string,
  description = '',
  coverUrl: string | null = null,
  folderId: string | null = null,
): MusicUserPlaylist {
  const now = Date.now();
  return {
    playlist_id: generateId(),
    name: sanitizePlaylistName(name),
    description: (description || '').trim().slice(0, 500),
    folder_id: folderId ?? null,
    cover_blob_key: null,
    cover_url: coverUrl || null,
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

export function resetMusicOfflineDbConnection(): void {
  const pending = dbPromise;
  dbPromise = null;
  if (pending) {
    void pending
      .then((db) => {
        try {
          db.close();
        } catch {
          /* Connection may already be closed. */
        }
      })
      .catch(() => undefined);
  }
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === '[object ArrayBuffer]'
  );
}

function sniffAudioMimeFromBuffer(buf: ArrayBuffer | null | undefined, fallback: string): string {
  if (!buf || buf.byteLength < 12) return fallback;
  const view = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  // ISO BMFF / MP4 / M4A container signature ('ftyp' at bytes 4..7)
  if (view[4] === 0x66 && view[5] === 0x74 && view[6] === 0x79 && view[7] === 0x70) {
    return 'audio/mp4';
  }
  // WebM / Matroska EBML header (1A 45 DF A3)
  if (view[0] === 0x1a && view[1] === 0x45 && view[2] === 0xdf && view[3] === 0xa3) {
    return 'audio/webm';
  }
  // OggS
  if (view[0] === 0x4f && view[1] === 0x67 && view[2] === 0x67 && view[3] === 0x53) {
    return 'audio/ogg';
  }
  // fLaC
  if (view[0] === 0x66 && view[1] === 0x4c && view[2] === 0x61 && view[3] === 0x43) {
    return 'audio/flac';
  }
  return fallback;
}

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
      // Additive v2 stores (C4 / U3)
      if (!db.objectStoreNames.contains(STORE_NAMES.listening_history)) {
        const s = db.createObjectStore(STORE_NAMES.listening_history, { keyPath: 'entity_key' });
        s.createIndex('by_last_played_at', 'last_played_at', { unique: false });
        s.createIndex('by_completed', 'completed', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.listening_events)) {
        const s = db.createObjectStore(STORE_NAMES.listening_events, { keyPath: 'event_id' });
        s.createIndex('by_occurred_at', 'occurred_at', { unique: false });
        s.createIndex('by_entity', 'local_entity_id', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.last_player_session)) {
        db.createObjectStore(STORE_NAMES.last_player_session, { keyPath: 'session_key' });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.saved_albums)) {
        const s = db.createObjectStore(STORE_NAMES.saved_albums, { keyPath: 'album_key' });
        s.createIndex('by_saved_at', 'saved_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.saved_artists)) {
        const s = db.createObjectStore(STORE_NAMES.saved_artists, { keyPath: 'artist_key' });
        s.createIndex('by_followed_at', 'followed_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.playlist_folders)) {
        const s = db.createObjectStore(STORE_NAMES.playlist_folders, { keyPath: 'folder_id' });
        s.createIndex('by_position', 'position', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.pinned_items)) {
        const s = db.createObjectStore(STORE_NAMES.pinned_items, { keyPath: 'pin_key' });
        s.createIndex('by_position', 'position', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.recent_searches)) {
        const s = db.createObjectStore(STORE_NAMES.recent_searches, { keyPath: 'query_norm' });
        s.createIndex('by_searched_at', 'searched_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.import_links)) {
        const s = db.createObjectStore(STORE_NAMES.import_links, { keyPath: 'import_id' });
        s.createIndex('by_playlist_id', 'playlist_id', { unique: false });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.entity_aliases)) {
        const s = db.createObjectStore(STORE_NAMES.entity_aliases, { keyPath: 'ref_key' });
        s.createIndex('by_local_id', 'local_id', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.recommendation_feedback)) {
        const s = db.createObjectStore(STORE_NAMES.recommendation_feedback, { keyPath: 'entity_key' });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      // Additive v3 stores (F3 / P1 — Podcasts RSS)
      if (!db.objectStoreNames.contains(STORE_NAMES.podcast_shows)) {
        const s = db.createObjectStore(STORE_NAMES.podcast_shows, { keyPath: 'podcast_id' });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.podcast_episodes)) {
        const s = db.createObjectStore(STORE_NAMES.podcast_episodes, { keyPath: 'episode_id' });
        s.createIndex('by_podcast_id', 'podcast_id', { unique: false });
        s.createIndex('by_published_at', 'published_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.podcast_subscriptions)) {
        const s = db.createObjectStore(STORE_NAMES.podcast_subscriptions, { keyPath: 'podcast_id' });
        s.createIndex('by_subscribed_at', 'subscribed_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.podcast_progress)) {
        const s = db.createObjectStore(STORE_NAMES.podcast_progress, { keyPath: 'episode_id' });
        s.createIndex('by_podcast_id', 'podcast_id', { unique: false });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      // Additive v4 stores (U7 — Lyrics, Audiobooks .m4b, Pre-save)
      if (!db.objectStoreNames.contains(STORE_NAMES.lyrics_cache)) {
        const s = db.createObjectStore(STORE_NAMES.lyrics_cache, { keyPath: 'recording_id' });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.audiobooks)) {
        const s = db.createObjectStore(STORE_NAMES.audiobooks, { keyPath: 'audiobook_id' });
        s.createIndex('by_updated_at', 'updated_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.audiobook_bookmarks)) {
        const s = db.createObjectStore(STORE_NAMES.audiobook_bookmarks, { keyPath: 'bookmark_id' });
        s.createIndex('by_audiobook_id', 'audiobook_id', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NAMES.presaved_releases)) {
        const s = db.createObjectStore(STORE_NAMES.presaved_releases, { keyPath: 'release_key' });
        s.createIndex('by_release_date', 'release_date', { unique: false });
      }
      // Additive v5 store (U9 — Collaborative Playlist Metadata)
      if (!db.objectStoreNames.contains(STORE_NAMES.collaboration_meta)) {
        db.createObjectStore(STORE_NAMES.collaboration_meta, { keyPath: 'playlist_id' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          /* Ignore close errors during version upgrade. */
        }
        dbPromise = null;
      };
      resolve(db);
    };
    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('indexeddb_open_blocked'));
    };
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

export async function createUserPlaylist(
  name: string,
  description = '',
  coverUrl: string | null = null,
  folderId: string | null = null,
): Promise<MusicUserPlaylist> {
  const playlist = createPlaylistRecord(name, description, coverUrl, folderId);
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

export async function adoptCatalogPlaylist(
  snapshot: SavedCatalogPlaylist,
  completionBaseline?: SavedCatalogPlaylist,
  sourceRecordingIds: readonly (string | null)[] = [],
  baseRevision = 0,
): Promise<{
  playlist: MusicUserPlaylist;
  recordings: MusicRecording[];
  addedCount: number;
  completionCommitted: boolean;
}> {
  if (snapshot.tracks.length > MAX_CATALOG_PLAYLIST_TRACKS) throw new Error(CATALOG_PLAYLIST_LIMIT_ERROR);
  const db = await openMusicOfflineDb();
  const id = snapshot.playlist_id;
  const timestamp = Date.now();
  const proposedIds: string[] = [];
  const repeats = new Map<string, number>();
  for (const [index, track] of snapshot.tracks.entries()) {
    // Preserve IDs of original imports and legacy tombstones with no source metadata.
    if (!completionBaseline || (!track.source_occurrence_id && !track.catalog_source_id)) {
      proposedIds.push(`${id}:${index + 1}`);
      continue;
    }
    const identity = JSON.stringify([track.catalog_source_id, track.release_id, track.recording.version_tag]);
    const ordinal = (repeats.get(identity) ?? 0) + 1;
    repeats.set(identity, ordinal);
    const bytes = new TextEncoder().encode(JSON.stringify([id, track.source_occurrence_id || [identity, ordinal]]));
    proposedIds.push('occ:' + await computeSha256Hex(bytes.buffer));
  }
  const created = completionBaseline ? undefined : createPlaylistRecord(snapshot.name, snapshot.description, snapshot.cover_url);
  const tx = db.transaction([STORE_NAMES.user_playlists, STORE_NAMES.recordings], 'readwrite');
  const done = txDone(tx);
  const playlists = tx.objectStore(STORE_NAMES.user_playlists);
  const tracks = tx.objectStore(STORE_NAMES.recordings);
  const recordings: MusicRecording[] = [];
  try {
    const existing = await reqToPromise<MusicUserPlaylist | undefined>(playlists.get(id));
    let playlist: MusicUserPlaylist;
    let additions = snapshot.tracks;
    if (completionBaseline) {
      if (!existing) throw new Error('catalog_playlist_baseline_changed');
      // Read and plan against the latest state inside the same transaction, including edits during fetch.
      const plan = planCompletion(completionBaseline, existing, snapshot, sourceRecordingIds, timestamp, proposedIds);
      if (plan.kind === 'conflict') throw new Error(plan.reason);
      if (plan.kind === 'no_change') {
        await done;
        return { playlist: existing, recordings, addedCount: 0, completionCommitted: false };
      }
      additions = plan.additions;
      playlist = {
        ...existing, entries: plan.entries, updated_at: timestamp, sourceMap: plan.sourceMap,
        removedSourceKeys: plan.removedSourceKeys,
        completionPending: {
          mutationId: crypto.getRandomValues(new Uint32Array(4)).join('-'),
          baseRevision: existing.completionPending?.baseRevision ?? baseRevision,
          recordingIds: [...(existing.completionPending?.recordingIds ?? [])],
        },
      };
    } else if (existing) {
      await done;
      return { playlist: existing, recordings, addedCount: 0, completionCommitted: false };
    } else {
      playlist = { ...created!, playlist_id: id, updated_at: timestamp,
        entries: additions.map((track, i) => catalogEntry(track, proposedIds[i], i + 1, timestamp + i)) };
    }
    for (const { recording } of additions) {
      const prior = await reqToPromise<MusicRecording | undefined>(tracks.get(recording.recording_id));
      if (!prior) {
        tracks.add(recording);
        recordings.push(recording);
      } else if (completionBaseline && !compatibleRecording(prior, recording)) {
        throw new Error('catalog_playlist_recording_mismatch');
      }
    }
    if (playlist.completionPending) {
      playlist.completionPending.recordingIds.push(...recordings.map(r => r.recording_id));
    }
    if (existing) playlists.put(playlist);
    else playlists.add(playlist);
    await done;
    return { playlist, recordings, addedCount: additions.length, completionCommitted: Boolean(completionBaseline) };
  } catch (error) {
    try { tx.abort(); } catch { /* already aborted */ }
    await done.catch(() => undefined);
    throw error;
  }
}

export async function acknowledgePlaylistCompletion(playlistId: string, mutationId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  const done = txDone(tx);
  const store = tx.objectStore(STORE_NAMES.user_playlists);
  const item = await reqToPromise<MusicUserPlaylist | undefined>(store.get(playlistId));
  if (item?.completionPending?.mutationId === mutationId) {
    delete item.completionPending;
    store.put(item);
  }
  await done;
}

export async function updateUserPlaylist(
  playlistId: string,
  changes: {
    name?: string;
    description?: string;
    cover_url?: string | null;
    folder_id?: string | null;
    entries?: MusicPlaylistEntry[];
    removed_entry_ids?: string[];
  },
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
    cover_url: changes.cover_url !== undefined ? changes.cover_url : (existing.cover_url ?? null),
    folder_id: changes.folder_id !== undefined ? changes.folder_id : (existing.folder_id ?? null),
    entries:
      changes.entries !== undefined
        ? changes.entries.map((entry, idx) => ({ ...entry, playlist_position: idx + 1 }))
        : existing.entries,
    removed_entry_ids:
      changes.removed_entry_ids !== undefined
        ? Array.from(new Set(changes.removed_entry_ids.filter((x) => typeof x === 'string' && x.trim())))
        : existing.removed_entry_ids,
    updated_at: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

/** Remove against the latest committed playlist in the same transaction. */
export async function removeUserPlaylistEntry(playlistId: string, entryId: string): Promise<MusicUserPlaylist | null> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.user_playlists, 'readwrite');
  const done = txDone(tx);
  const store = tx.objectStore(STORE_NAMES.user_playlists);
  const existing = await reqToPromise<MusicUserPlaylist | undefined>(store.get(playlistId));
  if (!existing || !existing.entries.some(entry => entry.entry_id === entryId)) {
    await done;
    return null;
  }
  const updated: MusicUserPlaylist = {
    ...existing,
    entries: existing.entries.filter(entry => entry.entry_id !== entryId)
      .map((entry, index) => ({ ...entry, playlist_position: index + 1 })),
    removed_entry_ids: Array.from(new Set([...(existing.removed_entry_ids ?? []), entryId])),
    updated_at: Date.now(),
  };
  store.put(updated);
  await done;
  return updated;
}

export const RECORDINGS_SANITIZED_FLAG_KEY = 'imagex_music_recordings_sanitized_v1';

export interface PlaylistTracksWriteReport {
  playlist: MusicUserPlaylist;
  upsertedRecordings: MusicRecording[];
}

async function mergeUpsertRecordingsInTx(
  recStore: IDBObjectStore,
  recordingsToUpsert: readonly MusicRecording[],
): Promise<MusicRecording[]> {
  const upserted: MusicRecording[] = [];
  const seen = new Set<string>();
  for (const incoming of recordingsToUpsert) {
    if (!incoming?.recording_id || seen.has(incoming.recording_id)) continue;
    seen.add(incoming.recording_id);
    const rawExisting: unknown = await reqToPromise(recStore.get(incoming.recording_id));
    const { recording: sanitizedExisting, repaired } = rawExisting
      ? sanitizeCorruptedRecording(rawExisting)
      : { recording: null, repaired: false };
    const { merged, changed } = mergeRecordingPreservingLocal(sanitizedExisting, incoming);
    if (changed || repaired) {
      recStore.put(merged);
      upserted.push(merged);
    }
  }
  return upserted;
}

export async function bulkImportPlaylistTracksWithReport(
  playlistId: string,
  recordingsToUpsert: MusicRecording[],
  orderedRefs: Array<PlaylistTrackImportRef>,
): Promise<PlaylistTracksWriteReport> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.recordings, STORE_NAMES.user_playlists], 'readwrite');
  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const plStore = tx.objectStore(STORE_NAMES.user_playlists);
  const existing: MusicUserPlaylist | undefined = await reqToPromise(plStore.get(playlistId));
  if (!existing) {
    try { tx.abort(); } catch { /* ignore */ }
    throw new Error('playlist_not_found');
  }
  const upsertedRecordings = await mergeUpsertRecordingsInTx(recStore, recordingsToUpsert);
  const now = Date.now();
  const nextEntries: MusicPlaylistEntry[] = [
    ...existing.entries,
    ...orderedRefs.map((ref, i) =>
      buildPlaylistEntryFromRef(ref, generateId(), existing.entries.length + i + 1, now + i),
    ),
  ].map((entry, idx) => ({ ...entry, playlist_position: idx + 1 }));
  const updated: MusicUserPlaylist = {
    ...existing,
    entries: nextEntries,
    updated_at: Date.now(),
  };
  plStore.put(updated);
  await txDone(tx);
  return { playlist: updated, upsertedRecordings };
}

export async function bulkImportPlaylistTracks(
  playlistId: string,
  recordingsToUpsert: MusicRecording[],
  orderedRefs: Array<PlaylistTrackImportRef>,
): Promise<MusicUserPlaylist> {
  const report = await bulkImportPlaylistTracksWithReport(playlistId, recordingsToUpsert, orderedRefs);
  return report.playlist;
}

export async function createPlaylistWithTracks(
  name: string,
  description: string,
  recordingsToUpsert: MusicRecording[],
  orderedRefs: Array<PlaylistTrackImportRef>,
  coverUrl: string | null = null,
  folderId: string | null = null,
): Promise<PlaylistTracksWriteReport> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.recordings, STORE_NAMES.user_playlists], 'readwrite');
  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const plStore = tx.objectStore(STORE_NAMES.user_playlists);
  const upsertedRecordings = await mergeUpsertRecordingsInTx(recStore, recordingsToUpsert);
  const basePlaylist = createPlaylistRecord(name, description, coverUrl, folderId);
  const now = Date.now();
  const entries: MusicPlaylistEntry[] = orderedRefs.map((ref, i) =>
    buildPlaylistEntryFromRef(ref, generateId(), i + 1, now + i),
  );
  const playlist: MusicUserPlaylist = {
    ...basePlaylist,
    entries,
    updated_at: now,
  };
  plStore.put(playlist);
  await txDone(tx);
  return { playlist, upsertedRecordings };
}

export async function mergeUpsertRecordingSafe(
  incoming: MusicRecording,
): Promise<{ recording: MusicRecording; changed: boolean }> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recordings, 'readwrite');
  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const rawExisting: unknown = await reqToPromise(recStore.get(incoming.recording_id));
  const { recording: sanitizedExisting, repaired } = rawExisting
    ? sanitizeCorruptedRecording(rawExisting)
    : { recording: null, repaired: false };
  const { merged, changed } = mergeRecordingPreservingLocal(sanitizedExisting, incoming);
  if (changed || repaired) {
    recStore.put(merged);
  }
  await txDone(tx);
  return { recording: merged, changed: changed || repaired };
}

function waitIdleChunk(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: 250 });
      return;
    }
    setTimeout(resolve, 16);
  });
}

export async function repairCorruptedRecordings(opts?: {
  isSafeModeActive?: () => boolean;
  chunkSize?: number;
}): Promise<{ scanned: number; repairedRecordings: MusicRecording[]; deferred: boolean }> {
  if (opts?.isSafeModeActive?.()) {
    return { scanned: 0, repairedRecordings: [], deferred: true };
  }
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(RECORDINGS_SANITIZED_FLAG_KEY) === '1') {
      return { scanned: 0, repairedRecordings: [], deferred: false };
    }
  } catch {
    // Ignore restricted storage access
  }
  const db = await openMusicOfflineDb();
  const readTx = db.transaction(STORE_NAMES.recordings, 'readonly');
  const allKeys = await reqToPromise<IDBValidKey[]>(readTx.objectStore(STORE_NAMES.recordings).getAllKeys());
  const chunkSize = Math.max(1, opts?.chunkSize ?? 25);
  const repairedRecordings: MusicRecording[] = [];
  let scanned = 0;

  for (let i = 0; i < allKeys.length; i += chunkSize) {
    if (opts?.isSafeModeActive?.()) {
      return { scanned, repairedRecordings, deferred: true };
    }
    const chunk = allKeys.slice(i, i + chunkSize);
    const tx = db.transaction(STORE_NAMES.recordings, 'readwrite');
    const recStore = tx.objectStore(STORE_NAMES.recordings);
    for (const key of chunk) {
      const raw: unknown = await reqToPromise(recStore.get(key));
      scanned += 1;
      if (!raw) continue;
      const { recording, repaired } = sanitizeCorruptedRecording(raw);
      if (recording && repaired) {
        recStore.put(recording);
        repairedRecordings.push(recording);
      }
    }
    await txDone(tx);
    if (i + chunkSize < allKeys.length) {
      await waitIdleChunk();
    }
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RECORDINGS_SANITIZED_FLAG_KEY, '1');
    }
  } catch {
    // Ignore restricted storage access
  }
  return { scanned, repairedRecordings, deferred: false };
}

export async function replacePlaylistSnapshot(
  playlistId: string,
  payload: {
    name?: string;
    description?: string;
    cover_url?: string | null;
    recordingsToUpsert: MusicRecording[];
    orderedRefs: Array<{ recording_id: string; release_id: string | null }>;
  },
): Promise<MusicUserPlaylist> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.recordings, STORE_NAMES.user_playlists], 'readwrite');
  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const plStore = tx.objectStore(STORE_NAMES.user_playlists);
  const existing: MusicUserPlaylist | undefined = await reqToPromise(plStore.get(playlistId));
  if (!existing) {
    throw new Error('playlist_not_found');
  }
  for (const rec of payload.recordingsToUpsert) {
    recStore.put(rec);
  }
  const now = Date.now();
  const nextEntries: MusicPlaylistEntry[] = payload.orderedRefs.map((ref, idx) => ({
    entry_id: generateId(),
    recording_id: ref.recording_id,
    release_id: ref.release_id,
    playlist_position: idx + 1,
    added_at: now + idx,
  }));
  const updated: MusicUserPlaylist = {
    ...existing,
    name: payload.name !== undefined && payload.name.trim() ? sanitizePlaylistName(payload.name) : existing.name,
    description:
      payload.description !== undefined ? payload.description.trim().slice(0, 500) : existing.description,
    cover_url: payload.cover_url !== undefined ? payload.cover_url : (existing.cover_url ?? null),
    entries: nextEntries,
    updated_at: now,
  };
  plStore.put(updated);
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

export interface SyncDbEntityInput {
  entity_type:
    | 'recording'
    | 'playlist'
    | 'liked_track'
    | 'saved_album'
    | 'saved_artist'
    | 'playlist_folder'
    | 'pinned_item';
  entity_id: string;
  payload: Record<string, unknown> | null;
  deleted: boolean;
}

/**
 * Apply synced library entities to IndexedDB while STRICTLY isolating offline stores:
 * NEVER mutates `offline_index`, `audio_blobs`, or `cover_blobs` (reads `offline_index`
 * solely to prevent tombstones from deleting metadata of locally downloaded tracks),
 * and ALWAYS preserves any existing local `cover_blob_key`.
 */
export async function applySyncedEntitiesDb(
  entities: readonly SyncDbEntityInput[],
): Promise<void> {
  if (!entities.length) return;
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [
      STORE_NAMES.recordings,
      STORE_NAMES.user_playlists,
      STORE_NAMES.liked_tracks,
      STORE_NAMES.saved_albums,
      STORE_NAMES.saved_artists,
      STORE_NAMES.playlist_folders,
      STORE_NAMES.pinned_items,
      STORE_NAMES.offline_index,
    ],
    'readwrite',
  );

  const recStore = tx.objectStore(STORE_NAMES.recordings);
  const plStore = tx.objectStore(STORE_NAMES.user_playlists);
  const likeStore = tx.objectStore(STORE_NAMES.liked_tracks);
  const albStore = tx.objectStore(STORE_NAMES.saved_albums);
  const artStore = tx.objectStore(STORE_NAMES.saved_artists);
  const fldStore = tx.objectStore(STORE_NAMES.playlist_folders);
  const pinStore = tx.objectStore(STORE_NAMES.pinned_items);
  const offStore = tx.objectStore(STORE_NAMES.offline_index);

  for (const ent of entities) {
    if (!ent || !ent.entity_id) continue;
    const id = ent.entity_id;
    switch (ent.entity_type) {
      case 'recording': {
        if (ent.deleted) {
          const localOffline = (await reqToPromise(offStore.get(id))) as OfflineIndexRecord | undefined;
          if (!localOffline) {
            recStore.delete(id);
          }
        } else if (ent.payload) {
          const existing = (await reqToPromise(recStore.get(id))) as MusicRecording | undefined;
          const merged: MusicRecording = {
            ...(existing || {}),
            ...(ent.payload as unknown as MusicRecording),
            recording_id: id,
          };
          recStore.put(merged);
        }
        break;
      }
      case 'playlist': {
        if (ent.deleted) {
          plStore.delete(id);
        } else if (ent.payload) {
          const existing = (await reqToPromise(plStore.get(id))) as MusicUserPlaylist | undefined;
          const incoming = ent.payload as unknown as MusicUserPlaylist;
          const merged: MusicUserPlaylist = {
            ...incoming,
            playlist_id: id,
            cover_blob_key: existing?.cover_blob_key ?? null,
            folder_id: incoming.folder_id ?? null,
            entries: Array.isArray(incoming.entries) ? incoming.entries : [],
          };
          plStore.put(merged);
        }
        break;
      }
      case 'liked_track': {
        if (ent.deleted) {
          likeStore.delete(id);
        } else if (ent.payload) {
          const incoming = ent.payload as unknown as LikedTrackRecord;
          likeStore.put({ ...incoming, recording_id: id });
        }
        break;
      }
      case 'saved_album': {
        if (ent.deleted) {
          albStore.delete(id);
        } else if (ent.payload) {
          const existing = (await reqToPromise(albStore.get(id))) as SavedAlbumRecord | undefined;
          const incoming = ent.payload as unknown as SavedAlbumRecord;
          albStore.put({
            ...incoming,
            album_key: id,
            cover_blob_key: existing?.cover_blob_key ?? null,
          });
        }
        break;
      }
      case 'saved_artist': {
        if (ent.deleted) {
          artStore.delete(id);
        } else if (ent.payload) {
          const incoming = ent.payload as unknown as SavedArtistRecord;
          artStore.put({ ...incoming, artist_key: id });
        }
        break;
      }
      case 'playlist_folder': {
        if (ent.deleted) {
          fldStore.delete(id);
        } else if (ent.payload) {
          const incoming = ent.payload as unknown as PlaylistFolderRecord;
          fldStore.put({ ...incoming, folder_id: id });
        }
        break;
      }
      case 'pinned_item': {
        if (ent.deleted) {
          pinStore.delete(id);
        } else if (ent.payload) {
          const existing = (await reqToPromise(pinStore.get(id))) as PinnedItemRecord | undefined;
          const incoming = ent.payload as unknown as PinnedItemRecord;
          pinStore.put({
            ...incoming,
            pin_key: id,
            cover_blob_key: existing?.cover_blob_key ?? null,
          });
        }
        break;
      }
    }
  }

  await txDone(tx);
}

// ── Schema v2 CRUD Helpers (inserted ABOVE removeOfflineTrack per §0.2) ───────

const MAX_LISTENING_HISTORY = 100;
const MAX_LISTENING_EVENTS = 1000;
const MAX_PINNED_ITEMS = 4;
const MAX_RECENT_SEARCHES = 12;

export async function upsertListeningHistory(record: ListeningHistoryRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.listening_history, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.listening_history);
  store.put(record);
  const all: ListeningHistoryRecord[] = await reqToPromise(store.getAll());
  if (all.length > MAX_LISTENING_HISTORY) {
    const sorted = all.sort((a, b) => b.last_played_at - a.last_played_at);
    for (const stale of sorted.slice(MAX_LISTENING_HISTORY)) {
      store.delete(stale.entity_key);
    }
  }
  await txDone(tx);
}

export async function listListeningHistory(): Promise<ListeningHistoryRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.listening_history, 'readonly');
  const rows: ListeningHistoryRecord[] = await reqToPromise(
    tx.objectStore(STORE_NAMES.listening_history).getAll(),
  );
  return rows.sort((a, b) => b.last_played_at - a.last_played_at);
}

export function clearListeningHistoryAndEvents(): Promise<void> {
  return serializeSessionWrite(clearHistoryTransaction);
}

async function clearHistoryTransaction(): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [STORE_NAMES.listening_history, STORE_NAMES.listening_events, STORE_NAMES.last_player_session],
    'readwrite',
  );
  tx.objectStore(STORE_NAMES.listening_history).clear();
  tx.objectStore(STORE_NAMES.listening_events).clear();
  tx.objectStore(STORE_NAMES.last_player_session).clear();
  await txDone(tx);
  lastQueues = undefined;
}

export async function appendListeningEvent(record: ListeningEventRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.listening_events, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.listening_events);
  store.put(record);
  const all: ListeningEventRecord[] = await reqToPromise(store.getAll());
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const valid = all.filter((e) => e.occurred_at >= cutoff).sort((a, b) => b.occurred_at - a.occurred_at);
  for (const e of all) {
    if (e.occurred_at < cutoff) store.delete(e.event_id);
  }
  if (valid.length > MAX_LISTENING_EVENTS) {
    for (const extra of valid.slice(MAX_LISTENING_EVENTS)) {
      store.delete(extra.event_id);
    }
  }
  await txDone(tx);
}

export async function listListeningEvents(): Promise<ListeningEventRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.listening_events, 'readonly');
  const rows: ListeningEventRecord[] = await reqToPromise(
    tx.objectStore(STORE_NAMES.listening_events).getAll(),
  );
  return rows.sort((a, b) => b.occurred_at - a.occurred_at);
}

let sessionWrites = Promise.resolve();
let lastQueues: Pick<LastPlayerSessionRecord, 'userQueue' | 'contextQueue' | 'contextBaseOrder'> & {
  generation: string;
} | undefined;

function serializeSessionWrite(write: () => Promise<void>): Promise<void> {
  const result = sessionWrites.then(write);
  sessionWrites = result.catch(() => undefined);
  return result;
}

async function sessionTransaction<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, previous?: SegmentedPlayerSession) => Promise<T>,
): Promise<T> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.last_player_session, mode);
  const done = txDone(tx);
  try {
    const store = tx.objectStore(STORE_NAMES.last_player_session);
    const header = await reqToPromise<SegmentedPlayerSession | undefined>(store.get('active'));
    const result = await work(store, header);
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* request already aborted */ }
    await done.catch(() => undefined);
    throw error;
  }
}

export function saveLastPlayerSession(session: LastPlayerSessionRecord, allowed = () => true): Promise<void> {
  return serializeSessionWrite(async () => {
    if (!allowed()) return;
    const { userQueue, contextQueue, contextBaseOrder } = session;
    const cached = lastQueues;
    const unchanged = cached && cached.userQueue === userQueue && cached.contextQueue === contextQueue &&
      cached.contextBaseOrder === contextBaseOrder;
    const next = { ...session, session_key: 'active' as const, updated_at: Date.now() };
    const parts = unchanged ? null : splitPlayerSession(next);
    const generation = await sessionTransaction('readwrite', async (store, previous) => {
      if (!allowed()) return;
      const keys = validatedSegmentKeys(previous);
      if (unchanged && previous?.segment_generation === cached.generation) {
        store.put({ ...previous, ...next, userQueue: [], contextQueue: [], contextBaseOrder: [] });
        return cached.generation;
      }
      // Another tab can replace the header between position checkpoints.
      const { header, segments } = parts ?? splitPlayerSession(next);
      for (const segment of segments) store.put(segment);
      for (const key of keys.slice(segments.length)) store.delete(key);
      store.put(header);
      return header.segment_generation;
    });
    if (generation) lastQueues = { generation, userQueue, contextQueue, contextBaseOrder };
  });
}

export async function getLastPlayerSession(): Promise<LastPlayerSessionRecord | undefined> {
  await sessionWrites;
  return sessionTransaction('readonly', async (store, header) => {
    if (!header) return undefined;
    const segments = await Promise.all(validatedSegmentKeys(header).map(key =>
      reqToPromise<PlayerQueueSegment | undefined>(store.get(key))));
    return joinPlayerSession(header, segments);
  });
}

export function clearLastPlayerSession(): Promise<void> {
  return serializeSessionWrite(async () => {
    await sessionTransaction('readwrite', async (store, previous) => {
      for (const key of validatedSegmentKeys(previous)) store.delete(key);
      store.delete('active');
    });
    lastQueues = undefined;
  });
}

export async function toggleSavedAlbum(record: SavedAlbumRecord): Promise<boolean> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_albums, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.saved_albums);
  const existing = await reqToPromise(store.get(record.album_key));
  let saved = false;
  if (existing) {
    store.delete(record.album_key);
    saved = false;
  } else {
    store.put(record);
    saved = true;
  }
  await txDone(tx);
  return saved;
}

export async function deleteSavedAlbumKeys(keys: string[]): Promise<void> {
  const clean = keys.map((k) => k.trim()).filter(Boolean);
  if (!clean.length) return;
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_albums, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.saved_albums);
  for (const key of clean) store.delete(key);
  await txDone(tx);
}

export async function deleteReleaseRecord(releaseId: string): Promise<void> {
  const rid = releaseId.trim();
  if (!rid) return;
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.releases, 'readwrite');
  tx.objectStore(STORE_NAMES.releases).delete(rid);
  await txDone(tx);
}

export async function listSavedAlbums(): Promise<SavedAlbumRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_albums, 'readonly');
  const rows: SavedAlbumRecord[] = await reqToPromise(tx.objectStore(STORE_NAMES.saved_albums).getAll());
  return rows.sort((a, b) => b.saved_at - a.saved_at);
}

export async function toggleSavedArtist(record: SavedArtistRecord): Promise<boolean> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_artists, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.saved_artists);
  const existing = await reqToPromise(store.get(record.artist_key));
  let followed = false;
  if (existing) {
    store.delete(record.artist_key);
    followed = false;
  } else {
    store.put(record);
    followed = true;
  }
  await txDone(tx);
  return followed;
}

export async function listSavedArtists(): Promise<SavedArtistRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_artists, 'readonly');
  const rows: SavedArtistRecord[] = await reqToPromise(tx.objectStore(STORE_NAMES.saved_artists).getAll());
  return rows.sort((a, b) => b.followed_at - a.followed_at);
}

export async function toggleSavedArtistNotifications(record: SavedArtistRecord): Promise<SavedArtistRecord> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.saved_artists, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.saved_artists);
  const existing: SavedArtistRecord | undefined = await reqToPromise(store.get(record.artist_key));
  const next = { ...(existing ?? record), notify_releases: !existing?.notify_releases };
  store.put(next);
  await txDone(tx);
  return next;
}

export async function putPlaylistFolder(folder: PlaylistFolderRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.playlist_folders, 'readwrite');
  tx.objectStore(STORE_NAMES.playlist_folders).put(folder);
  await txDone(tx);
}

export async function deletePlaylistFolder(folderId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.playlist_folders, 'readwrite');
  tx.objectStore(STORE_NAMES.playlist_folders).delete(folderId);
  await txDone(tx);
}

export async function listPlaylistFolders(): Promise<PlaylistFolderRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.playlist_folders, 'readonly');
  const rows: PlaylistFolderRecord[] = await reqToPromise(
    tx.objectStore(STORE_NAMES.playlist_folders).getAll(),
  );
  return rows.sort((a, b) => a.position - b.position);
}

export async function togglePinnedItem(record: PinnedItemRecord): Promise<PinnedItemRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.pinned_items, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.pinned_items);
  const existing: PinnedItemRecord[] = await reqToPromise(store.getAll());
  const already = existing.find((p) => p.pin_key === record.pin_key);
  let next: PinnedItemRecord[];
  if (already) {
    store.delete(record.pin_key);
    next = existing.filter((p) => p.pin_key !== record.pin_key);
  } else {
    if (existing.length >= MAX_PINNED_ITEMS) {
      throw new Error('max_pinned_items_reached');
    }
    const toPut = { ...record, position: existing.length };
    store.put(toPut);
    next = [...existing, toPut];
  }
  const normalized = next
    .sort((a, b) => a.position - b.position)
    .map((item, idx) => ({ ...item, position: idx }));
  for (const item of normalized) store.put(item);
  await txDone(tx);
  return normalized;
}

export async function listPinnedItems(): Promise<PinnedItemRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.pinned_items, 'readonly');
  const rows: PinnedItemRecord[] = await reqToPromise(tx.objectStore(STORE_NAMES.pinned_items).getAll());
  return rows.sort((a, b) => a.position - b.position);
}

export async function putRecentSearch(record: RecentSearchRecord): Promise<RecentSearchRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recent_searches, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.recent_searches);
  store.put(record);
  const all: RecentSearchRecord[] = await reqToPromise(store.getAll());
  const sorted = all.sort((a, b) => b.searched_at - a.searched_at);
  for (const stale of sorted.slice(MAX_RECENT_SEARCHES)) {
    store.delete(stale.query_norm);
  }
  await txDone(tx);
  return sorted.slice(0, MAX_RECENT_SEARCHES);
}

export async function deleteRecentSearch(queryNorm: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recent_searches, 'readwrite');
  tx.objectStore(STORE_NAMES.recent_searches).delete(queryNorm);
  await txDone(tx);
}

export async function clearRecentSearches(): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recent_searches, 'readwrite');
  tx.objectStore(STORE_NAMES.recent_searches).clear();
  await txDone(tx);
}

export async function listRecentSearches(): Promise<RecentSearchRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recent_searches, 'readonly');
  const rows: RecentSearchRecord[] = await reqToPromise(
    tx.objectStore(STORE_NAMES.recent_searches).getAll(),
  );
  return rows.sort((a, b) => b.searched_at - a.searched_at);
}

export async function putImportLink(record: ImportLinkRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.import_links, 'readwrite');
  tx.objectStore(STORE_NAMES.import_links).put(record);
  await txDone(tx);
}

export async function listImportLinks(): Promise<ImportLinkRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.import_links, 'readonly');
  const rows: ImportLinkRecord[] = await reqToPromise(tx.objectStore(STORE_NAMES.import_links).getAll());
  return rows.sort((a, b) => b.updated_at - a.updated_at);
}

export async function putEntityAlias(record: EntityAliasRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.entity_aliases, 'readwrite');
  tx.objectStore(STORE_NAMES.entity_aliases).put(record);
  await txDone(tx);
}

export async function listEntityAliases(): Promise<EntityAliasRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.entity_aliases, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.entity_aliases).getAll());
}

export async function putRecommendationFeedback(record: RecommendationFeedbackRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recommendation_feedback, 'readwrite');
  tx.objectStore(STORE_NAMES.recommendation_feedback).put(record);
  await txDone(tx);
}

export async function deleteRecommendationFeedback(entityKey: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recommendation_feedback, 'readwrite');
  tx.objectStore(STORE_NAMES.recommendation_feedback).delete(entityKey);
  await txDone(tx);
}

export async function listRecommendationFeedback(): Promise<RecommendationFeedbackRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.recommendation_feedback, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.recommendation_feedback).getAll());
}

// ── Schema v3 Podcast CRUD Helpers (STRICTLY ABOVE removeOfflineTrack!) ───────

export async function putPodcastShow(record: PodcastShowRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_shows, 'readwrite');
  tx.objectStore(STORE_NAMES.podcast_shows).put(record);
  await txDone(tx);
}

export async function listPodcastShows(): Promise<PodcastShowRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_shows, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.podcast_shows).getAll());
}

export async function putPodcastEpisodes(records: PodcastEpisodeRecord[]): Promise<void> {
  if (records.length === 0) return;
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_episodes, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.podcast_episodes);
  for (const rec of records) {
    const existing: PodcastEpisodeRecord | undefined = await reqToPromise(store.get(rec.episode_id));
    store.put({
      ...rec,
      offline_blob_key: rec.offline_blob_key !== undefined ? rec.offline_blob_key : (existing?.offline_blob_key ?? null),
      offline_byte_size: rec.offline_byte_size !== undefined ? rec.offline_byte_size : (existing?.offline_byte_size ?? null),
      offline_saved_at: rec.offline_saved_at !== undefined ? rec.offline_saved_at : (existing?.offline_saved_at ?? null),
    });
  }
  await txDone(tx);
}

export async function listPodcastEpisodes(): Promise<PodcastEpisodeRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_episodes, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.podcast_episodes).getAll());
}

export async function saveOfflinePodcastEpisode(
  episode: PodcastEpisodeRecord,
  audioBlob: StoredAudioBlob,
): Promise<PodcastEpisodeRecord> {
  const audioBuffer = await audioBlob.blob.arrayBuffer();
  const rawAudio: RawStoredAudioRecord = {
    blob_key: audioBlob.blob_key,
    data: audioBuffer,
    mime_type: audioBlob.mime_type,
    byte_size: audioBlob.byte_size,
    sha256: audioBlob.sha256,
  };
  const updated: PodcastEpisodeRecord = {
    ...episode,
    offline_blob_key: audioBlob.blob_key,
    offline_byte_size: audioBlob.byte_size,
    offline_saved_at: Date.now(),
    updated_at: Date.now(),
  };
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.audio_blobs, STORE_NAMES.podcast_episodes], 'readwrite');
  tx.objectStore(STORE_NAMES.audio_blobs).put(rawAudio);
  tx.objectStore(STORE_NAMES.podcast_episodes).put(updated);
  await txDone(tx);
  return updated;
}

export async function removeOfflinePodcastEpisode(episodeId: string): Promise<PodcastEpisodeRecord | null> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [STORE_NAMES.audio_blobs, STORE_NAMES.podcast_episodes, STORE_NAMES.offline_index],
    'readwrite',
  );
  const epStore = tx.objectStore(STORE_NAMES.podcast_episodes);
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const existing: PodcastEpisodeRecord | undefined = await reqToPromise(epStore.get(episodeId));
  if (!existing) {
    await txDone(tx);
    return null;
  }
  const blobKeyToCheck = existing.offline_blob_key ?? null;
  const updated: PodcastEpisodeRecord = {
    ...existing,
    offline_blob_key: null,
    offline_byte_size: null,
    offline_saved_at: null,
    updated_at: Date.now(),
  };
  epStore.put(updated);
  if (blobKeyToCheck) {
    const [allEpisodes, allOffline]: [PodcastEpisodeRecord[], OfflineIndexRecord[]] = await Promise.all([
      reqToPromise(epStore.getAll()),
      reqToPromise(idxStore.getAll()),
    ]);
    const stillReferencedInEpisodes = allEpisodes.some(
      (ep) => ep.episode_id !== episodeId && ep.offline_blob_key === blobKeyToCheck,
    );
    const stillReferencedInTracks = allOffline.some(
      (item) => item.blob_key === blobKeyToCheck,
    );
    if (!stillReferencedInEpisodes && !stillReferencedInTracks) {
      tx.objectStore(STORE_NAMES.audio_blobs).delete(blobKeyToCheck);
    }
  }
  await txDone(tx);
  return updated;
}

export async function putPodcastSubscription(record: PodcastSubscriptionRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_subscriptions, 'readwrite');
  tx.objectStore(STORE_NAMES.podcast_subscriptions).put(record);
  await txDone(tx);
}

export async function deletePodcastSubscription(podcastId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_subscriptions, 'readwrite');
  tx.objectStore(STORE_NAMES.podcast_subscriptions).delete(podcastId);
  await txDone(tx);
}

export async function listPodcastSubscriptions(): Promise<PodcastSubscriptionRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_subscriptions, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.podcast_subscriptions).getAll());
}

export async function putPodcastProgress(record: PodcastProgressRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_progress, 'readwrite');
  tx.objectStore(STORE_NAMES.podcast_progress).put(record);
  await txDone(tx);
}

export async function listPodcastProgress(): Promise<PodcastProgressRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.podcast_progress, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.podcast_progress).getAll());
}

// ── Schema v4 CRUD (Phase 11 / U7 — Strictly ABOVE removeOfflineTrack!) ───────

export async function putLyricsCache(record: LyricsCacheRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.lyrics_cache, 'readwrite');
  tx.objectStore(STORE_NAMES.lyrics_cache).put(record);
  await txDone(tx);
}

export async function getLyricsCache(recordingId: string): Promise<LyricsCacheRecord | undefined> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.lyrics_cache, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.lyrics_cache).get(recordingId));
}

export async function listLyricsCache(): Promise<LyricsCacheRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.lyrics_cache, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.lyrics_cache).getAll());
}

export async function putAudiobook(record: AudiobookRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobooks, 'readwrite');
  tx.objectStore(STORE_NAMES.audiobooks).put(record);
  await txDone(tx);
}

export async function listAudiobooks(): Promise<AudiobookRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobooks, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.audiobooks).getAll());
}

export async function deleteAudiobook(audiobookId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobooks, 'readwrite');
  tx.objectStore(STORE_NAMES.audiobooks).delete(audiobookId);
  await txDone(tx);
}

export async function putAudiobookBookmark(record: AudiobookBookmarkRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobook_bookmarks, 'readwrite');
  tx.objectStore(STORE_NAMES.audiobook_bookmarks).put(record);
  await txDone(tx);
}

export async function listAudiobookBookmarks(): Promise<AudiobookBookmarkRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobook_bookmarks, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.audiobook_bookmarks).getAll());
}

export async function deleteAudiobookBookmark(bookmarkId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.audiobook_bookmarks, 'readwrite');
  tx.objectStore(STORE_NAMES.audiobook_bookmarks).delete(bookmarkId);
  await txDone(tx);
}

export async function putPresavedRelease(record: PresavedReleaseRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.presaved_releases, 'readwrite');
  tx.objectStore(STORE_NAMES.presaved_releases).put(record);
  await txDone(tx);
}

export async function listPresavedReleases(): Promise<PresavedReleaseRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.presaved_releases, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.presaved_releases).getAll());
}

export async function deletePresavedRelease(releaseKey: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.presaved_releases, 'readwrite');
  tx.objectStore(STORE_NAMES.presaved_releases).delete(releaseKey);
  await txDone(tx);
}

// ── Schema v5 CRUD (Phase 13 / U9 — Strictly ABOVE removeOfflineTrack!) ───────

export async function putCollaborationMeta(record: CollaborationMetaRecord): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.collaboration_meta, 'readwrite');
  tx.objectStore(STORE_NAMES.collaboration_meta).put(record);
  await txDone(tx);
}

export async function listCollaborationMeta(): Promise<CollaborationMetaRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.collaboration_meta, 'readonly');
  return reqToPromise(tx.objectStore(STORE_NAMES.collaboration_meta).getAll());
}

export async function deleteCollaborationMeta(playlistId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.collaboration_meta, 'readwrite');
  tx.objectStore(STORE_NAMES.collaboration_meta).delete(playlistId);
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
  const normalizedCover = coverBlob
    ? await normalizeCoverBlobWithMeta(coverBlob.blob, coverBlob.width, coverBlob.height)
    : null;
  const coverBuffer = normalizedCover ? await normalizedCover.blob.arrayBuffer() : null;

  const rawAudio: RawStoredAudioRecord = {
    blob_key: audioBlob.blob_key,
    data: audioBuffer,
    mime_type: audioBlob.mime_type,
    byte_size: audioBlob.byte_size,
    sha256: audioBlob.sha256,
  };
  const rawCover: RawStoredCoverRecord | null =
    coverBlob && normalizedCover && coverBuffer
      ? {
          cover_key: coverBlob.cover_key,
          data: coverBuffer,
          mime_type: normalizedCover.mimeType || coverBlob.mime_type,
          width: normalizedCover.width,
          height: normalizedCover.height,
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
  const committed = txDone(tx);
  try {
    tx.objectStore(STORE_NAMES.audio_blobs).put(rawAudio);
    if (rawCover) tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
    if (recording) {
      const recStore = tx.objectStore(STORE_NAMES.recordings);
      const existingRec = (await reqToPromise(recStore.get(recording.recording_id))) as MusicRecording | undefined;
      const mergedRec: MusicRecording = existingRec
        ? {
            ...existingRec,
            ...recording,
            recording_id: recording.recording_id,
            cover_url: recording.cover_url ?? existingRec.cover_url ?? null,
            source_ref: recording.source_ref ?? existingRec.source_ref ?? null,
          }
        : recording;
      recStore.put(mergedRec);
    }
    tx.objectStore(STORE_NAMES.offline_index).put(indexRecord);
  } catch (error) {
    tx.abort();
    await committed.catch(() => undefined);
    throw error;
  }
  await committed;
}

export async function listOfflineIndex(): Promise<OfflineIndexRecord[]> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.offline_index, STORE_NAMES.audio_blobs], 'readonly');
  const [index, keys] = await Promise.all([
    reqToPromise<OfflineIndexRecord[]>(tx.objectStore(STORE_NAMES.offline_index).getAll()),
    reqToPromise(tx.objectStore(STORE_NAMES.audio_blobs).getAllKeys()),
  ]);
  const available = new Set(keys);
  return index.filter(record => available.has(record.blob_key));
}

export async function getAudioBlob(blobKey: string): Promise<StoredAudioBlob | undefined> {
  let db = await openMusicOfflineDb();
  let raw: RawStoredAudioRecord | undefined;
  try {
    const tx = db.transaction(STORE_NAMES.audio_blobs, 'readonly');
    raw = await reqToPromise(tx.objectStore(STORE_NAMES.audio_blobs).get(blobKey));
  } catch (err) {
    if (err && typeof err === 'object' && (err as { name?: string }).name === 'InvalidStateError') {
      resetMusicOfflineDbConnection();
      db = await openMusicOfflineDb();
      const retryTx = db.transaction(STORE_NAMES.audio_blobs, 'readonly');
      raw = await reqToPromise(retryTx.objectStore(STORE_NAMES.audio_blobs).get(blobKey));
    } else {
      throw err;
    }
  }
  if (!raw) return undefined;
  const rawData: unknown = raw.data;
  const rawBuffer: ArrayBuffer | undefined = isArrayBufferLike(rawData)
    ? rawData
    : ArrayBuffer.isView(rawData)
      ? rawData.buffer.slice(rawData.byteOffset, rawData.byteOffset + rawData.byteLength) as ArrayBuffer
      : undefined;
  const resolvedMime =
    raw.mime_type ||
    sniffAudioMimeFromBuffer(
      rawBuffer instanceof ArrayBuffer ? rawBuffer : null,
      'audio/mpeg',
    );
  const blob =
    raw.blob instanceof Blob
      ? raw.blob.size > 0
        ? raw.blob
        : undefined
      : rawBuffer && rawBuffer.byteLength > 0
        ? new Blob([rawBuffer], { type: resolvedMime })
        : undefined;
  if (!blob) return undefined;
  return {
    blob_key: raw.blob_key,
    blob,
    mime_type: blob.type || resolvedMime,
    byte_size: raw.byte_size || blob.size,
    sha256: raw.sha256,
  };
}

export const COVER_STORAGE_NORMALIZE_THRESHOLD_BYTES = 250 * 1024;
export const COVER_STORAGE_MAX_DIMENSION = 512;
export const COVER_STORAGE_MAX_BYTES = 440 * 1024;
const COVER_STORAGE_JPEG_QUALITY = 0.86;
const COVER_STORAGE_JPEG_FALLBACK_QUALITY = 0.72;
const COVER_STORAGE_FALLBACK_MAX_DIMENSION = 384;

function canNormalizeCoverInForeground(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState !== 'hidden' &&
    typeof document.createElement === 'function' &&
    typeof createImageBitmap === 'function'
  );
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((out) => resolve(out), 'image/jpeg', quality);
    } catch {
      resolve(null);
    }
  });
}

async function normalizeCoverBlobWithMeta(
  blob: Blob,
  fallbackWidth = 0,
  fallbackHeight = 0,
): Promise<{ blob: Blob; mimeType: string; width: number; height: number }> {
  const initialMime = (blob?.type || '').split(';')[0].trim().toLowerCase();
  const baseResult = {
    blob,
    mimeType: initialMime === 'image/jpg' ? 'image/jpeg' : (blob?.type || ''),
    width: fallbackWidth,
    height: fallbackHeight,
  };
  if (!blob || !blob.size || !canNormalizeCoverInForeground()) {
    return baseResult;
  }

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
      return baseResult;
    }

    const needsResize = srcW > COVER_STORAGE_MAX_DIMENSION || srcH > COVER_STORAGE_MAX_DIMENSION;
    const needsShrink = blob.size > COVER_STORAGE_NORMALIZE_THRESHOLD_BYTES;
    if (!needsResize && !needsShrink) {
      return {
        ...baseResult,
        width: fallbackWidth > 0 ? fallbackWidth : srcW,
        height: fallbackHeight > 0 ? fallbackHeight : srcH,
      };
    }

    const targetCanvas = document.createElement('canvas');
    canvas = targetCanvas;
    const renderAt = async (
      maxDim: number,
      quality: number,
    ): Promise<{ blob: Blob | null; w: number; h: number }> => {
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      targetCanvas.width = w;
      targetCanvas.height = h;
      const ctx = targetCanvas.getContext('2d');
      if (!ctx) return { blob: null, w, h };
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap!, 0, 0, w, h);
      const out = await canvasToJpegBlob(targetCanvas, quality);
      return { blob: out, w, h };
    };

    let attempt = await renderAt(COVER_STORAGE_MAX_DIMENSION, COVER_STORAGE_JPEG_QUALITY);
    if (attempt.blob && attempt.blob.size > COVER_STORAGE_MAX_BYTES) {
      const retry = await renderAt(COVER_STORAGE_MAX_DIMENSION, COVER_STORAGE_JPEG_FALLBACK_QUALITY);
      if (retry.blob && retry.blob.size > 0 && retry.blob.size < attempt.blob.size) {
        attempt = retry;
      }
    }
    if (attempt.blob && attempt.blob.size > COVER_STORAGE_MAX_BYTES) {
      const smaller = await renderAt(COVER_STORAGE_FALLBACK_MAX_DIMENSION, COVER_STORAGE_JPEG_FALLBACK_QUALITY);
      if (smaller.blob && smaller.blob.size > 0 && smaller.blob.size < attempt.blob.size) {
        attempt = smaller;
      }
    }

    if (
      attempt.blob &&
      attempt.blob.size > 0 &&
      (attempt.blob.size < blob.size || needsResize || blob.size > COVER_STORAGE_MAX_BYTES)
    ) {
      return {
        blob: attempt.blob,
        mimeType: 'image/jpeg',
        width: attempt.w,
        height: attempt.h,
      };
    }
    return {
      ...baseResult,
      width: fallbackWidth > 0 ? fallbackWidth : srcW,
      height: fallbackHeight > 0 ? fallbackHeight : srcH,
    };
  } catch {
    return baseResult;
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        /* noop */
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export async function normalizeCoverBlobForStorage(blob: Blob): Promise<Blob> {
  const result = await normalizeCoverBlobWithMeta(blob);
  return result.blob;
}

export async function putCoverBlob(coverBlob: StoredCoverBlob): Promise<void> {
  const normalized = await normalizeCoverBlobWithMeta(coverBlob.blob, coverBlob.width, coverBlob.height);
  const coverBuffer = await normalized.blob.arrayBuffer();
  const declaredMime = (normalized.mimeType || coverBlob.mime_type || '').trim().toLowerCase();
  const resolvedMime =
    !declaredMime || declaredMime === 'application/octet-stream'
      ? sniffImageMime(new Uint8Array(coverBuffer.slice(0, 16))) || 'image/jpeg'
      : declaredMime === 'image/jpg'
        ? 'image/jpeg'
        : normalized.mimeType || coverBlob.mime_type;
  const rawCover: RawStoredCoverRecord = {
    cover_key: coverBlob.cover_key,
    data: coverBuffer,
    mime_type: resolvedMime,
    width: normalized.width,
    height: normalized.height,
  };
  const db = await openMusicOfflineDb();
  const tx = db.transaction(STORE_NAMES.cover_blobs, 'readwrite');
  tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
  await txDone(tx);
}

/** Commit a recovery only if the record is absent or still has the bytes that failed validation. */
export async function putRecoveredCoverBlob(
  cover: StoredCoverBlob,
  rejectedBlob: Blob | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  const normalized = await normalizeCoverBlobWithMeta(cover.blob, cover.width, cover.height);
  const [data, rejected] = await Promise.all([normalized.blob.arrayBuffer(), rejectedBlob?.arrayBuffer()]);
  const db = await openMusicOfflineDb();
  if (signal.aborted) return false;
  const tx = db.transaction(STORE_NAMES.cover_blobs, 'readwrite');
  const store = tx.objectStore(STORE_NAMES.cover_blobs);
  const current = await reqToPromise<RawStoredCoverRecord | undefined>(store.get(cover.cover_key));
  const done = txDone(tx);
  const removeAbort = () => {
    try { tx.abort(); } catch { /* The write already finished. */ }
  };
  signal.addEventListener('abort', removeAbort, { once: true });
  try {
    if (signal.aborted) {
      removeAbort();
      return await done.then(() => false, () => false);
    }
    const original = current?.data && new Uint8Array(current.data);
    const rejectedBytes = rejected && new Uint8Array(rejected);
    const unchanged = original && rejectedBytes &&
      original.length === rejectedBytes.length && original.every((byte, index) => byte === rejectedBytes[index]);
    if (current && !unchanged) {
      await done;
      return false;
    }
    store.put({
      cover_key: cover.cover_key,
      data,
      mime_type: normalized.mimeType || cover.mime_type,
      width: normalized.width,
      height: normalized.height,
    });
    await done;
    return true;
  } finally {
    signal.removeEventListener('abort', removeAbort);
  }
}

export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 &&
    bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 &&
    (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }
  return null;
}

export async function getCoverBlob(coverKey: string): Promise<StoredCoverBlob | undefined> {
  const readRawRecord = async (retryOnInvalidState: boolean): Promise<RawStoredCoverRecord | undefined> => {
    const db = await openMusicOfflineDb();
    try {
      const tx = db.transaction(STORE_NAMES.cover_blobs, 'readonly');
      return await reqToPromise<RawStoredCoverRecord | undefined>(
        tx.objectStore(STORE_NAMES.cover_blobs).get(coverKey),
      );
    } catch (err) {
      if (retryOnInvalidState && err && typeof err === 'object' && (err as { name?: string }).name === 'InvalidStateError') {
        resetMusicOfflineDbConnection();
        return readRawRecord(false);
      }
      throw err;
    }
  };

  const raw = await readRawRecord(true);
  if (!raw) return undefined;

  const rawData: unknown = raw.data;
  const rawBuffer: ArrayBuffer | undefined = isArrayBufferLike(rawData)
    ? rawData
    : ArrayBuffer.isView(rawData)
      ? (rawData.buffer.slice(rawData.byteOffset, rawData.byteOffset + rawData.byteLength) as ArrayBuffer)
      : undefined;

  const declaredMime = (raw.mime_type || '').trim().toLowerCase();
  const needsSniff = !declaredMime || declaredMime === 'application/octet-stream';

  if (rawBuffer && rawBuffer.byteLength > 0) {
    const resolvedMime = needsSniff
      ? sniffImageMime(new Uint8Array(rawBuffer.slice(0, 16))) || 'image/jpeg'
      : raw.mime_type;
    return {
      cover_key: raw.cover_key,
      blob: new Blob([rawBuffer], { type: resolvedMime }),
      mime_type: resolvedMime,
      width: raw.width,
      height: raw.height,
    };
  }

  if (raw.blob instanceof Blob && raw.blob.size > 0) {
    let resolvedMime = raw.mime_type;
    if (needsSniff) {
      const blobMime = (raw.blob.type || '').trim().toLowerCase();
      if (blobMime && blobMime !== 'application/octet-stream') {
        resolvedMime = raw.blob.type;
      } else {
        const header = await raw.blob.slice(0, 16).arrayBuffer();
        resolvedMime = sniffImageMime(new Uint8Array(header)) || 'image/jpeg';
      }
    }
    const blob = raw.blob.type === resolvedMime ? raw.blob : new Blob([raw.blob], { type: resolvedMime });
    return {
      cover_key: raw.cover_key,
      blob,
      mime_type: resolvedMime,
      width: raw.width,
      height: raw.height,
    };
  }

  return undefined;
}

export interface ReplaceOfflineTrackAudioInput {
  recordingId: string;
  releaseId?: string | null;
  newExternalId: string;
  provider?: string;
  durationMs?: number | null;
  audioBlob: StoredAudioBlob;
  indexRecord: Omit<OfflineIndexRecord, 'cover_blob_key'> & { cover_blob_key?: string | null };
  alias?: EntityAliasRecord | null;
  fallbackRecording?: MusicRecording | null;
}

export interface ReplaceOfflineTrackAudioResult {
  recording: MusicRecording;
  release: MusicReleaseEdition | null;
  offlineRecord: OfflineIndexRecord;
  alias: EntityAliasRecord;
  deletedOldBlobKey: string | null;
}

/**
 * Atomically replace the offline audio blob and remote source_ref of a single track
 * in ONE readwrite transaction over [recordings, releases, offline_index, audio_blobs, entity_aliases].
 * Preserves recording_id (keeping likes, playlists, listening history, and sibling tracks)
 * and existingIdx?.cover_blob_key; deletes oldBlobKey ONLY when no other offline_index entry references it.
 */
export async function replaceOfflineTrackAudio(
  input: ReplaceOfflineTrackAudioInput,
): Promise<ReplaceOfflineTrackAudioResult> {
  const { recordingId, newExternalId, audioBlob } = input;
  const audioBuffer = await audioBlob.blob.arrayBuffer();
  const rawAudio: RawStoredAudioRecord = {
    blob_key: audioBlob.blob_key,
    data: audioBuffer,
    mime_type: audioBlob.mime_type,
    byte_size: audioBlob.byte_size,
    sha256: audioBlob.sha256,
  };

  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [
      STORE_NAMES.recordings,
      STORE_NAMES.releases,
      STORE_NAMES.offline_index,
      STORE_NAMES.audio_blobs,
      STORE_NAMES.entity_aliases,
    ],
    'readwrite',
  );
  const committed = txDone(tx);

  try {
    const recStore = tx.objectStore(STORE_NAMES.recordings);
    const relStore = tx.objectStore(STORE_NAMES.releases);
    const idxStore = tx.objectStore(STORE_NAMES.offline_index);
    const blobStore = tx.objectStore(STORE_NAMES.audio_blobs);
    const aliasStore = tx.objectStore(STORE_NAMES.entity_aliases);

    const existingRec: MusicRecording | undefined = await reqToPromise(recStore.get(recordingId));
    const existingIdx: OfflineIndexRecord | undefined = await reqToPromise(idxStore.get(recordingId));

    const effectiveReleaseId = input.releaseId ?? existingIdx?.release_id ?? null;
    const provider = input.provider ?? existingRec?.source_ref?.provider ?? 'youtube_music';
    const preservedCoverBlobKey = existingIdx?.cover_blob_key ?? input.indexRecord.cover_blob_key ?? null;
    const nextDurationMs =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
        ? Math.round(input.durationMs)
        : (existingRec?.duration_ms ?? input.fallbackRecording?.duration_ms ?? null);

    const baseRec: MusicRecording = existingRec ?? input.fallbackRecording ?? {
      recording_id: recordingId,
      track_id: null,
      title: recordingId,
      version_tag: null,
      recording_type: 'unknown',
      track_artists: [],
      featuring_artists: [],
      duration_ms: nextDurationMs,
      recording_year: null,
      isrc: null,
      source_ref: null,
      manual_override_fields: [],
    };

    const updatedRecording: MusicRecording = {
      ...baseRec,
      recording_id: recordingId,
      duration_ms: nextDurationMs,
      source_ref: {
        provider,
        external_id: newExternalId,
        source_url: baseRec.source_ref?.source_url ?? null,
      },
    };
    recStore.put(updatedRecording);

    let updatedRelease: MusicReleaseEdition | null = null;
    if (effectiveReleaseId) {
      const existingRel: MusicReleaseEdition | undefined = await reqToPromise(relStore.get(effectiveReleaseId));
      if (existingRel && Array.isArray(existingRel.tracks)) {
        updatedRelease = {
          ...existingRel,
          tracks: existingRel.tracks.map((tr) =>
            tr.recording_id === recordingId
              ? {
                  ...tr,
                  recording: tr.recording
                    ? {
                        ...tr.recording,
                        recording_id: recordingId,
                        duration_ms: nextDurationMs,
                        source_ref: updatedRecording.source_ref,
                      }
                    : updatedRecording,
                }
              : tr,
          ),
        };
        relStore.put(updatedRelease);
      }
    }

    blobStore.put(rawAudio);

    const sanitizedAudioSource = input.indexRecord.audio_source
      ? {
          provider:
            input.indexRecord.audio_source.provider === 'youtube'
              ? 'youtube_music'
              : input.indexRecord.audio_source.provider,
          id: input.indexRecord.audio_source.id,
          ...(input.indexRecord.audio_source.edition_id !== undefined
            ? { edition_id: input.indexRecord.audio_source.edition_id }
            : {}),
          ...(input.indexRecord.audio_source.version !== undefined
            ? { version: input.indexRecord.audio_source.version }
            : {}),
        }
      : input.indexRecord.audio_source;
    const nextOfflineRecord: OfflineIndexRecord = {
      ...input.indexRecord,
      ...(sanitizedAudioSource !== undefined ? { audio_source: sanitizedAudioSource } : {}),
      recording_id: recordingId,
      release_id: effectiveReleaseId,
      blob_key: audioBlob.blob_key,
      cover_blob_key: preservedCoverBlobKey,
    };
    idxStore.put(nextOfflineRecord);

    const nextAlias: EntityAliasRecord = input.alias ?? {
      ref_key: `${provider}:song:${newExternalId}`,
      provider,
      kind: 'song',
      external_id: newExternalId,
      local_id: recordingId,
      updated_at: Date.now(),
    };
    aliasStore.put(nextAlias);

    let deletedOldBlobKey: string | null = null;
    const oldBlobKey = existingIdx?.blob_key;
    if (oldBlobKey && oldBlobKey !== nextOfflineRecord.blob_key) {
      const allOffline: OfflineIndexRecord[] = await reqToPromise(idxStore.getAll());
      const stillReferenced = allOffline.some(
        (item) => item.recording_id !== recordingId && item.blob_key === oldBlobKey,
      );
      if (!stillReferenced) {
        blobStore.delete(oldBlobKey);
        deletedOldBlobKey = oldBlobKey;
      }
    }

    await committed;
    return {
      recording: updatedRecording,
      release: updatedRelease,
      offlineRecord: nextOfflineRecord,
      alias: nextAlias,
      deletedOldBlobKey,
    };
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* Transaction may already have aborted. */
    }
    await committed.catch(() => undefined);
    throw error;
  }
}

/**
 * Non-destructive orphan GC: removes `offline_index` records whose `blob_key` is
 * missing from `audio_blobs`, and removes `cover_blobs` entries no longer referenced
 * by any offline index, release, saved album, playlist, pinned item, podcast show,
 * or listening history entry.
 */
export async function cleanupOrphanedOfflineAssets(): Promise<{
  removedIndex: number;
  removedCovers: number;
}> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [
      STORE_NAMES.offline_index,
      STORE_NAMES.audio_blobs,
      STORE_NAMES.cover_blobs,
      STORE_NAMES.releases,
      STORE_NAMES.user_playlists,
      STORE_NAMES.saved_albums,
      STORE_NAMES.pinned_items,
      STORE_NAMES.podcast_shows,
      STORE_NAMES.listening_history,
    ],
    'readwrite',
  );
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const blobStore = tx.objectStore(STORE_NAMES.audio_blobs);
  const coverStore = tx.objectStore(STORE_NAMES.cover_blobs);
  const [
    indexRecords,
    blobKeys,
    coverKeys,
    releases,
    playlists,
    savedAlbums,
    pinnedItems,
    podcastShows,
    historyRecords,
  ] = await Promise.all([
    reqToPromise<OfflineIndexRecord[]>(idxStore.getAll()),
    reqToPromise(blobStore.getAllKeys()),
    reqToPromise(coverStore.getAllKeys()),
    reqToPromise<MusicReleaseEdition[]>(tx.objectStore(STORE_NAMES.releases).getAll()),
    reqToPromise<MusicUserPlaylist[]>(tx.objectStore(STORE_NAMES.user_playlists).getAll()),
    reqToPromise<SavedAlbumRecord[]>(tx.objectStore(STORE_NAMES.saved_albums).getAll()),
    reqToPromise<PinnedItemRecord[]>(tx.objectStore(STORE_NAMES.pinned_items).getAll()),
    reqToPromise<PodcastShowRecord[]>(tx.objectStore(STORE_NAMES.podcast_shows).getAll()),
    reqToPromise<ListeningHistoryRecord[]>(tx.objectStore(STORE_NAMES.listening_history).getAll()),
  ]);
  const validBlobs = new Set(blobKeys);
  const referencedCovers = new Set<string>();
  const addRef = (key: string | null | undefined) => {
    const cleaned = key?.trim();
    if (cleaned) referencedCovers.add(cleaned);
  };
  const addIdbUriRef = (uri: string | null | undefined) => {
    if (!uri) return;
    const key = extractIdbCoverKey(uri);
    if (key) referencedCovers.add(key);
  };

  let removedIndex = 0;
  for (const rec of indexRecords) {
    if (!validBlobs.has(rec.blob_key)) {
      idxStore.delete(rec.recording_id);
      removedIndex += 1;
    } else {
      addRef(rec.cover_blob_key);
      if (rec.release_id) {
        addRef(`catalog-cover:${rec.release_id}`);
        if (!rec.release_id.startsWith('catalog:')) {
          addRef(`catalog-cover:catalog:youtube_music:${rec.release_id}`);
        }
      }
      if (rec.recording_id) {
        addRef(`track-cover:${rec.recording_id}`);
      }
    }
  }
  for (const rel of releases) {
    if (rel.cover_art?.cover_id) addRef(`cover:${rel.cover_art.cover_id}`);
    if (rel.release_id) {
      addRef(`catalog-cover:${rel.release_id}`);
      if (!rel.release_id.startsWith('catalog:')) {
        addRef(`catalog-cover:catalog:youtube_music:${rel.release_id}`);
      }
    }
  }
  for (const sa of savedAlbums) {
    addRef(sa.cover_blob_key);
    addIdbUriRef(sa.art?.path);
    if (sa.release_id) {
      addRef(`catalog-cover:${sa.release_id}`);
      if (!sa.release_id.startsWith('catalog:')) {
        addRef(`catalog-cover:catalog:youtube_music:${sa.release_id}`);
      }
    }
  }
  for (const pl of playlists) {
    addRef(pl.cover_blob_key);
    addIdbUriRef(pl.cover_url);
  }
  for (const pin of pinnedItems) {
    addRef(pin.cover_blob_key);
    addIdbUriRef(pin.art?.path);
  }
  for (const show of podcastShows) {
    const showRecord = show as PodcastShowRecord & { cover_blob_key?: string | null };
    addRef(showRecord.cover_blob_key);
    addIdbUriRef(show.art?.path);
    if (show.podcast_id) {
      addRef(`podcast-cover:${show.podcast_id}`);
      addRef(`catalog-cover:${show.podcast_id}`);
    }
  }
  for (const h of historyRecords) {
    addRef(h.cover_blob_key);
    addIdbUriRef(h.art?.path);
  }
  let removedCovers = 0;
  for (const key of coverKeys) {
    if (typeof key === 'string' && !key.startsWith('track-cover:') && !referencedCovers.has(key)) {
      coverStore.delete(key);
      removedCovers += 1;
    }
  }
  await txDone(tx);
  return { removedIndex, removedCovers };
}

export interface OfflineCoverDiagnostics {
  totalOfflineTracks: number;
  withLocalCover: number;
  missingLocalCover: number;
  oversizedCovers: number;
}

function getRawCoverByteLength(raw: RawStoredCoverRecord): number {
  const rawData: unknown = raw.data;
  if (isArrayBufferLike(rawData)) return rawData.byteLength;
  if (ArrayBuffer.isView(rawData)) return rawData.byteLength;
  if (raw.blob instanceof Blob) return raw.blob.size;
  return 0;
}

/**
 * Compute real local cover diagnostics directly from IndexedDB (`offline_index`, `cover_blobs`, `releases`).
 */
export async function getOfflineCoverDiagnostics(): Promise<OfflineCoverDiagnostics> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [STORE_NAMES.offline_index, STORE_NAMES.cover_blobs, STORE_NAMES.releases],
    'readonly',
  );
  const [indexRecords, rawCovers, releases] = await Promise.all([
    reqToPromise<OfflineIndexRecord[]>(tx.objectStore(STORE_NAMES.offline_index).getAll()),
    reqToPromise<RawStoredCoverRecord[]>(tx.objectStore(STORE_NAMES.cover_blobs).getAll()),
    reqToPromise<MusicReleaseEdition[]>(tx.objectStore(STORE_NAMES.releases).getAll()),
  ]);

  const coverSizes = new Map<string, number>();
  let oversizedCovers = 0;
  for (const raw of rawCovers) {
    if (!raw?.cover_key) continue;
    const byteSize = getRawCoverByteLength(raw);
    coverSizes.set(raw.cover_key, byteSize);
    if (byteSize > COVER_STORAGE_MAX_BYTES) {
      oversizedCovers += 1;
    }
  }

  const releaseCoverIds = new Map<string, string>();
  for (const rel of releases) {
    if (rel.release_id && rel.cover_art?.cover_id) {
      releaseCoverIds.set(rel.release_id, rel.cover_art.cover_id);
    }
  }

  let withLocalCover = 0;
  let missingLocalCover = 0;
  for (const rec of indexRecords) {
    const candidates: string[] = [];
    if (rec.cover_blob_key) candidates.push(rec.cover_blob_key);
    if (rec.recording_id) candidates.push(`track-cover:${rec.recording_id}`);
    if (rec.release_id) {
      candidates.push(`catalog-cover:${rec.release_id}`);
      if (!rec.release_id.startsWith('catalog:')) {
        candidates.push(`catalog-cover:catalog:youtube_music:${rec.release_id}`);
      }
      const coverId =
        releaseCoverIds.get(rec.release_id) ??
        releaseCoverIds.get(`catalog:youtube_music:${rec.release_id}`);
      if (coverId) candidates.push(`cover:${coverId}`);
    }
    const found = candidates.some((key) => (coverSizes.get(key) ?? 0) > 0);
    if (found) withLocalCover += 1;
    else missingLocalCover += 1;
  }

  return {
    totalOfflineTracks: indexRecords.length,
    withLocalCover,
    missingLocalCover,
    oversizedCovers,
  };
}

export async function removeOfflineTrack(recordingId: string): Promise<void> {
  const db = await openMusicOfflineDb();
  const tx = db.transaction(
    [STORE_NAMES.offline_index, STORE_NAMES.audio_blobs, STORE_NAMES.podcast_episodes],
    'readwrite',
  );
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const epStore = tx.objectStore(STORE_NAMES.podcast_episodes);
  const existing: OfflineIndexRecord | undefined = await reqToPromise(idxStore.get(recordingId));
  if (existing) {
    idxStore.delete(recordingId);
    const [allOffline, allEpisodes]: [OfflineIndexRecord[], PodcastEpisodeRecord[]] = await Promise.all([
      reqToPromise(idxStore.getAll()),
      reqToPromise(epStore.getAll()),
    ]);
    const stillReferencedInTracks = allOffline.some(
      (item) => item.recording_id !== recordingId && item.blob_key === existing.blob_key,
    );
    const stillReferencedInPodcasts = allEpisodes.some(
      (ep) => ep.offline_blob_key === existing.blob_key,
    );
    if (!stillReferencedInTracks && !stillReferencedInPodcasts) {
      tx.objectStore(STORE_NAMES.audio_blobs).delete(existing.blob_key);
    }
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
  const normalized = await normalizeCoverBlobWithMeta(coverBlob.blob, coverBlob.width, coverBlob.height);
  const coverBuffer = await normalized.blob.arrayBuffer();
  if (!coverBuffer || coverBuffer.byteLength === 0) return [];
  const declaredMime = (normalized.mimeType || coverBlob.mime_type || '').trim().toLowerCase();
  const resolvedMime =
    declaredMime && declaredMime !== 'application/octet-stream'
      ? (declaredMime === 'image/jpg' ? 'image/jpeg' : normalized.mimeType || coverBlob.mime_type)
      : sniffImageMime(new Uint8Array(coverBuffer.slice(0, 16))) || 'image/jpeg';
  const rawCover: RawStoredCoverRecord = {
    cover_key: coverBlob.cover_key,
    data: coverBuffer,
    mime_type: resolvedMime,
    width: normalized.width,
    height: normalized.height,
  };
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.cover_blobs, STORE_NAMES.offline_index], 'readwrite');
  tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const allOffline: OfflineIndexRecord[] = await reqToPromise(idxStore.getAll());
  const updated: OfflineIndexRecord[] = [];
  for (const item of allOffline) {
    if (matchesReleaseId(item.release_id, releaseId)) {
      const next = { ...item, cover_blob_key: coverBlob.cover_key };
      idxStore.put(next);
      updated.push(next);
    }
  }
  await txDone(tx);
  return updated;
}

/**
 * Save a validated cover ArrayBuffer in IndexedDB and link cover_blob_key onto a single
 * offline_index recording (including legacy tracks with release_id === null).
 */
export async function saveCoverAndLinkRecordingOffline(
  recordingId: string,
  coverBlob: StoredCoverBlob,
): Promise<OfflineIndexRecord[]> {
  const normalized = await normalizeCoverBlobWithMeta(coverBlob.blob, coverBlob.width, coverBlob.height);
  const coverBuffer = await normalized.blob.arrayBuffer();
  if (!coverBuffer || coverBuffer.byteLength === 0) return [];
  const declaredMime = (normalized.mimeType || coverBlob.mime_type || '').trim().toLowerCase();
  const resolvedMime =
    declaredMime && declaredMime !== 'application/octet-stream'
      ? (declaredMime === 'image/jpg' ? 'image/jpeg' : normalized.mimeType || coverBlob.mime_type)
      : sniffImageMime(new Uint8Array(coverBuffer.slice(0, 16))) || 'image/jpeg';
  const rawCover: RawStoredCoverRecord = {
    cover_key: coverBlob.cover_key,
    data: coverBuffer,
    mime_type: resolvedMime,
    width: normalized.width,
    height: normalized.height,
  };
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.cover_blobs, STORE_NAMES.offline_index], 'readwrite');
  tx.objectStore(STORE_NAMES.cover_blobs).put(rawCover);
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const existing: OfflineIndexRecord | undefined = await reqToPromise(idxStore.get(recordingId));
  if (!existing) {
    await txDone(tx);
    return [];
  }
  const next: OfflineIndexRecord = { ...existing, cover_blob_key: coverBlob.cover_key };
  idxStore.put(next);
  await txDone(tx);
  return [next];
}

/**
 * 100% local IndexedDB lookup for any sibling offline track belonging to the same release
 * whose cover_blob_key actually exists in cover_blobs.
 */
export async function findLocalSiblingCoverKey(releaseId: string | null): Promise<string | null> {
  if (!releaseId) return null;
  const db = await openMusicOfflineDb();
  const tx = db.transaction([STORE_NAMES.offline_index, STORE_NAMES.cover_blobs], 'readonly');
  const idxStore = tx.objectStore(STORE_NAMES.offline_index);
  const coverStore = tx.objectStore(STORE_NAMES.cover_blobs);
  const allOffline: OfflineIndexRecord[] = await reqToPromise(idxStore.getAll());
  const candidateKeys = new Set<string>();
  for (const item of allOffline) {
    if (matchesReleaseId(item.release_id, releaseId) && item.cover_blob_key) {
      candidateKeys.add(item.cover_blob_key);
    }
  }
  for (const key of candidateKeys) {
    const exists = typeof coverStore.getKey === 'function'
      ? await reqToPromise<IDBValidKey | undefined>(coverStore.getKey(key))
      : await reqToPromise<RawStoredCoverRecord | undefined>(coverStore.get(key));
    if (exists !== undefined) {
      return key;
    }
  }
  return null;
}
