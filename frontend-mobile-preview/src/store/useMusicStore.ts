/**
 * Isolated Zustand store for Music Library Lab (Stage S4).
 * Zero shared state with usePersistentPlayerStore, useMiniPlayerStore, or video playlists.
 */

import { create } from 'zustand';
import {
  addTrackToPlaylist,
  createUserPlaylist,
  deleteUserPlaylist,
  listLikedTracks,
  listOfflineIndex,
  listRecordings,
  listReleases,
  listUserPlaylists,
  putRecording,
  putRelease,
  removeOfflineTrack,
  reorderUserPlaylist,
  requestPersistentStorageAndEstimate,
  saveCoverAndLinkReleaseOffline,
  saveOfflineTrack,
  toggleLikeTrack,
  updateUserPlaylist,
} from '../services/musicOfflineDb';
import { getCoverUrl } from '../services/musicApi';
import { mergeReleaseEdition, recoverReleaseTracksFromOffline } from '../services/musicReleaseMerge';
import type {
  AudioTelemetry,
  MusicCoverArt,
  LikedTrackRecord,
  MusicRecording,
  MusicReleaseEdition,
  MusicUserPlaylist,
  OfflineIndexRecord,
  OfflineTrackJob,
  OfflineTrackState,
  QualityProfile,
  StorageQuotaStatus,
  StoredAudioBlob,
  StoredCoverBlob,
} from '../types/musicLab';

export interface MusicStoreState {
  hydrated: boolean;
  hydrating: boolean;
  hydrationError: string | null;
  storageQuota: StorageQuotaStatus | null;

  recordings: Record<string, MusicRecording>;
  releases: Record<string, MusicReleaseEdition>;
  likedTracks: Record<string, LikedTrackRecord>;
  playlists: MusicUserPlaylist[];
  offlineIndex: Record<string, OfflineIndexRecord>;
  offlineJobs: Record<string, OfflineTrackJob>;

  preferredQuality: QualityProfile;
  currentRecordingId: string | null;
  queue: string[];
  isPlaying: boolean;
  playbackSource: 'offline_blob' | 'remote_stream' | null;
  activeTelemetry: AudioTelemetry | null;

  hydrateOfflineLibrary: () => Promise<void>;
  setPreferredQuality: (quality: QualityProfile) => void;
  upsertRecordingLocal: (recording: MusicRecording) => Promise<void>;
  upsertReleaseLocal: (release: MusicReleaseEdition) => Promise<void>;

  toggleLike: (recording: MusicRecording, releaseId?: string | null) => Promise<boolean>;
  createPlaylist: (name: string, description?: string) => Promise<MusicUserPlaylist>;
  renamePlaylist: (playlistId: string, name: string, description?: string) => Promise<void>;
  addToPlaylist: (playlistId: string, recordingId: string, releaseId?: string | null) => Promise<void>;
  removeFromPlaylist: (playlistId: string, entryId: string) => Promise<void>;
  reorderPlaylist: (playlistId: string, fromIndex: number, toIndex: number) => Promise<void>;
  deletePlaylist: (playlistId: string) => Promise<void>;

  setOfflineJobState: (
    recordingId: string,
    state: OfflineTrackState,
    opts?: {
      releaseId?: string | null;
      qualityProfile?: QualityProfile;
      progress?: number;
      errorCode?: string | null;
      messageKey?: string | null;
      retryable?: boolean;
    },
  ) => void;
  commitOfflineTrack: (
    indexRecord: OfflineIndexRecord,
    audioBlob: StoredAudioBlob,
    coverBlob?: StoredCoverBlob | null,
    recording?: MusicRecording | null,
  ) => Promise<void>;
  removeOffline: (recordingId: string) => Promise<void>;
  retryOfflineJob: (recordingId: string) => void;
  clearOfflineJob: (recordingId: string) => void;
  cacheReleaseCoverOffline: (releaseId: string, coverArt: MusicCoverArt) => Promise<void>;

  playRecording: (recordingId: string, queue?: string[], telemetry?: AudioTelemetry | null) => void;
  setPlaying: (playing: boolean) => void;
  playNext: () => void;
  playPrevious: () => void;
}

export const useMusicStore = create<MusicStoreState>((set, get) => ({
  hydrated: false,
  hydrating: false,
  hydrationError: null,
  storageQuota: null,

  recordings: {},
  releases: {},
  likedTracks: {},
  playlists: [],
  offlineIndex: {},
  offlineJobs: {},

  preferredQuality: 'source_original',
  currentRecordingId: null,
  queue: [],
  isPlaying: false,
  playbackSource: null,
  activeTelemetry: null,

  hydrateOfflineLibrary: async () => {
    if (get().hydrating) return;
    set({ hydrating: true, hydrationError: null });
    try {
      const [recs, rels, likes, pls, offline, quota] = await Promise.all([
        listRecordings(),
        listReleases(),
        listLikedTracks(),
        listUserPlaylists(),
        listOfflineIndex(),
        requestPersistentStorageAndEstimate(),
      ]);

      const recordings: Record<string, MusicRecording> = {};
      for (const r of recs) recordings[r.recording_id] = r;

      const likedTracks: Record<string, LikedTrackRecord> = {};
      for (const l of likes) likedTracks[l.recording_id] = l;

      const offlineIndex: Record<string, OfflineIndexRecord> = {};
      const offlineJobs: Record<string, OfflineTrackJob> = {};
      for (const item of offline) {
        offlineIndex[item.recording_id] = item;
        offlineJobs[item.recording_id] = {
          recording_id: item.recording_id,
          release_id: item.release_id,
          quality_profile: item.quality_profile,
          state: 'available_offline',
          progress: 100,
          error_code: null,
          message_key: null,
          retryable: false,
          updated_at: item.saved_at,
        };
      }

      const releases: Record<string, MusicReleaseEdition> = {};
      const recoveredToPersist: MusicReleaseEdition[] = [];
      for (const rel of rels) {
        if (!rel.tracks || rel.tracks.length === 0) {
          const recovered = recoverReleaseTracksFromOffline(rel, offlineIndex, recordings);
          if (recovered.length > 0) {
            const fixed: MusicReleaseEdition = {
              ...rel,
              tracks: recovered,
              total_tracks: rel.total_tracks ?? recovered.length,
            };
            releases[rel.release_id] = fixed;
            recoveredToPersist.push(fixed);
            continue;
          }
        }
        releases[rel.release_id] = rel;
      }
      for (const fixed of recoveredToPersist) {
        putRelease(fixed).catch(() => undefined);
      }

      set({
        recordings,
        releases,
        likedTracks,
        playlists: pls,
        offlineIndex,
        offlineJobs,
        storageQuota: quota,
        hydrated: true,
        hydrating: false,
        hydrationError: null,
      });
    } catch (err) {
      set({
        hydrating: false,
        hydrationError: err instanceof Error ? err.message : 'indexeddb_load_failed',
      });
    }
  },

  setPreferredQuality: (quality) => set({ preferredQuality: quality }),

  upsertRecordingLocal: async (recording) => {
    await putRecording(recording);
    set((s) => ({ recordings: { ...s.recordings, [recording.recording_id]: recording } }));
  },

  upsertReleaseLocal: async (release) => {
    const existing = get().releases[release.release_id];
    const preMerged = mergeReleaseEdition(existing, release);
    const persisted = await putRelease(preMerged);
    set((s) => {
      const nextRecs = { ...s.recordings };
      for (const rt of persisted.tracks) {
        if (rt.recording) nextRecs[rt.recording.recording_id] = rt.recording;
      }
      return {
        releases: { ...s.releases, [persisted.release_id]: persisted },
        recordings: nextRecs,
      };
    });
  },

  toggleLike: async (recording, releaseId = null) => {
    const record: LikedTrackRecord = {
      recording_id: recording.recording_id,
      release_id: releaseId,
      liked_at: Date.now(),
      snapshot_title: recording.version_tag
        ? `${recording.title} (${recording.version_tag})`
        : recording.title,
      snapshot_artist: recording.track_artists.join(', ') || 'Unknown Artist',
    };
    const liked = await toggleLikeTrack(record);
    set((s) => {
      const next = { ...s.likedTracks };
      if (liked) {
        next[recording.recording_id] = record;
      } else {
        delete next[recording.recording_id];
      }
      return { likedTracks: next };
    });
    return liked;
  },

  createPlaylist: async (name, description = '') => {
    const created = await createUserPlaylist(name, description);
    set((s) => ({ playlists: [created, ...s.playlists] }));
    return created;
  },

  renamePlaylist: async (playlistId, name, description) => {
    const updated = await updateUserPlaylist(playlistId, { name, description });
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
  },

  addToPlaylist: async (playlistId, recordingId, releaseId = null) => {
    const updated = await addTrackToPlaylist(playlistId, recordingId, releaseId);
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
  },

  removeFromPlaylist: async (playlistId, entryId) => {
    const target = get().playlists.find((p) => p.playlist_id === playlistId);
    if (!target) return;
    const remaining = target.entries.filter((e) => e.entry_id !== entryId);
    const updated = await updateUserPlaylist(playlistId, { entries: remaining });
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
  },

  reorderPlaylist: async (playlistId, fromIndex, toIndex) => {
    const updated = await reorderUserPlaylist(playlistId, fromIndex, toIndex);
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
  },

  deletePlaylist: async (playlistId) => {
    await deleteUserPlaylist(playlistId);
    set((s) => ({
      playlists: s.playlists.filter((p) => p.playlist_id !== playlistId),
    }));
  },

  setOfflineJobState: (recordingId, state, opts = {}) => {
    set((s) => {
      const prev = s.offlineJobs[recordingId];
      const nextJob: OfflineTrackJob = {
        recording_id: recordingId,
        release_id: opts.releaseId ?? prev?.release_id ?? null,
        quality_profile: opts.qualityProfile ?? prev?.quality_profile ?? s.preferredQuality,
        state,
        progress: opts.progress ?? (state === 'available_offline' ? 100 : prev?.progress ?? 0),
        error_code: state === 'error' ? (opts.errorCode ?? 'offline_error') : null,
        message_key: state === 'error' ? (opts.messageKey ?? null) : null,
        retryable: state === 'error' ? (opts.retryable ?? true) : false,
        updated_at: Date.now(),
      };
      return { offlineJobs: { ...s.offlineJobs, [recordingId]: nextJob } };
    });
  },

  commitOfflineTrack: async (indexRecord, audioBlob, coverBlob = null, recording = null) => {
    await saveOfflineTrack(indexRecord, audioBlob, coverBlob, recording);
    set((s) => ({
      offlineIndex: { ...s.offlineIndex, [indexRecord.recording_id]: indexRecord },
      recordings: recording
        ? { ...s.recordings, [recording.recording_id]: recording }
        : s.recordings,
      offlineJobs: {
        ...s.offlineJobs,
        [indexRecord.recording_id]: {
          recording_id: indexRecord.recording_id,
          release_id: indexRecord.release_id,
          quality_profile: indexRecord.quality_profile,
          state: 'available_offline',
          progress: 100,
          error_code: null,
          message_key: null,
          retryable: false,
          updated_at: indexRecord.saved_at,
        },
      },
    }));
    // Refresh storage quota asynchronously so iOS WebKit never blocks on estimate()
    requestPersistentStorageAndEstimate()
      .then((quota) => set({ storageQuota: quota }))
      .catch(() => undefined);
  },

  removeOffline: async (recordingId) => {
    await removeOfflineTrack(recordingId);
    const quota = await requestPersistentStorageAndEstimate();
    set((s) => {
      const nextIdx = { ...s.offlineIndex };
      delete nextIdx[recordingId];
      const nextJobs = { ...s.offlineJobs };
      nextJobs[recordingId] = {
        recording_id: recordingId,
        release_id: nextJobs[recordingId]?.release_id ?? null,
        quality_profile: s.preferredQuality,
        state: 'idle',
        progress: 0,
        error_code: null,
        message_key: null,
        retryable: false,
        updated_at: Date.now(),
      };
      return { offlineIndex: nextIdx, offlineJobs: nextJobs, storageQuota: quota };
    });
  },

  cacheReleaseCoverOffline: async (releaseId, coverArt) => {
    try {
      const res = await fetch(getCoverUrl(coverArt.cover_id), { credentials: 'same-origin' });
      if (!res.ok) return;
      const blob = await res.blob();
      const coverKey = `cover:${coverArt.cover_id}`;
      const updatedOffline = await saveCoverAndLinkReleaseOffline(releaseId, {
        cover_key: coverKey,
        blob,
        mime_type: coverArt.mime_type || blob.type || 'image/jpeg',
        width: coverArt.width || 600,
        height: coverArt.height || 600,
      });
      if (updatedOffline.length > 0) {
        set((s) => {
          const nextIdx = { ...s.offlineIndex };
          for (const item of updatedOffline) {
            nextIdx[item.recording_id] = item;
          }
          return { offlineIndex: nextIdx };
        });
      }
    } catch {
      // Best-effort offline cover caching
    }
  },

  clearOfflineJob: (recordingId) => {
    set((s) => {
      if (!(recordingId in s.offlineJobs)) return s;
      const nextJobs = { ...s.offlineJobs };
      delete nextJobs[recordingId];
      return { offlineJobs: nextJobs };
    });
  },

  retryOfflineJob: (recordingId) => {
    const job = get().offlineJobs[recordingId];
    if (!job || job.state !== 'error' || !job.retryable) return;
    get().setOfflineJobState(recordingId, 'queued', { progress: 0, errorCode: null, messageKey: null });
  },

  playRecording: (recordingId, queue, telemetry = null) => {
    const s = get();
    const isOffline = Boolean(s.offlineIndex[recordingId]);
    const effectiveTelemetry = isOffline
      ? s.offlineIndex[recordingId].telemetry
      : telemetry;
    set({
      currentRecordingId: recordingId,
      queue: queue && queue.length > 0 ? queue : s.queue.includes(recordingId) ? s.queue : [recordingId],
      isPlaying: true,
      playbackSource: isOffline ? 'offline_blob' : 'remote_stream',
      activeTelemetry: effectiveTelemetry,
    });
  },

  setPlaying: (playing) => set({ isPlaying: playing }),

  playNext: () => {
    const { queue, currentRecordingId, playRecording } = get();
    if (!currentRecordingId || queue.length === 0) return;
    const idx = queue.indexOf(currentRecordingId);
    if (idx >= 0 && idx + 1 < queue.length) {
      playRecording(queue[idx + 1]);
    }
  },

  playPrevious: () => {
    const { queue, currentRecordingId, playRecording } = get();
    if (!currentRecordingId || queue.length === 0) return;
    const idx = queue.indexOf(currentRecordingId);
    if (idx > 0) {
      playRecording(queue[idx - 1]);
    }
  },
}));
