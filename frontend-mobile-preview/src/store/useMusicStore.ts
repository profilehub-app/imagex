/**
 * Isolated Zustand store for Music Library Lab (Stage S4).
 * Zero shared state with usePersistentPlayerStore, useMiniPlayerStore, or video playlists.
 */

import { create } from 'zustand';
import {
  addTrackToPlaylist,
  adoptCatalogPlaylist,
  acknowledgePlaylistCompletion,
  applySyncedEntitiesDb,
  bulkImportPlaylistTracksWithReport as bulkImportPlaylistTracksWithReportDb,
  clearListeningHistoryAndEvents,
  clearRecentSearches,
  createPlaylistWithTracks as createPlaylistWithTracksDb,
  createUserPlaylist,
  mergeUpsertRecordingSafe as mergeUpsertRecordingSafeDb,
  repairCorruptedRecordings as repairCorruptedRecordingsDb,
  replacePlaylistSnapshot as replacePlaylistSnapshotDb,
  putImportLink as putImportLinkDb,
  deleteAudiobook,
  deleteAudiobookBookmark,
  deleteCollaborationMeta,
  deletePlaylistFolder,
  deletePodcastSubscription,
  deletePresavedRelease,
  deleteRecentSearch,
  deleteRecommendationFeedback,
  deleteUserPlaylist,
  listAudiobookBookmarks,
  listAudiobooks,
  listCollaborationMeta,
  listEntityAliases,
  listImportLinks,
  listLikedTracks,
  listListeningHistory,
  listLyricsCache,
  listOfflineIndex,
  listPinnedItems,
  listPlaylistFolders,
  listPodcastEpisodes,
  listPodcastProgress,
  listPodcastShows,
  listPodcastSubscriptions,
  listPresavedReleases,
  listRecentSearches,
  listRecommendationFeedback,
  listRecordings,
  listReleases,
  listSavedAlbums,
  listSavedArtists,
  listUserPlaylists,
  putAudiobook,
  putAudiobookBookmark,
  putCollaborationMeta,
  putEntityAlias,
  putLyricsCache,
  putPlaylistFolder,
  putPodcastEpisodes,
  putPodcastProgress,
  putPodcastShow,
  putPodcastSubscription,
  putPresavedRelease,
  putRecentSearch,
  putRecommendationFeedback,
  putRecording,
  putRelease,
  removeOfflinePodcastEpisode,
  removeOfflineTrack,
  removeUserPlaylistEntry,
  replaceOfflineTrackAudio,
  type ReplaceOfflineTrackAudioInput,
  type ReplaceOfflineTrackAudioResult,
  reorderUserPlaylist,
  requestPersistentStorageAndEstimate,
  saveCoverAndLinkReleaseOffline,
  saveOfflinePodcastEpisode,
  saveOfflineTrack,
  toggleLikeTrack,
  togglePinnedItem,
  toggleSavedAlbum,
  deleteSavedAlbumKeys,
  deleteReleaseRecord,
  toggleSavedArtist,
  toggleSavedArtistNotifications,
  updateUserPlaylist,
  upsertListeningHistory,
} from '../services/musicOfflineDb';
import type { SavedCatalogPlaylist } from '../services/musicApi';
import { getCoverUrl, deleteSharedAlbum, patchRecordingSource } from '../services/musicApi';
import {
  artworkFromStoredCover,
  editionRefFromOfflineCover,
  editionRefFromReleaseId,
  findUnambiguousCoverRelease,
  pickArtworkFromCandidates,
  shareableSavedAlbumArtwork,
} from '../services/musicCoverArt';
import { hydratePersistentCoverIndex } from '../services/musicPersistentCoverCache';
import { recordMusicListeningEvent } from '../services/musicListeningEvents';
import { musicLibrarySync, type SyncEntityRecord } from '../services/musicLibrarySync';
import { syncArtistNotificationWatch } from '../services/musicNotifications';
import { mergeReleaseEdition, recoverReleaseTracksFromOffline } from '../services/musicReleaseMerge';
import {
  hasMatchingOfflineCopy,
  normalizeMusicProvider,
  shouldUseDeviceRefForOfflineSong,
} from '../services/musicPlaybackIdentity';
import { useMusicPreferencesStore } from './useMusicPreferencesStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from './useContentSafetyStore';
import { stripLocalOnlyCoverForSync, type PlaylistTrackImportRef } from '../services/musicQueueRecording';
import { useMusicPlayerStore, withFreshEntryId } from './useMusicPlayerStore';
import type {
  AudiobookBookmarkRecord,
  AudiobookRecord,
  CollaborationMetaRecord,
  EntityAliasRecord,
  ImportLinkRecord,
  ListeningHistoryRecord,
  LyricsCacheRecord,
  MusicQueueEntry,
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
  offlineAudioRevisionByRecording: Record<string, number>;

  // Schema v2 collections (Phase 3 / C4)
  listeningHistory: ListeningHistoryRecord[];
  savedAlbums: Record<string, SavedAlbumRecord>;
  savedArtists: Record<string, SavedArtistRecord>;
  playlistFolders: PlaylistFolderRecord[];
  pinnedItems: PinnedItemRecord[];
  recentSearches: RecentSearchRecord[];
  importLinks: ImportLinkRecord[];
  entityAliases: Record<string, EntityAliasRecord>;
  recommendationFeedback: Record<string, RecommendationFeedbackRecord>;

  // Schema v3 collections (Phase 7 / F3 / P1 — Podcasts RSS)
  podcastShows: Record<string, PodcastShowRecord>;
  podcastEpisodes: Record<string, PodcastEpisodeRecord>;
  podcastSubscriptions: Record<string, PodcastSubscriptionRecord>;
  podcastProgress: Record<string, PodcastProgressRecord>;

  // Schema v4 collections (Phase 11 / U7 — Lyrics, Audiobooks, Pre-save)
  lyricsCache: Record<string, LyricsCacheRecord>;
  audiobooks: Record<string, AudiobookRecord>;
  audiobookBookmarks: AudiobookBookmarkRecord[];
  presavedReleases: Record<string, PresavedReleaseRecord>;
  // Schema v5 collection (Phase 13 / U9)
  collaborationMeta: Record<string, CollaborationMetaRecord>;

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
  createPlaylist: (
    name: string,
    description?: string,
    coverUrl?: string | null,
    folderId?: string | null,
  ) => Promise<MusicUserPlaylist>;
  adoptSharedCatalogPlaylist: (
    snapshot: SavedCatalogPlaylist,
    restore?: boolean,
    completionBaseline?: SavedCatalogPlaylist,
    sourceRecordingIds?: readonly (string | null)[],
    baseRevision?: number,
  ) => Promise<{ addedCount: number }>;
  renamePlaylist: (
    playlistId: string,
    name: string,
    description?: string,
    folderId?: string | null,
  ) => Promise<void>;
  addToPlaylist: (playlistId: string, recordingId: string, releaseId?: string | null) => Promise<void>;
  upsertRecordingSafe: (recording: MusicRecording) => Promise<MusicRecording>;
  createPlaylistWithTracks: (
    name: string,
    description: string,
    recordingsToUpsert: MusicRecording[],
    orderedRefs: Array<PlaylistTrackImportRef>,
    coverUrl?: string | null,
    folderId?: string | null,
  ) => Promise<MusicUserPlaylist>;
  bulkImportPlaylistTracks: (
    playlistId: string,
    recordingsToUpsert: MusicRecording[],
    orderedRefs: Array<PlaylistTrackImportRef>,
  ) => Promise<MusicUserPlaylist>;
  replacePlaylistSnapshot: (
    playlistId: string,
    payload: {
      name?: string;
      description?: string;
      cover_url?: string | null;
      recordingsToUpsert: MusicRecording[];
      orderedRefs: Array<{ recording_id: string; release_id: string | null }>;
    },
  ) => Promise<MusicUserPlaylist>;
  upsertImportLinkLocal: (link: ImportLinkRecord) => Promise<void>;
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
    opts?: { source?: 'individual' | 'batch' },
  ) => Promise<void>;
  replaceOfflineAudio: (
    input: ReplaceOfflineTrackAudioInput,
  ) => Promise<ReplaceOfflineTrackAudioResult>;
  removeOffline: (recordingId: string, opts?: { skipQuotaRefresh?: boolean }) => Promise<void>;
  refreshStorageQuota: () => Promise<void>;
  retryOfflineJob: (recordingId: string) => void;
  clearOfflineJob: (recordingId: string) => void;
  cacheReleaseCoverOffline: (releaseId: string, coverArt: MusicCoverArt) => Promise<void>;

  playRecording: (recordingId: string, queue?: string[], telemetry?: AudioTelemetry | null, queueIndex?: number, releaseId?: string) => void;
  setPlaying: (playing: boolean) => void;
  playNext: () => void;
  playPrevious: () => void;

  // Schema v2 actions & Safe Mode RAM teardown
  recordListeningCheckpoint: (record: ListeningHistoryRecord) => Promise<void>;
  toggleSaveAlbum: (record: SavedAlbumRecord) => Promise<boolean>;
  removeAlbumFromLibrary: (params: { albumKeys?: string[]; releaseId?: string | null }) => Promise<void>;
  toggleFollowArtist: (record: SavedArtistRecord) => Promise<boolean>;
  toggleArtistNotifications: (record: SavedArtistRecord) => Promise<void>;
  createPlaylistFolder: (name: string) => Promise<PlaylistFolderRecord>;
  renamePlaylistFolder: (folderId: string, name: string) => Promise<PlaylistFolderRecord | null>;
  removePlaylistFolder: (folderId: string) => Promise<void>;
  applySyncedLibraryEntities: (entities: SyncEntityRecord[]) => Promise<void>;
  acknowledgeCompletion: (id: string, mutationId: string) => Promise<void>;
  togglePin: (record: PinnedItemRecord) => Promise<PinnedItemRecord[]>;
  addRecentSearch: (queryRaw: string, filter?: RecentSearchRecord['filter']) => Promise<void>;
  removeRecentSearch: (queryNorm: string) => Promise<void>;
  clearAllRecentSearches: () => Promise<void>;
  recordEntityAlias: (alias: EntityAliasRecord) => Promise<void>;
  setRecommendationFeedback: (entityKey: string, action: 'show_less' | 'hide') => Promise<void>;
  clearRecommendationFeedback: (entityKey: string) => Promise<void>;
  clearHistoryAndEvents: () => Promise<void>;
  // Schema v3 Podcast actions (Phase 7 / F3 / P1)
  upsertPodcastShowLocal: (show: PodcastShowRecord) => Promise<void>;
  upsertPodcastEpisodesLocal: (episodes: PodcastEpisodeRecord[]) => Promise<void>;
  togglePodcastSubscription: (podcastId: string, provider?: string) => Promise<boolean>;
  togglePodcastNotify: (podcastId: string) => Promise<boolean>;
  updatePodcastProgress: (
    episodeId: string,
    podcastId: string,
    positionMs: number,
    durationMs: number | null,
  ) => Promise<PodcastProgressRecord>;
  markEpisodePlayed: (episodeId: string, podcastId: string, played: boolean, durationMs?: number | null) => Promise<void>;
  commitOfflineEpisode: (episode: PodcastEpisodeRecord, audioBlob: StoredAudioBlob) => Promise<PodcastEpisodeRecord>;
  removeOfflineEpisode: (episodeId: string) => Promise<void>;
  // Schema v4 actions (Phase 11 / U7)
  cacheLyrics: (record: LyricsCacheRecord) => Promise<void>;
  saveAudiobook: (record: AudiobookRecord) => Promise<void>;
  removeAudiobook: (audiobookId: string) => Promise<void>;
  addAudiobookBookmark: (audiobookId: string, positionMs: number, note: string) => Promise<AudiobookBookmarkRecord>;
  removeAudiobookBookmark: (bookmarkId: string) => Promise<void>;
  togglePresaveRelease: (record: PresavedReleaseRecord) => Promise<boolean>;
  saveCollaborationMeta: (record: CollaborationMetaRecord) => Promise<void>;
  removeCollaborationMeta: (playlistId: string) => Promise<void>;
  resetSensitiveRamState: () => void;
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
  offlineAudioRevisionByRecording: {},

  listeningHistory: [],
  savedAlbums: {},
  savedArtists: {},
  playlistFolders: [],
  pinnedItems: [],
  recentSearches: [],
  importLinks: [],
  entityAliases: {},
  recommendationFeedback: {},

  podcastShows: {},
  podcastEpisodes: {},
  podcastSubscriptions: {},
  podcastProgress: {},

  lyricsCache: {},
  audiobooks: {},
  audiobookBookmarks: [],
  presavedReleases: {},
  collaborationMeta: {},

  preferredQuality: useMusicPreferencesStore.getState().preferredQuality,
  currentRecordingId: null,
  queue: [],
  isPlaying: false,
  playbackSource: null,
  activeTelemetry: null,

  hydrateOfflineLibrary: async () => {
    if (get().hydrating) return;
    set({ hydrating: true, hydrationError: null });
    try {
      const [
        recs,
        rels,
        likes,
        pls,
        offline,
        quota,
        history,
        sAlbums,
        sArtists,
        folders,
        pins,
        searches,
        imports,
        aliases,
        recFeedback,
        pShows,
        pEpisodes,
        pSubs,
        pProg,
        lCache,
        aBooks,
        aBookmarks,
        pReleases,
        cMeta,
      ] = await Promise.all([
        listRecordings(),
        listReleases(),
        listLikedTracks(),
        listUserPlaylists(),
        listOfflineIndex().catch(() => [] as OfflineIndexRecord[]),
        requestPersistentStorageAndEstimate(),
        listListeningHistory().catch(() => [] as ListeningHistoryRecord[]),
        listSavedAlbums().catch(() => [] as SavedAlbumRecord[]),
        listSavedArtists().catch(() => [] as SavedArtistRecord[]),
        listPlaylistFolders().catch(() => [] as PlaylistFolderRecord[]),
        listPinnedItems().catch(() => [] as PinnedItemRecord[]),
        listRecentSearches().catch(() => [] as RecentSearchRecord[]),
        listImportLinks().catch(() => [] as ImportLinkRecord[]),
        listEntityAliases().catch(() => [] as EntityAliasRecord[]),
        listRecommendationFeedback().catch(() => [] as RecommendationFeedbackRecord[]),
        listPodcastShows().catch(() => [] as PodcastShowRecord[]),
        listPodcastEpisodes().catch(() => [] as PodcastEpisodeRecord[]),
        listPodcastSubscriptions().catch(() => [] as PodcastSubscriptionRecord[]),
        listPodcastProgress().catch(() => [] as PodcastProgressRecord[]),
        listLyricsCache().catch(() => [] as LyricsCacheRecord[]),
        listAudiobooks().catch(() => [] as AudiobookRecord[]),
        listAudiobookBookmarks().catch(() => [] as AudiobookBookmarkRecord[]),
        listPresavedReleases().catch(() => [] as PresavedReleaseRecord[]),
        listCollaborationMeta().catch(() => [] as CollaborationMetaRecord[]),
        hydratePersistentCoverIndex().catch(() => undefined),
      ]);

      const collaborationMeta: Record<string, CollaborationMetaRecord> = {};
      for (const cm of cMeta) collaborationMeta[cm.playlist_id] = cm;

      const lyricsCache: Record<string, LyricsCacheRecord> = {};
      for (const lc of lCache) lyricsCache[lc.recording_id] = lc;

      const audiobooks: Record<string, AudiobookRecord> = {};
      for (const ab of aBooks) audiobooks[ab.audiobook_id] = ab;

      const presavedReleases: Record<string, PresavedReleaseRecord> = {};
      for (const pr of pReleases) presavedReleases[pr.release_key] = pr;

      const podcastShows: Record<string, PodcastShowRecord> = {};
      for (const ps of pShows) podcastShows[ps.podcast_id] = ps;

      const podcastEpisodes: Record<string, PodcastEpisodeRecord> = {};
      for (const pe of pEpisodes) podcastEpisodes[pe.episode_id] = pe;

      const podcastSubscriptions: Record<string, PodcastSubscriptionRecord> = {};
      for (const sub of pSubs) podcastSubscriptions[sub.podcast_id] = sub;

      const podcastProgress: Record<string, PodcastProgressRecord> = {};
      for (const pr of pProg) podcastProgress[pr.episode_id] = pr;

      const savedAlbums: Record<string, SavedAlbumRecord> = {};
      for (const a of sAlbums) savedAlbums[a.album_key] = a;

      const savedArtists: Record<string, SavedArtistRecord> = {};
      for (const a of sArtists) savedArtists[a.artist_key] = a;

      const entityAliases: Record<string, EntityAliasRecord> = {};
      for (const al of aliases) entityAliases[al.ref_key] = al;

      const recommendationFeedback: Record<string, RecommendationFeedbackRecord> = {};
      for (const fb of recFeedback) recommendationFeedback[fb.entity_key] = fb;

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
        listeningHistory: history,
        savedAlbums,
        savedArtists,
        playlistFolders: folders,
        pinnedItems: pins,
        recentSearches: searches,
        importLinks: imports,
        entityAliases,
        recommendationFeedback,
        podcastShows,
        podcastEpisodes,
        podcastSubscriptions,
        podcastProgress,
        lyricsCache,
        audiobooks,
        audiobookBookmarks: aBookmarks,
        presavedReleases,
        collaborationMeta,
        storageQuota: quota,
        hydrated: true,
        hydrating: false,
        hydrationError: null,
      });
      for (const playlist of pls) {
        if (playlist.completionPending && !musicLibrarySync.readOutbox().some(m =>
          m.entity_type === 'playlist' && m.entity_id === playlist.playlist_id)) {
          musicLibrarySync.enqueueUpsert('playlist', playlist.playlist_id, playlist);
        }
      }
      void import('../services/musicEditionCover')
        .then((mod) => mod.scheduleLegacyCoverBackfill())
        .catch(() => undefined);
      void repairCorruptedRecordingsDb({
        isSafeModeActive: () => selectIsMusicLockedBySafeMode(useContentSafetyStore.getState()),
      })
        .then((res) => {
          if (res.repairedRecordings.length === 0) return;
          set((s) => {
            const nextRecs = { ...s.recordings };
            for (const rec of res.repairedRecordings) {
              nextRecs[rec.recording_id] = rec;
            }
            return { recordings: nextRecs };
          });
          if (!selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
            for (const rec of res.repairedRecordings) {
              musicLibrarySync.enqueueUpsert('recording', rec.recording_id, stripLocalOnlyCoverForSync(rec));
            }
          }
        })
        .catch(() => undefined);
    } catch (err) {
      set({
        hydrating: false,
        hydrationError: err instanceof Error ? err.message : 'indexeddb_load_failed',
      });
    }
  },

  setPreferredQuality: (quality) => {
    set({ preferredQuality: quality });
    if (useMusicPreferencesStore.getState().preferredQuality !== quality) {
      useMusicPreferencesStore.getState().setPreferredQuality(quality);
    }
  },

  upsertRecordingLocal: async (recording) => {
    await putRecording(recording);
    set((s) => ({ recordings: { ...s.recordings, [recording.recording_id]: recording } }));
    musicLibrarySync.enqueueUpsert('recording', recording.recording_id, recording);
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
    if (liked) {
      musicLibrarySync.enqueueUpsert('recording', recording.recording_id, recording);
      musicLibrarySync.enqueueUpsert('liked_track', recording.recording_id, record);
    } else {
      musicLibrarySync.enqueueDelete('liked_track', recording.recording_id);
    }
    void recordMusicListeningEvent({
      localEntityId: recording.recording_id,
      artistNames: recording.track_artists,
      kind: liked ? 'like' : 'unlike',
      context: 'library',
    });
    return liked;
  },

  createPlaylist: async (name, description = '', coverUrl = null, folderId = null) => {
    const created = await createUserPlaylist(name, description, coverUrl, folderId);
    set((s) => ({ playlists: [created, ...s.playlists] }));
    musicLibrarySync.enqueueUpsert('playlist', created.playlist_id, created);
    return created;
  },

  acknowledgeCompletion: async (id, mutationId) => {
    await acknowledgePlaylistCompletion(id, mutationId);
    set(s => ({ playlists: s.playlists.map(p => {
      if (p.playlist_id !== id || p.completionPending?.mutationId !== mutationId) return p;
      const { completionPending: _done, ...playlist } = p;
      return playlist;
    }) }));
  },

  adoptSharedCatalogPlaylist: async (snapshot, restore = false, completionBaseline, sourceRecordingIds, baseRevision) => {
    const hiddenKey = `imagex_music_hidden_playlist:${snapshot.playlist_id}`;
    try {
      if (!restore && !completionBaseline && localStorage.getItem(hiddenKey)) return { addedCount: 0 };
    } catch { /* Storage unavailable. */ }
    const { playlist, recordings, addedCount, completionCommitted } = await adoptCatalogPlaylist(
      snapshot,
      completionBaseline,
      sourceRecordingIds,
      baseRevision,
    );
    if (restore) {
      try { localStorage.removeItem(hiddenKey); } catch { /* Storage unavailable. */ }
    }
    set((state) => {
      const exists = state.playlists.some(item => item.playlist_id === playlist.playlist_id);
      if (exists && !completionBaseline) return state;
      return {
        playlists: exists
          ? state.playlists.map(item => item.playlist_id === playlist.playlist_id ? playlist : item)
          : [playlist, ...state.playlists],
        recordings: { ...Object.fromEntries(recordings.map(recording => [recording.recording_id, recording])), ...state.recordings },
      };
    });
    // A legacy entry can gain verified playback evidence without changing the count.
    if (restore || completionCommitted) {
      musicLibrarySync.enqueueUpsert('playlist', playlist.playlist_id, playlist);
    }
    return { addedCount };
  },

  renamePlaylist: async (playlistId, name, description, folderId) => {
    const updated = await updateUserPlaylist(playlistId, {
      name,
      description,
      ...(folderId !== undefined ? { folder_id: folderId } : {}),
    });
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
    musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
  },

  addToPlaylist: async (playlistId, recordingId, releaseId = null) => {
    const updated = await addTrackToPlaylist(playlistId, recordingId, releaseId);
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
    musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
    const recording = get().recordings[recordingId];
    if (recording) void recordMusicListeningEvent({
      localEntityId: recordingId,
      artistNames: recording.track_artists,
      kind: 'add_to_playlist',
      context: 'library',
    });
  },

  upsertRecordingSafe: async (recording) => {
    const { recording: merged, changed } = await mergeUpsertRecordingSafeDb(recording);
    set((s) => ({
      recordings: { ...s.recordings, [merged.recording_id]: merged },
    }));
    if (changed && !selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      musicLibrarySync.enqueueUpsert('recording', merged.recording_id, stripLocalOnlyCoverForSync(merged));
    }
    return merged;
  },

  createPlaylistWithTracks: async (name, description, recordingsToUpsert, orderedRefs, coverUrl = null, folderId = null) => {
    const { playlist, upsertedRecordings } = await createPlaylistWithTracksDb(
      name,
      description,
      recordingsToUpsert,
      orderedRefs,
      coverUrl,
      folderId,
    );
    set((s) => {
      const nextRecs = { ...s.recordings };
      for (const rec of upsertedRecordings) {
        nextRecs[rec.recording_id] = rec;
      }
      return {
        recordings: nextRecs,
        playlists: [playlist, ...s.playlists],
      };
    });
    if (!selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      for (const rec of upsertedRecordings) {
        musicLibrarySync.enqueueUpsert('recording', rec.recording_id, stripLocalOnlyCoverForSync(rec));
      }
      musicLibrarySync.enqueueUpsert('playlist', playlist.playlist_id, playlist);
    }
    return playlist;
  },

  bulkImportPlaylistTracks: async (playlistId, recordingsToUpsert, orderedRefs) => {
    const { playlist: updated, upsertedRecordings } = await bulkImportPlaylistTracksWithReportDb(
      playlistId,
      recordingsToUpsert,
      orderedRefs,
    );
    set((s) => {
      const nextRecs = { ...s.recordings };
      for (const rec of upsertedRecordings) {
        nextRecs[rec.recording_id] = rec;
      }
      return {
        recordings: nextRecs,
        playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
      };
    });
    if (!selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      for (const rec of upsertedRecordings) {
        musicLibrarySync.enqueueUpsert('recording', rec.recording_id, stripLocalOnlyCoverForSync(rec));
      }
      musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
    }
    return updated;
  },

  replacePlaylistSnapshot: async (playlistId, payload) => {
    const updated = await replacePlaylistSnapshotDb(playlistId, payload);
    set((s) => {
      const nextRecs = { ...s.recordings };
      for (const rec of payload.recordingsToUpsert) {
        nextRecs[rec.recording_id] = rec;
      }
      return {
        recordings: nextRecs,
        playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
      };
    });
    musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
    return updated;
  },

  upsertImportLinkLocal: async (link) => {
    await putImportLinkDb(link);
    set((s) => {
      const others = s.importLinks.filter(
        (l) => l.import_id !== link.import_id && l.playlist_id !== link.playlist_id,
      );
      return { importLinks: [link, ...others] };
    });
  },

  removeFromPlaylist: async (playlistId, entryId) => {
    const updated = await removeUserPlaylistEntry(playlistId, entryId);
    if (!updated) return;
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
    musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
  },

  reorderPlaylist: async (playlistId, fromIndex, toIndex) => {
    const updated = await reorderUserPlaylist(playlistId, fromIndex, toIndex);
    set((s) => ({
      playlists: s.playlists.map((p) => (p.playlist_id === playlistId ? updated : p)),
    }));
    musicLibrarySync.enqueueUpsert('playlist', updated.playlist_id, updated);
  },

  deletePlaylist: async (playlistId) => {
    await deleteUserPlaylist(playlistId);
    if (playlistId.startsWith('catalog-playlist:')) {
      try { localStorage.setItem(`imagex_music_hidden_playlist:${playlistId}`, '1'); } catch { /* Storage unavailable. */ }
    }
    set((s) => ({
      playlists: s.playlists.filter((p) => p.playlist_id !== playlistId),
    }));
    musicLibrarySync.enqueueDelete('playlist', playlistId);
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

  commitOfflineTrack: async (indexRecord, audioBlob, coverBlob = null, recording = null, opts) => {
    await saveOfflineTrack(indexRecord, audioBlob, coverBlob, recording);
    if (opts?.source !== 'batch') {
      try {
        const { markIndividualOfflineDownload } = await import('../services/musicAlbumDownload');
        markIndividualOfflineDownload(indexRecord.recording_id);
      } catch {
        /* Ignore provenance persistence errors. */
      }
    }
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

  replaceOfflineAudio: async (input) => {
    const { invalidatePreResolvedAccess } = await import('../services/musicPlaybackResilience');
    const prevRec = get().recordings[input.recordingId];
    const oldExternalId = prevRec?.source_ref?.external_id ?? null;
    const result = await replaceOfflineTrackAudio(input);

    set((s) => {
      const nextRev = (s.offlineAudioRevisionByRecording[input.recordingId] || 0) + 1;
      return {
        recordings: {
          ...s.recordings,
          [input.recordingId]: result.recording,
        },
        releases: result.release
          ? { ...s.releases, [result.release.release_id]: result.release }
          : s.releases,
        offlineIndex: {
          ...s.offlineIndex,
          [input.recordingId]: result.offlineRecord,
        },
        entityAliases: {
          ...s.entityAliases,
          [result.alias.ref_key]: result.alias,
        },
        offlineAudioRevisionByRecording: {
          ...s.offlineAudioRevisionByRecording,
          [input.recordingId]: nextRev,
        },
        offlineJobs: {
          ...s.offlineJobs,
          [input.recordingId]: {
            recording_id: input.recordingId,
            release_id: result.offlineRecord.release_id,
            quality_profile: result.offlineRecord.quality_profile,
            state: 'available_offline',
            progress: 100,
            error_code: null,
            message_key: null,
            retryable: false,
            updated_at: result.offlineRecord.saved_at,
          },
        },
      };
    });

    invalidatePreResolvedAccess(input.recordingId);
    if (oldExternalId) invalidatePreResolvedAccess(oldExternalId);
    invalidatePreResolvedAccess(input.newExternalId);

    useMusicPlayerStore.getState().patchQueueEntryByRecordingId(input.recordingId, {
      provider: result.recording.source_ref?.provider,
      externalId: input.newExternalId,
      durationMs: result.recording.duration_ms,
    });

    musicLibrarySync.enqueueUpsert('recording', input.recordingId, result.recording);
    void patchRecordingSource(input.recordingId, {
      source_ref: result.recording.source_ref,
      duration_ms: result.recording.duration_ms,
      release_id: result.offlineRecord.release_id,
    }).catch(() => undefined);

    requestPersistentStorageAndEstimate()
      .then((quota) => set({ storageQuota: quota }))
      .catch(() => undefined);

    return result;
  },

  removeOffline: async (recordingId, opts) => {
    const { clearIndividualOfflineDownload, clearTrackBatchState } = await import('../services/musicAlbumDownload');
    const prevState = get();
    const prevIdx = prevState.offlineIndex[recordingId];
    const prevRec = prevState.recordings[recordingId];
    const releaseId = prevIdx?.release_id ?? prevState.offlineJobs[recordingId]?.release_id ?? null;

    await removeOfflineTrack(recordingId);

    const refKeysToClear: string[] = [`device:song:${recordingId}`];
    if (prevRec?.source_ref?.external_id) {
      refKeysToClear.push(`${prevRec.source_ref.provider}:song:${prevRec.source_ref.external_id}`);
      refKeysToClear.push(`youtube_music:song:${prevRec.source_ref.external_id}`);
    }
    if (recordingId.startsWith('rec:')) {
      const parts = recordingId.split(':');
      if (parts.length >= 3) {
        refKeysToClear.push(`${parts[1]}:song:${parts.slice(2).join(':')}`);
      }
    }
    clearTrackBatchState(releaseId, refKeysToClear);
    clearIndividualOfflineDownload(recordingId);

    const quota = opts?.skipQuotaRefresh ? undefined : await requestPersistentStorageAndEstimate();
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
      return quota !== undefined
        ? { offlineIndex: nextIdx, offlineJobs: nextJobs, storageQuota: quota }
        : { offlineIndex: nextIdx, offlineJobs: nextJobs };
    });
  },

  refreshStorageQuota: async () => {
    const quota = await requestPersistentStorageAndEstimate();
    set({ storageQuota: quota });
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

  playRecording: (recordingId, queue, telemetry = null, queueIndex, explicitReleaseId) => {
    const s = get();
    const ids = queue && queue.length > 0 ? queue : s.queue.includes(recordingId) ? s.queue : [recordingId];
    const startIdx = queueIndex !== undefined && ids[queueIndex] === recordingId ? queueIndex : Math.max(0, ids.indexOf(recordingId));
    const toEntry = (id: string): MusicQueueEntry => {
      const rec = s.recordings[id];
      const off = s.offlineIndex[id];
      const rel = explicitReleaseId ? s.releases[explicitReleaseId] : findUnambiguousCoverRelease(id, s.releases, off);
      const artists =
        rec && rec.track_artists.length > 0
          ? rec.track_artists
          : rel?.album_artist
            ? [rel.album_artist]
            : [];
      const artistDisp = [
        artists.join(', '),
        rec && rec.featuring_artists.length > 0 ? `feat. ${rec.featuring_artists.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const releaseId = rel?.release_id ?? explicitReleaseId ?? off?.release_id ?? null;
      const knownReleaseId = rel?.release_id ?? explicitReleaseId;
      const albumRef = knownReleaseId ? editionRefFromReleaseId(knownReleaseId) : off ? editionRefFromOfflineCover(off) : null;
      const resolvedArt = pickArtworkFromCandidates(!releaseId && rec?.cover_url ? [rec.cover_url] : []);
      const sourceProvider = normalizeMusicProvider(rec?.source_ref?.provider);
      const ytId =
        sourceProvider === 'youtube_music' && rec?.source_ref?.external_id
          ? rec.source_ref.external_id
          : null;
      const useDeviceRef = !ytId || shouldUseDeviceRefForOfflineSong(rec, off, false);
      return withFreshEntryId({
        kind: 'song',
        ref: useDeviceRef
          ? { provider: 'device', kind: 'song', id }
          : { provider: 'youtube_music', kind: 'song', id: ytId },
        recording_id: id,
        release_id: releaseId,
        album_ref: albumRef,
        album_art: artworkFromStoredCover(rel?.cover_art) ??
          (albumRef ? shareableSavedAlbumArtwork(albumRef, s.savedAlbums) : null),
        title: rec?.title || id,
        version_tag: rec?.version_tag ?? null,
        artist_display: artistDisp,
        artists: artists.map((name) => ({ name, artist: null })),
        featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
        album_title: rel?.album_title ?? null,
        art: resolvedArt,
        cover_blob_key: off?.cover_blob_key ?? null,
        duration_ms: rec?.duration_ms ?? null,
        explicit: null,
      });
    };

    const entries = ids.map(toEntry);
    const activeEntry = entries[startIdx] ?? entries[0];
    const isOffline = hasMatchingOfflineCopy(activeEntry, {
      recordings: s.recordings,
      offlineIndex: s.offlineIndex,
      podcastEpisodes: s.podcastEpisodes,
    });
    const effectiveTelemetry = isOffline ? (s.offlineIndex[recordingId]?.telemetry ?? null) : telemetry;

    useMusicPlayerStore.getState().playEntries(entries, startIdx);
    useMusicPlayerStore.getState().setPlaybackMeta({
      playbackSource: isOffline ? 'offline_blob' : 'remote_stream',
      activeTelemetry: effectiveTelemetry,
    });
  },

  setPlaying: (playing) => {
    useMusicPlayerStore.getState().setPlaying(playing);
    set({ isPlaying: playing });
  },

  playNext: () => {
    useMusicPlayerStore.getState().nextTrack(false);
  },

  playPrevious: () => {
    useMusicPlayerStore.getState().previousTrack(0);
  },

  recordListeningCheckpoint: async (record) => {
    if (useMusicPreferencesStore.getState().isPrivateSessionActive()) return;
    await upsertListeningHistory(record);
    set((s) => {
      const next = [record, ...s.listeningHistory.filter((h) => h.entity_key !== record.entity_key)]
        .sort((a, b) => b.last_played_at - a.last_played_at)
        .slice(0, 100);
      return { listeningHistory: next };
    });
  },

  toggleSaveAlbum: async (record) => {
    const saved = await toggleSavedAlbum(record);
    set((s) => {
      const next = { ...s.savedAlbums };
      if (saved) next[record.album_key] = record;
      else delete next[record.album_key];
      return { savedAlbums: next };
    });
    if (saved) {
      musicLibrarySync.enqueueUpsert('saved_album', record.album_key, record);
    } else {
      musicLibrarySync.enqueueDelete('saved_album', record.album_key);
    }
    if (saved) void recordMusicListeningEvent({
      localEntityId: record.album_key,
      artistNames: [record.artist_display],
      kind: 'save_album',
      context: 'library',
    });
    return saved;
  },

  removeAlbumFromLibrary: async ({ albumKeys = [], releaseId = null }) => {
    const state = get();
    const keysToDelete = new Set<string>();
    for (const k of albumKeys) {
      if (k && k.trim()) keysToDelete.add(k.trim());
    }
    const cleanReleaseId = (releaseId || '').trim();
    const isCatalogRelease = cleanReleaseId.startsWith('catalog:');
    if (cleanReleaseId) {
      keysToDelete.add(`device:${cleanReleaseId}`);
      if (isCatalogRelease) {
        const parts = cleanReleaseId.split(':');
        if (parts.length >= 3) {
          const prov = parts[1];
          const rawId = parts.slice(2).join(':');
          keysToDelete.add(`${prov}:${rawId}`);
          keysToDelete.add(`${prov}:${cleanReleaseId}`);
        }
      }
      for (const [k, rec] of Object.entries(state.savedAlbums)) {
        if (rec.release_id === cleanReleaseId) keysToDelete.add(k);
      }
    }
    const keyList = Array.from(keysToDelete);
    try {
      await deleteSavedAlbumKeys(keyList);
    } catch { /* ignore IDB error */ }
    if (isCatalogRelease) {
      try {
        await deleteReleaseRecord(cleanReleaseId);
      } catch { /* ignore IDB error */ }
    }
    set((s) => {
      const nextSaved = { ...s.savedAlbums };
      for (const k of keyList) delete nextSaved[k];
      const nextReleases = { ...s.releases };
      if (isCatalogRelease) delete nextReleases[cleanReleaseId];
      return { savedAlbums: nextSaved, releases: nextReleases };
    });
    for (const k of keyList) {
      musicLibrarySync.enqueueDelete('saved_album', k);
    }
    if (isCatalogRelease) {
      try {
        await deleteSharedAlbum(cleanReleaseId);
      } catch { /* tolerate offline or already removed on server */ }
    }
  },

  toggleFollowArtist: async (record) => {
    const followed = await toggleSavedArtist(record);
    set((s) => {
      const next = { ...s.savedArtists };
      if (followed) next[record.artist_key] = record;
      else delete next[record.artist_key];
      return { savedArtists: next };
    });
    if (followed) {
      musicLibrarySync.enqueueUpsert('saved_artist', record.artist_key, record);
    } else {
      musicLibrarySync.enqueueDelete('saved_artist', record.artist_key);
    }
    if (followed) void recordMusicListeningEvent({
      localEntityId: record.artist_key,
      artistNames: [record.name],
      kind: 'follow_artist',
      context: 'library',
    });
    return followed;
  },

  toggleArtistNotifications: async (record) => {
    const next = await toggleSavedArtistNotifications(record);
    set((s) => ({ savedArtists: { ...s.savedArtists, [record.artist_key]: next } }));
    musicLibrarySync.enqueueUpsert('saved_artist', next.artist_key, next);
    void syncArtistNotificationWatch({
      artistKey: next.artist_key,
      name: next.name,
      providerId: next.ref?.provider ?? null,
      providerArtistId: next.ref?.id ?? null,
      enabled: Boolean(next.notify_releases),
    }).catch(() => undefined);
  },

  createPlaylistFolder: async (rawName) => {
    const name = (rawName || '').trim().slice(0, 80);
    if (!name) throw new Error('folder_name_required');
    const now = Date.now();
    const folder: PlaylistFolderRecord = {
      folder_id: `fld_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      position: get().playlistFolders.length,
      created_at: now,
      updated_at: now,
    };
    await putPlaylistFolder(folder);
    set((s) => ({ playlistFolders: [...s.playlistFolders, folder] }));
    musicLibrarySync.enqueueUpsert('playlist_folder', folder.folder_id, folder);
    return folder;
  },

  renamePlaylistFolder: async (folderId, rawName) => {
    const name = (rawName || '').trim().slice(0, 80);
    if (!name) throw new Error('folder_name_required');
    const existing = get().playlistFolders.find((f) => f.folder_id === folderId);
    if (!existing) return null;
    const updated: PlaylistFolderRecord = {
      ...existing,
      name,
      updated_at: Date.now(),
    };
    await putPlaylistFolder(updated);
    set((s) => ({
      playlistFolders: s.playlistFolders.map((f) => (f.folder_id === folderId ? updated : f)),
    }));
    musicLibrarySync.enqueueUpsert('playlist_folder', updated.folder_id, updated);
    return updated;
  },

  removePlaylistFolder: async (folderId) => {
    await deletePlaylistFolder(folderId);
    set((s) => ({ playlistFolders: s.playlistFolders.filter((f) => f.folder_id !== folderId) }));
    musicLibrarySync.enqueueDelete('playlist_folder', folderId);
  },

  togglePin: async (record) => {
    const pins = await togglePinnedItem(record);
    set({ pinnedItems: pins });
    const stillPinned = pins.some((p) => p.pin_key === record.pin_key);
    if (!stillPinned) {
      musicLibrarySync.enqueueDelete('pinned_item', record.pin_key);
    }
    for (const p of pins) {
      musicLibrarySync.enqueueUpsert('pinned_item', p.pin_key, p);
    }
    return pins;
  },

  applySyncedLibraryEntities: async (entities) => {
    if (!Array.isArray(entities) || entities.length === 0) return;
    const offlineIdx = get().offlineIndex;
    const safeEntities = entities.filter(
      (ent) => !(ent && ent.entity_type === 'recording' && ent.deleted && offlineIdx[ent.entity_id]),
    );
    if (safeEntities.length === 0) return;
    try {
      await applySyncedEntitiesDb(safeEntities);
    } catch {
      // Tolerate IndexedDB unavailable in non-IDB environments; still update RAM state
    }
    set((s) => {
      const nextRecordings = { ...s.recordings };
      const nextLikedTracks = { ...s.likedTracks };
      const playlistMap = new Map<string, MusicUserPlaylist>();
      for (const pl of s.playlists) playlistMap.set(pl.playlist_id, pl);
      const nextSavedAlbums = { ...s.savedAlbums };
      const nextSavedArtists = { ...s.savedArtists };
      const folderMap = new Map<string, PlaylistFolderRecord>();
      for (const f of s.playlistFolders) folderMap.set(f.folder_id, f);
      const pinMap = new Map<string, PinnedItemRecord>();
      for (const p of s.pinnedItems) pinMap.set(p.pin_key, p);

      for (const ent of safeEntities) {
        if (!ent || !ent.entity_id) continue;
        const id = ent.entity_id;
        switch (ent.entity_type) {
          case 'recording': {
            if (ent.deleted) {
              delete nextRecordings[id];
            } else if (ent.payload) {
              const existing = nextRecordings[id];
              nextRecordings[id] = {
                ...(existing || {}),
                ...(ent.payload as unknown as MusicRecording),
                recording_id: id,
              };
            }
            break;
          }
          case 'playlist': {
            if (ent.deleted) {
              playlistMap.delete(id);
              if (id.startsWith('catalog-playlist:')) {
                try {
                  localStorage.setItem(`imagex_music_hidden_playlist:${id}`, '1');
                } catch {
                  // Storage unavailable
                }
              }
            } else if (ent.payload) {
              const existing = playlistMap.get(id);
              const incoming = ent.payload as unknown as MusicUserPlaylist;
              playlistMap.set(id, {
                ...incoming,
                playlist_id: id,
                cover_blob_key: existing?.cover_blob_key ?? null,
                folder_id: incoming.folder_id ?? null,
                entries: Array.isArray(incoming.entries) ? incoming.entries : [],
              });
              if (id.startsWith('catalog-playlist:')) {
                try {
                  localStorage.removeItem(`imagex_music_hidden_playlist:${id}`);
                } catch {
                  // Storage unavailable
                }
              }
            }
            break;
          }
          case 'liked_track': {
            if (ent.deleted) {
              delete nextLikedTracks[id];
            } else if (ent.payload) {
              const incoming = ent.payload as unknown as LikedTrackRecord;
              nextLikedTracks[id] = { ...incoming, recording_id: id };
            }
            break;
          }
          case 'saved_album': {
            if (ent.deleted) {
              delete nextSavedAlbums[id];
            } else if (ent.payload) {
              const existing = nextSavedAlbums[id];
              const incoming = ent.payload as unknown as SavedAlbumRecord;
              nextSavedAlbums[id] = {
                ...incoming,
                album_key: id,
                cover_blob_key: existing?.cover_blob_key ?? null,
              };
            }
            break;
          }
          case 'saved_artist': {
            if (ent.deleted) {
              delete nextSavedArtists[id];
            } else if (ent.payload) {
              const incoming = ent.payload as unknown as SavedArtistRecord;
              nextSavedArtists[id] = { ...incoming, artist_key: id };
            }
            break;
          }
          case 'playlist_folder': {
            if (ent.deleted) {
              folderMap.delete(id);
            } else if (ent.payload) {
              const incoming = ent.payload as unknown as PlaylistFolderRecord;
              folderMap.set(id, { ...incoming, folder_id: id });
            }
            break;
          }
          case 'pinned_item': {
            if (ent.deleted) {
              pinMap.delete(id);
            } else if (ent.payload) {
              const existing = pinMap.get(id);
              const incoming = ent.payload as unknown as PinnedItemRecord;
              pinMap.set(id, {
                ...incoming,
                pin_key: id,
                cover_blob_key: existing?.cover_blob_key ?? null,
              });
            }
            break;
          }
        }
      }

      // GOLDEN OFFLINE RULE: NEVER touch offlineIndex or offlineJobs
      return {
        recordings: nextRecordings,
        likedTracks: nextLikedTracks,
        playlists: Array.from(playlistMap.values()).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)),
        savedAlbums: nextSavedAlbums,
        savedArtists: nextSavedArtists,
        playlistFolders: Array.from(folderMap.values()).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
        pinnedItems: Array.from(pinMap.values()).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
      };
    });
  },

  addRecentSearch: async (queryRaw, filter = 'all') => {
    if (useMusicPreferencesStore.getState().isPrivateSessionActive()) return;
    const cleaned = (queryRaw || '').trim().slice(0, 160);
    if (!cleaned) return;
    const rec: RecentSearchRecord = {
      query_norm: cleaned.toLowerCase(),
      query_raw: cleaned,
      filter,
      searched_at: Date.now(),
    };
    const next = await putRecentSearch(rec);
    set({ recentSearches: next });
  },

  removeRecentSearch: async (queryNorm) => {
    await deleteRecentSearch(queryNorm);
    set((s) => ({ recentSearches: s.recentSearches.filter((r) => r.query_norm !== queryNorm) }));
  },

  clearAllRecentSearches: async () => {
    await clearRecentSearches();
    set({ recentSearches: [] });
  },

  recordEntityAlias: async (alias) => {
    await putEntityAlias(alias);
    set((s) => ({ entityAliases: { ...s.entityAliases, [alias.ref_key]: alias } }));
  },

  setRecommendationFeedback: async (entityKey, action) => {
    const rec: RecommendationFeedbackRecord = {
      entity_key: entityKey,
      action,
      updated_at: Date.now(),
    };
    await putRecommendationFeedback(rec);
    set((s) => ({ recommendationFeedback: { ...s.recommendationFeedback, [entityKey]: rec } }));
  },

  clearRecommendationFeedback: async (entityKey) => {
    await deleteRecommendationFeedback(entityKey);
    set((s) => {
      const next = { ...s.recommendationFeedback };
      delete next[entityKey];
      return { recommendationFeedback: next };
    });
  },

  clearHistoryAndEvents: async () => {
    await clearListeningHistoryAndEvents();
    set({ listeningHistory: [] });
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('imagex:music-listening-event'));
  },

  upsertPodcastShowLocal: async (show) => {
    await putPodcastShow(show);
    set((s) => ({ podcastShows: { ...s.podcastShows, [show.podcast_id]: show } }));
  },

  upsertPodcastEpisodesLocal: async (episodes) => {
    if (episodes.length === 0) return;
    await putPodcastEpisodes(episodes);
    set((s) => {
      const next = { ...s.podcastEpisodes };
      for (const ep of episodes) {
        const existing = next[ep.episode_id];
        next[ep.episode_id] = {
          ...ep,
          offline_blob_key: ep.offline_blob_key !== undefined ? ep.offline_blob_key : (existing?.offline_blob_key ?? null),
          offline_byte_size: ep.offline_byte_size !== undefined ? ep.offline_byte_size : (existing?.offline_byte_size ?? null),
          offline_saved_at: ep.offline_saved_at !== undefined ? ep.offline_saved_at : (existing?.offline_saved_at ?? null),
        };
      }
      return { podcastEpisodes: next };
    });
  },

  togglePodcastSubscription: async (podcastId, provider = 'podcast_rss') => {
    const existing = get().podcastSubscriptions[podcastId];
    if (existing) {
      await deletePodcastSubscription(podcastId);
      set((s) => {
        const next = { ...s.podcastSubscriptions };
        delete next[podcastId];
        return { podcastSubscriptions: next };
      });
      return false;
    }
    const rec: PodcastSubscriptionRecord = {
      podcast_id: podcastId,
      provider,
      notify_new_episodes: false,
      subscribed_at: Date.now(),
    };
    await putPodcastSubscription(rec);
    set((s) => ({ podcastSubscriptions: { ...s.podcastSubscriptions, [podcastId]: rec } }));
    return true;
  },

  togglePodcastNotify: async (podcastId) => {
    const existing = get().podcastSubscriptions[podcastId];
    const nextRec: PodcastSubscriptionRecord = existing
      ? { ...existing, notify_new_episodes: !existing.notify_new_episodes }
      : {
          podcast_id: podcastId,
          provider: 'podcast_rss',
          notify_new_episodes: true,
          subscribed_at: Date.now(),
        };
    await putPodcastSubscription(nextRec);
    set((s) => ({ podcastSubscriptions: { ...s.podcastSubscriptions, [podcastId]: nextRec } }));
    return nextRec.notify_new_episodes;
  },

  updatePodcastProgress: async (episodeId, podcastId, positionMs, durationMs) => {
    const prev = get().podcastProgress[episodeId];
    const safePos = Math.max(0, Math.round(positionMs));
    const autoPlayed = Boolean(durationMs && durationMs > 0 && safePos / durationMs >= 0.95);
    const rec: PodcastProgressRecord = {
      episode_id: episodeId,
      podcast_id: podcastId,
      position_ms: safePos,
      duration_ms: durationMs ?? prev?.duration_ms ?? null,
      played: autoPlayed || Boolean(prev?.played && safePos === (prev?.position_ms ?? 0)),
      updated_at: Date.now(),
    };
    await putPodcastProgress(rec);
    set((s) => ({ podcastProgress: { ...s.podcastProgress, [episodeId]: rec } }));
    return rec;
  },

  markEpisodePlayed: async (episodeId, podcastId, played, durationMs = null) => {
    const prev = get().podcastProgress[episodeId];
    const dur = durationMs ?? prev?.duration_ms ?? null;
    const rec: PodcastProgressRecord = {
      episode_id: episodeId,
      podcast_id: podcastId,
      position_ms: played ? (dur ?? prev?.position_ms ?? 0) : 0,
      duration_ms: dur,
      played,
      updated_at: Date.now(),
    };
    await putPodcastProgress(rec);
    set((s) => ({ podcastProgress: { ...s.podcastProgress, [episodeId]: rec } }));
  },

  commitOfflineEpisode: async (episode, audioBlob) => {
    const updated = await saveOfflinePodcastEpisode(episode, audioBlob);
    const quota = await requestPersistentStorageAndEstimate().catch(() => get().storageQuota);
    set((s) => ({
      podcastEpisodes: { ...s.podcastEpisodes, [updated.episode_id]: updated },
      storageQuota: quota,
    }));
    return updated;
  },

  removeOfflineEpisode: async (episodeId) => {
    const updated = await removeOfflinePodcastEpisode(episodeId);
    const quota = await requestPersistentStorageAndEstimate().catch(() => get().storageQuota);
    if (updated) {
      set((s) => ({
        podcastEpisodes: { ...s.podcastEpisodes, [updated.episode_id]: updated },
        storageQuota: quota,
      }));
    }
  },

  cacheLyrics: async (record) => {
    await putLyricsCache(record);
    set((s) => ({ lyricsCache: { ...s.lyricsCache, [record.recording_id]: record } }));
  },

  saveAudiobook: async (record) => {
    await putAudiobook(record);
    set((s) => ({ audiobooks: { ...s.audiobooks, [record.audiobook_id]: record } }));
  },

  removeAudiobook: async (audiobookId) => {
    await deleteAudiobook(audiobookId);
    set((s) => {
      const next = { ...s.audiobooks };
      delete next[audiobookId];
      return { audiobooks: next };
    });
  },

  addAudiobookBookmark: async (audiobookId, positionMs, note) => {
    const rec: AudiobookBookmarkRecord = {
      bookmark_id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      audiobook_id: audiobookId,
      position_ms: Math.max(0, Math.round(positionMs)),
      note: (note || '').trim().slice(0, 200),
      created_at: Date.now(),
    };
    await putAudiobookBookmark(rec);
    set((s) => ({ audiobookBookmarks: [rec, ...s.audiobookBookmarks] }));
    return rec;
  },

  removeAudiobookBookmark: async (bookmarkId) => {
    await deleteAudiobookBookmark(bookmarkId);
    set((s) => ({
      audiobookBookmarks: s.audiobookBookmarks.filter((b) => b.bookmark_id !== bookmarkId),
    }));
  },

  togglePresaveRelease: async (record) => {
    const existing = get().presavedReleases[record.release_key];
    if (existing) {
      await deletePresavedRelease(record.release_key);
      set((s) => {
        const next = { ...s.presavedReleases };
        delete next[record.release_key];
        return { presavedReleases: next };
      });
      return false;
    }
    await putPresavedRelease(record);
    set((s) => ({ presavedReleases: { ...s.presavedReleases, [record.release_key]: record } }));
    return true;
  },

  saveCollaborationMeta: async (record) => {
    await putCollaborationMeta(record);
    set((s) => ({ collaborationMeta: { ...s.collaborationMeta, [record.playlist_id]: record } }));
  },

  removeCollaborationMeta: async (playlistId) => {
    await deleteCollaborationMeta(playlistId);
    set((s) => {
      const next = { ...s.collaborationMeta };
      delete next[playlistId];
      return { collaborationMeta: next };
    });
  },

  resetSensitiveRamState: () => {
    useMusicPreferencesStore.getState().clearPrivateSession();
    set({
      hydrated: false,
      hydrating: false,
      hydrationError: null,
      recordings: {},
      releases: {},
      likedTracks: {},
      playlists: [],
      offlineIndex: {},
      offlineJobs: {},
      offlineAudioRevisionByRecording: {},
      listeningHistory: [],
      savedAlbums: {},
      savedArtists: {},
      playlistFolders: [],
      pinnedItems: [],
      recentSearches: [],
      importLinks: [],
      entityAliases: {},
      recommendationFeedback: {},
      podcastShows: {},
      podcastEpisodes: {},
      podcastSubscriptions: {},
      podcastProgress: {},
      lyricsCache: {},
      audiobooks: {},
      audiobookBookmarks: [],
      presavedReleases: {},
  collaborationMeta: {},
      currentRecordingId: null,
      queue: [],
      isPlaying: false,
      playbackSource: null,
      activeTelemetry: null,
    });
  },
}));

// Keep preferredQuality synchronized when changed via useMusicPreferencesStore
useMusicPreferencesStore.subscribe((state) => {
  if (useMusicStore.getState().preferredQuality !== state.preferredQuality) {
    useMusicStore.setState({ preferredQuality: state.preferredQuality });
  }
});

// Single subscriber mirroring useMusicPlayerStore back onto legacy useMusicStore fields (§4.1)
useMusicPlayerStore.subscribe((ps) => {
  const curId = ps.currentEntry?.recording_id ?? ps.currentEntry?.ref?.id ?? null;
  const playing = ps.status === 'playing' || ps.status === 'resolving' || ps.status === 'buffering';
  const flatQueue = [
    ...(ps.currentEntry ? [ps.currentEntry] : []),
    ...ps.userQueue,
    ...ps.contextQueue,
    ...ps.autoplayQueue,
  ]
    .map((e) => e.recording_id ?? e.ref?.id ?? '')
    .filter(Boolean);
  const prev = useMusicStore.getState();
  if (
    prev.currentRecordingId !== curId ||
    prev.isPlaying !== playing ||
    prev.playbackSource !== ps.playbackSource ||
    prev.activeTelemetry !== ps.activeTelemetry ||
    prev.queue.length !== flatQueue.length
  ) {
    useMusicStore.setState({
      currentRecordingId: curId,
      isPlaying: playing,
      playbackSource: ps.playbackSource,
      activeTelemetry: ps.activeTelemetry,
      queue: flatQueue,
    });
  }
});

// Bind store to cross-device library sync service (avoids circular import)
musicLibrarySync.bindStore(useMusicStore);
