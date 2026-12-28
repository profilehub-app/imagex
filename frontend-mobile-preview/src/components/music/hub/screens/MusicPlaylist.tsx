/**
 * Personal / Imported / Remote Playlist screen (`screen=playlist`) — Plan 3 §5.5 & §5.6.
 *
 * - Full-Width `MusicHero` + sticky compact header
 * - Quick filter, "Downloaded only", "Find duplicates" (opt-in), Edit dialog
 * - Pointer Events drag-and-drop reorder ONLY when `sort === 'custom'` + Alt+ArrowUp/Down keyboard reorder
 * - Automatically skips `pending_match` / `unavailable` entries during continuous playback
 * - 5s Undo toast on remove
 */

import type { MusicPlaylistTrackActions } from '../parts/MusicTrackMenu';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  CopyCheck,
  Download,
  GripVertical,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Share2,
  Shuffle,
  Trash2,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { refKey, type Issue, type PlaylistDetail, type Song } from '../../../../types/musicCatalog';
import type { MusicQueueContextSource, MusicQueueEntry, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { useBrowserOnline } from '../../../../hooks/useBrowserOnline';
import { translations } from '../../../../i18n/translations';
import { usePendingTrackPlay } from '../../../../hooks/usePendingTrackPlay';
import { MusicCollectionReader } from '../../../../services/musicCollectionReader';
import { musicLibrarySync } from '../../../../services/musicLibrarySync';
import { getCatalogSong, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import {
  parseProviderExternalIdFromRecordingId,
  sanitizePersistableCoverUrl,
} from '../../../../services/musicQueueRecording';
import type { MusicRecording } from '../../../../types/musicLab';

const LEGACY_ORPHAN_NEGATIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const LEGACY_ORPHAN_MAX_PER_VISIT = 20;
const LEGACY_ORPHAN_CONCURRENCY = 2;
const legacyOrphanNegativeCache = new Map<string, number>();
import { MAX_CATALOG_PLAYLIST_TRACKS, CATALOG_PLAYLIST_LIMIT_ERROR } from '../../../../services/musicPlaylistCompletion';
import { listSavedCatalogPlaylists, saveCatalogPlaylist, type SavedCatalogPlaylist } from '../../../../services/musicApi';
import {
  findReleaseForRecording,
  pickArtworkFromCandidates,
  resolvePlaylistCoverDisplay,
  resolveRecordingCoverCandidates,
} from '../../../../services/musicCoverArt';
import { getLikedSongIds, getOfflineSongIds } from '../../../../services/musicActions';
import { shouldUseDeviceRefForOfflineSong } from '../../../../services/musicPlaybackIdentity';
import { startProgressivePlaylistPlayback } from '../../../../services/musicProgressivePlaylistPlayback';
import {
  cancelAlbumDownload,
  canDownloadAlbumSong,
  dismissAlbumDownloadError,
  getActiveFailedTracks,
  hasActiveBatchError,
  pauseAlbumDownload,
  previewCollectionOfflineRemoval,
  removeCollectionDownloads,
  resumeAlbumDownload,
  startPlaylistDownload,
  useAlbumDownload,
} from '../../../../services/musicAlbumDownload';
import { musicPlaylistSync, type PlaylistSyncUiState } from '../../../../services/musicPlaylistSync';
import { playMusicUiSound } from '../parts/musicLivingMotion';
import { launchFlyToBell } from '../../../../services/flyToBell';
import { MusicActionButton, MusicLikeButton, MusicPlayButton, MusicDownloadButton } from '../parts/MusicActionButton';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { MusicBottomSheet } from '../parts/MusicBottomSheet';
import { MusicHero } from '../parts/MusicHero';
import { MusicTrackCover } from '../parts/MusicTrackCover';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';
import { MusicScreenState } from '../parts/MusicScreenState';
import { MusicPlaylistDialog } from '../parts/MusicPlaylistDialog';
import { MusicCollaboratorsDialog } from '../parts/MusicCollaboratorsDialog';
import { MusicShareDialog } from '../parts/MusicShareDialog';
import {
  MusicPlaylistSortMenu,
  type PlaylistSortMode,
} from '../parts/MusicPlaylistSortMenu';
import {
  buildPlaylistPlaybackSource,
  classifyRemotePlaylistOrigin,
  comparePlaylistRows,
  computePlayablePlaylistSongs,
  computeVisiblePlaylistRows,
  getPlaylistPlaybackActionState,
  hasIncompleteOrigin,
  hasMoreLocalPages,
  remoteEntriesToTrackRows,
  shuffleSongs,
} from './remotePlaylistState';

export interface MusicPlaylistProps {
  provider?: string;
  scope?: 'remote' | 'device';
  playlistId: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[], source?: MusicQueueContextSource, selectedIndex?: number) => void;
  onBuildQueueEntry: (song: Song, source: MusicQueueContextSource) => MusicQueueEntry;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song, playlistActions?: MusicPlaylistTrackActions) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
  onAtmosphericColor?: (hex: string | null) => void;
  onLanAuthRequired?: () => void;
}

export const MusicPlaylist: React.FC<MusicPlaylistProps> = ({
  provider = 'youtube_music',
  scope = 'device',
  playlistId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onPlaySong,
  onBuildQueueEntry,
  onToggleLikeSong,
  onOpenSongMenu,
  onShowUndoToast,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const lt = t.library;
  const dt = t.discovery;
  const dl = t.albumDownload;

  const playlists = useMusicStore((s) => s.playlists);
  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const aliases = useMusicStore((s) => s.entityAliases);
  const playlistFolders = useMusicStore((s) => s.playlistFolders);
  const importLinks = useMusicStore((s) => s.importLinks);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const playerStatus = useMusicPlayerStore((s) => s.status);
  const queueSource = useMusicPlayerStore((s) => s.contextSource);
  const playerCurrentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const setPlayerPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const adoptSharedCatalogPlaylist = useMusicStore((s) => s.adoptSharedCatalogPlaylist);
  const renamePlaylist = useMusicStore((s) => s.renamePlaylist);
  const reorderPlaylist = useMusicStore((s) => s.reorderPlaylist);
  const removeFromPlaylist = useMusicStore((s) => s.removeFromPlaylist);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);
  const deletePlaylist = useMusicStore((s) => s.deletePlaylist);
  const [savingRemotePlaylist, setSavingRemotePlaylist] = useState(false);
  const repairAbortRef = useRef<AbortController | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [repairFeedback, setRepairFeedback] = useState<{ message: string; isError: boolean } | null>(null);
  useEffect(() => {
    setRepairing(false);
    setRepairFeedback(null);
    return () => repairAbortRef.current?.abort();
  }, [playlistId]);
  const [sharedSaveError, setSharedSaveError] = useState<'limit' | 'failed' | null>(null);
  const limitMessage = dl.catalogPlaylistLimit.replace('{count}', MAX_CATALOG_PLAYLIST_TRACKS.toLocaleString(language));
  const [preparingPlaybackQueue, setPreparingPlaybackQueue] = useState<'play' | 'shuffle' | null>(null);
  const [syncUi, setSyncUi] = useState<PlaylistSyncUiState>(() => musicPlaylistSync.getState());
  const [pendingRemoval, setPendingRemoval] = useState<{
    playlistId: string;
    entryIds: string[];
    duplicates: boolean;
  } | null>(null);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const quality = useMusicPreferencesStore((s) => s.preferredQuality);
  const batch = useAlbumDownload(playlistId);
  const isBrowserOnline = useBrowserOnline();
  const offlineOnly = isOfflineShell || offlineModeManual || !isBrowserOnline;
  const isSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const localPlaylist = useMemo(
    () => playlists.find((p) => p.playlist_id === playlistId) || null,
    [playlists, playlistId],
  );
  const isPersonal = Boolean(localPlaylist);
  const linkedImport = useMemo(
    () => (localPlaylist ? importLinks.find((l) => l.playlist_id === localPlaylist.playlist_id) || null : null),
    [importLinks, localPlaylist],
  );
  const isSyncing = Boolean(
    localPlaylist &&
      (syncUi.syncingPlaylistIds.has(localPlaylist.playlist_id) ||
        syncUi.queuedPlaylistIds.has(localPlaylist.playlist_id)),
  );

  useEffect(() => musicPlaylistSync.subscribe(setSyncUi), []);

  // Debounced background auto-sync (2s debounce + 15-min cooldown + global concurrency=1)
  useEffect(() => {
    if (!localPlaylist || !linkedImport || offlineOnly) return;
    const pid = localPlaylist.playlist_id;
    musicPlaylistSync.scheduleAutoSync(pid);
    return () => {
      musicPlaylistSync.cancelScheduledAutoSync(pid);
    };
  }, [localPlaylist?.playlist_id, linkedImport?.source_url, offlineOnly]);

  const market = useEffectiveMusicMarket(language);
  const [remoteDetail, setRemoteDetail] = useState<PlaylistDetail | null>(null);
  const [remotePartial, setRemotePartial] = useState(false);
  const [remoteIssues, setRemoteIssues] = useState<Issue[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [cursorExpired, setCursorExpired] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const remoteGenRef = useRef(0);
  const playlistReaderRef = useRef<MusicCollectionReader<PlaylistDetail> | null>(null);
  const loadedRouteRef = useRef<string | null>(null);
  const remoteRouteKey = JSON.stringify([provider, playlistId, language, market]);
  const bypassCacheNextRef = useRef(false);

  const sharedId = remoteDetail && `catalog-playlist:${remoteDetail.playlist.ref.provider}:${remoteDetail.playlist.ref.id}`;
  const savedRemotePlaylistId = sharedId && playlists.some(playlist => playlist.playlist_id === sharedId) ? sharedId : null;
  const [loading, setLoading] = useState(true);
  const [filterText, setFilterText] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [sortMode, setSortMode] = useState<PlaylistSortMode>('custom');
  const [editOpen, setEditOpen] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [dupNotice, setDupNotice] = useState<string | null>(null);
  const [confirmRemoveDownloadsOpen, setConfirmRemoveDownloadsOpen] = useState(false);
  const [removingMode, setRemovingMode] = useState<'batch' | 'all' | null>(null);
  const removingDownloads = removingMode !== null;
  const [removeFeedback, setRemoveFeedback] = useState<string | null>(null);
  const downloadBtnRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    setRemoveFeedback(null);
    setConfirmRemoveDownloadsOpen(false);
  }, [playlistId]);

  useEffect(() => {
    const gen = ++remoteGenRef.current;
    loadedRouteRef.current = null;
    playlistReaderRef.current?.close();
    playlistReaderRef.current = null;
    setLoadingMore(false);
    setLoadMoreError(null);
    setCursorExpired(false);
    setPreparingPlaybackQueue(null);

    setSharedSaveError(null);

    if (isPersonal || scope === 'device' || offlineOnly) {
      bypassCacheNextRef.current = false;
      setRemoteDetail(null);
      setRemotePartial(false);
      setRemoteIssues([]);
      setNextCursor(null);
      setLoading(false);
      return;
    }

    const ctrl = new AbortController();
    const bypassCache = bypassCacheNextRef.current;
    bypassCacheNextRef.current = false;
    setLoading(true);
    void (async () => {
      try {
        const reader = await MusicCollectionReader.open('playlist', {
          provider, id: playlistId, locale: language, market, refresh: bypassCache, display: true,
        }, ctrl.signal);
        if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
        loadedRouteRef.current = remoteRouteKey;
        void reader.watchForDisplay(ctrl.signal, current => {
          if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
          if (playlistReaderRef.current && playlistReaderRef.current !== current) {
            pendingPlay.cancel();
            setCursorExpired(false);
            setLoadMoreError(null);
          }
          playlistReaderRef.current = current;
          const snapshot = current.current();
          setRemoteDetail(snapshot.detail);
          setRemotePartial(snapshot.partial);
          setRemoteIssues(snapshot.issues);
          setNextCursor(snapshot.detail.entries.next_cursor ?? null);
        }).catch(err => {
          if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
          if (err instanceof MusicCatalogApiError && err.requiresLanPairing) onLanAuthRequired?.();
          if (err instanceof MusicCatalogApiError && err.isCursorExpired) setCursorExpired(true);
          else setLoadMoreError(dt.loadMoreFailed);
        });
      } catch (err) {
        if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setRemoteDetail(null);
        setRemotePartial(false);
        setRemoteIssues([]);
        setNextCursor(null);
      } finally {
        if (remoteGenRef.current === gen) {
          setLoading(false);
        }
      }
    })();
    return () => {
      ctrl.abort();
      playlistReaderRef.current?.close();
      playlistReaderRef.current = null;
    };
  }, [isPersonal, scope, provider, playlistId, language, market, offlineOnly, reloadToken, onLanAuthRequired, remoteRouteKey]);

  const handleReloadRemotePlaylist = useCallback(() => {
    if (isPersonal || scope === 'device' || offlineOnly) return;
    bypassCacheNextRef.current = true;
    setReloadToken((n) => n + 1);
  }, [isPersonal, scope, offlineOnly]);

  const handleLoadMore = useCallback(async () => {
    const reader = playlistReaderRef.current;
    if (loadedRouteRef.current !== remoteRouteKey || isPersonal || scope === 'device' || offlineOnly || !reader || loadingMore || loading) return;
    const gen = remoteGenRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    setCursorExpired(false);
    try {
      await reader.retry();
    } catch (err) {
      if (playlistReaderRef.current !== reader || remoteGenRef.current !== gen) return;
      if (err instanceof MusicCatalogApiError) {
        if (err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        if (err.isCursorExpired) {
          setCursorExpired(true);
          setNextCursor(null);
          return;
        }
      }
      setLoadMoreError(dt.loadMoreFailed);
    } finally {
      if (playlistReaderRef.current === reader && remoteGenRef.current === gen) {
        setLoadingMore(false);
      }
    }
  }, [
    isPersonal,
    scope,
    offlineOnly,
    nextCursor,
    loadingMore,
    loading,
    onLanAuthRequired,
    dt.loadMoreFailed,
    remoteRouteKey,
  ]);


  const loadAllRemotePlaylistPages = useCallback(async (): Promise<
    | { ok: true; detail: PlaylistDetail; partial: boolean; issues: Issue[] }
    | { ok: false; reason: 'cursor_expired' | 'error' }
    | null
  > => {
    const reader = playlistReaderRef.current;
    if (loadedRouteRef.current !== remoteRouteKey || isPersonal || scope === 'device' || offlineOnly || !reader) return null;
    const gen = remoteGenRef.current;
    setLoadMoreError(null);
    setCursorExpired(false);
    try {
      const snapshot = await reader.awaitSettled();
      if (playlistReaderRef.current !== reader || remoteGenRef.current !== gen) return null;
      return { ok: true, ...snapshot };
    } catch (err) {
      if (playlistReaderRef.current !== reader || remoteGenRef.current !== gen) return null;
      if (err instanceof MusicCatalogApiError) {
        if (err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        if (err.isCursorExpired) {
          setCursorExpired(true);
          setNextCursor(null);
          return { ok: false, reason: 'cursor_expired' };
        }
      }
      setLoadMoreError(dt.loadMoreFailed);
      return { ok: false, reason: 'error' };
    }
  }, [
    isPersonal,
    scope,
    offlineOnly,
    onLanAuthRequired,
    dt.loadMoreFailed,
    remoteRouteKey,
  ]);

  const likedIds = useMemo(() => getLikedSongIds(likedTracks, recordings, aliases), [likedTracks, recordings, aliases]);
  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, aliases), [offlineIndex, recordings, aliases]);

  const [legacyDetail, setLegacyDetail] = useState<PlaylistDetail | null>(null);
  const savedReader = useRef<Promise<MusicCollectionReader<PlaylistDetail>> | null>(null);
  const legacyReader = useRef<MusicCollectionReader<PlaylistDetail> | null>(null);
  const needsEvidence = Boolean(localPlaylist?.entries.some(entry =>
    entry.entry_id.startsWith(playlistId + ':') && !entry.catalogOccurrence && !entry.catalog_source_id));
  useEffect(() => {
    setLegacyDetail(null);
    const parts = /^catalog-playlist:(youtube_music):([^:]+)$/.exec(playlistId);
    if (!parts || offlineOnly || !needsEvidence) return;
    const ctrl = new AbortController();
    const request = MusicCollectionReader.open('playlist', {
      provider: parts[1], id: parts[2], locale: language, market, refresh: true,
    }, ctrl.signal);
    savedReader.current = request;
    void request.then(async reader => {
      if (ctrl.signal.aborted) return;
      legacyReader.current = reader;
      const show = () => { if (!ctrl.signal.aborted) setLegacyDetail(reader.current().detail); };
      reader.subscribe(show);
      show();
      await reader.awaitSettled();
    }).catch(() => {
      if (!ctrl.signal.aborted) savedReader.current = null;
    });
    return () => { ctrl.abort(); savedReader.current = null; legacyReader.current = null; };
  }, [playlistId, offlineOnly, needsEvidence, language, market]);

  const baseRows = useMemo<TrackListRow[]>(() => {
    if (localPlaylist) {
      const proofs = new Map(Object.values(localPlaylist.sourceMap ?? {}).map(item => [item.entry_id, item]));
      const live = legacyDetail && playlistId === 'catalog-playlist:' + legacyDetail.playlist.ref.provider + ':' + legacyDetail.playlist.ref.id
        ? new Map(legacyDetail.entries.items.map(item => [item.position, item])) : null;
      return localPlaylist.entries.map((original, idx) => {
        const proof = proofs.get(original.entry_id);
        const legacy = playlistId.startsWith('catalog-playlist:') && original.entry_id.startsWith(playlistId + ':')
          && !original.catalogOccurrence && !original.catalog_source_id;
        const position = proof?.position ?? Number(original.entry_id.slice(playlistId.length + 1));
        const item = live?.get(position);
        const allowed = legacy && item && original.recording_id === 'rec:youtube_music:' + item.catalog_source_id &&
          (!original.release_id || original.release_id === item.song.album?.id);
        const ent = legacy && proof?.source_id === original.recording_id && proof.verified &&
          (!original.release_id || proof.verified.release_id === original.release_id) ? proof.verified : original;
        const blocked = legacy && ent === original;
        const rec = recordings[ent.recording_id] ?? recordings[original.recording_id];
        const off = offlineIndex[ent.recording_id];
        const rel = findReleaseForRecording(ent.recording_id, releases, off, ent.release_id);
        const cover = ent.art_path && /^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[A-Za-z0-9_-]+$/.test(ent.art_path)
          ? pickArtworkFromCandidates([ent.art_path])
          : rec
          ? pickArtworkFromCandidates(
              resolveRecordingCoverCandidates(rec, {
                release: rel,
                requestedReleaseId: ent.catalogOccurrence?.audio.edition_id ?? ent.release_id,
                offline: off,
                savedAlbums,
                listeningHistory,
              }),
              rel?.cover_art ?? undefined,
            )
          : null;
        const ytId =
          rec?.source_ref && ['youtube', 'youtube_music'].includes(rec.source_ref.provider) && rec.source_ref.external_id
            ? rec.source_ref.external_id
            : null;
        const isLegacyOfflineOnly = Boolean(isPersonal && off?.blob_key && !off.audio_source);
        const effectiveOccurrence = isLegacyOfflineOnly ? undefined : ent.catalogOccurrence;
        const useDeviceRef =
          !effectiveOccurrence &&
          (!ytId || isLegacyOfflineOnly || shouldUseDeviceRefForOfflineSong(rec, off, false));
        const hasPlayableSource = Boolean(!blocked && (effectiveOccurrence || (rec && (off || rec.track_id || ytId))));
        const song: Song = {
          ref: effectiveOccurrence
            ? { provider: effectiveOccurrence.audio.provider, kind: 'song', id: effectiveOccurrence.audio.id }
            : useDeviceRef
              ? { provider: 'device', kind: 'song', id: ent.recording_id }
              : { provider: 'youtube_music', kind: 'song', id: ytId! },
          catalogOccurrence: effectiveOccurrence,
          artOwner: ent.artOwner,
          title: rec?.title || ent.recording_id,
          art: blocked ? null : cover,
          artists: (rec?.track_artists?.length ? rec.track_artists : ['Unknown Artist']).map((name) => ({
            name,
            artist: null,
          })),
          featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
          version_tag: effectiveOccurrence ? effectiveOccurrence.audio.version : rec?.version_tag ?? null,
          album: effectiveOccurrence
            ? effectiveOccurrence.audio.edition_id
              ? { provider: effectiveOccurrence.audio.provider, kind: 'album', id: effectiveOccurrence.audio.edition_id }
              : null
            : ent.artOwner?.edition_id && ent.artOwner.edition_id === ent.release_id
              ? { provider: ent.artOwner.provider, kind: 'album', id: ent.release_id }
              : rel ? { provider: 'device', kind: 'album', id: rel.release_id } : null,
          duration_ms: effectiveOccurrence?.audio.duration_ms ?? (blocked ? null : rec?.duration_ms ?? null),
          explicit: null,
          available: hasPlayableSource,
          can_stream: hasPlayableSource,
          can_save_offline: Boolean(hasPlayableSource && (ent.catalogOccurrence || ytId || rec?.track_id) && !off),
          can_export: hasPlayableSource && Boolean(rec?.track_id),
          unavailable_reason: hasPlayableSource
            ? null
            : blocked ? 'playlist_audio_unconfirmed' : ent.recording_id.includes(':unavail_')
              ? 'album_audio_unavailable_only_music_video'
              : null,
        };
        return {
          entryId: ent.entry_id,
          catalogEntryId: allowed ? item.entry_id : undefined,
          position: idx + 1,
          song: allowed && (item.song.available || blocked) ? item.song : song,
          albumTitle: rel?.album_title ?? null,
          addedAt: ent.added_at ?? null,
        };
      });
    }
    if (remoteDetail) {
      return remoteEntriesToTrackRows(remoteDetail.entries.items);
    }
    return [];
  }, [localPlaylist, legacyDetail, playlistId, remoteDetail, recordings, releases, offlineIndex, savedAlbums, listeningHistory]);

  // Background recovery for legacy orphan `rec:<provider>:<external_id>` playlist entries (e.g. saved before atomic recording upsert)
  useEffect(() => {
    if (!localPlaylist || offlineOnly || isSafeModeLocked) return;
    const now = Date.now();
    const candidates: Array<{ recordingId: string; provider: string; externalId: string }> = [];
    const seen = new Set<string>();
    for (const ent of localPlaylist.entries) {
      if (candidates.length >= LEGACY_ORPHAN_MAX_PER_VISIT) break;
      if (seen.has(ent.recording_id)) continue;
      const existing = recordings[ent.recording_id];
      if (existing && existing.title && existing.title !== existing.recording_id && existing.source_ref?.external_id) {
        continue;
      }
      const negUntil = legacyOrphanNegativeCache.get(ent.recording_id);
      if (negUntil && negUntil > now) continue;
      const parsed = parseProviderExternalIdFromRecordingId(ent.recording_id);
      if (!parsed) continue;
      seen.add(ent.recording_id);
      candidates.push({
        recordingId: ent.recording_id,
        provider: parsed.provider,
        externalId: parsed.external_id,
      });
    }
    if (candidates.length === 0) return;

    const ctrl = new AbortController();
    let cursor = 0;
    let rateLimited = false;

    const worker = async () => {
      while (!ctrl.signal.aborted && !rateLimited) {
        if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
        const idx = cursor;
        cursor += 1;
        if (idx >= candidates.length) return;
        const target = candidates[idx];
        try {
          const res = await getCatalogSong(target.provider, target.externalId, {
            locale: language,
            signal: ctrl.signal,
          });
          if (ctrl.signal.aborted || selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
          const song = res.data;
          const rec: MusicRecording = {
            recording_id: target.recordingId,
            track_id: null,
            title: song.title || target.recordingId,
            version_tag: song.version_tag ?? null,
            recording_type: 'unknown',
            track_artists: (song.artists || []).map((a) => a.name).filter(Boolean),
            featuring_artists: (song.featuring || []).map((a) => a.name).filter(Boolean),
            duration_ms: typeof song.duration_ms === 'number' && song.duration_ms > 0 ? song.duration_ms : null,
            recording_year: null,
            isrc: null,
            source_ref: {
              provider: target.provider,
              external_id: target.externalId,
              source_url:
                target.provider === 'youtube_music'
                  ? `https://music.youtube.com/watch?v=${target.externalId}`
                  : null,
            },
            cover_url: sanitizePersistableCoverUrl(song.art?.path, { allowLocalIdb: true }) ?? undefined,
            manual_override_fields: [],
          };
          await useMusicStore.getState().upsertRecordingSafe(rec);
        } catch (err) {
          if (ctrl.signal.aborted) return;
          const status = err instanceof MusicCatalogApiError ? err.status : 0;
          if (status === 429) {
            rateLimited = true;
            legacyOrphanNegativeCache.set(target.recordingId, Date.now() + LEGACY_ORPHAN_NEGATIVE_CACHE_TTL_MS);
            return;
          }
          if (status === 404 || status === 410 || status === 400) {
            legacyOrphanNegativeCache.set(target.recordingId, Date.now() + LEGACY_ORPHAN_NEGATIVE_CACHE_TTL_MS);
          }
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(LEGACY_ORPHAN_CONCURRENCY, candidates.length) },
      () => worker(),
    );
    void Promise.all(workers);
    return () => ctrl.abort();
  }, [localPlaylist, offlineOnly, isSafeModeLocked, recordings, language]);

  const visibleRows = useMemo(
    () =>
      computeVisiblePlaylistRows(baseRows, {
        filterText,
        onlyDownloaded,
        offlineIds,
        sortMode,
      }),
    [baseRows, filterText, onlyDownloaded, offlineIds, sortMode],
  );

  const pendingPlay = usePendingTrackPlay(visibleRows, JSON.stringify([remoteRouteKey, filterText, sortMode, onlyDownloaded, offlineOnly]), Boolean(loadMoreError), offlineOnly);
  const removePreview = useMemo(
    () =>
      confirmRemoveDownloadsOpen && localPlaylist
        ? previewCollectionOfflineRemoval(localPlaylist.playlist_id, baseRows.map((row) => row.song))
        : null,
    [confirmRemoveDownloadsOpen, localPlaylist, baseRows, offlineIndex],
  );

  const playbackFilterRef = useRef({
    filterText,
    onlyDownloaded,
    sortMode,
    offlineOnly,
    offlineIds,
  });
  playbackFilterRef.current = {
    filterText,
    onlyDownloaded,
    sortMode,
    offlineOnly,
    offlineIds,
  };

  const coverDisplay = useMemo(() => {
    if (localPlaylist) {
      return resolvePlaylistCoverDisplay(localPlaylist, {
        recordings,
        releases,
        offlineIndex,
        savedAlbums,
        listeningHistory,
      });
    }
    if (remoteDetail?.playlist.art?.path) {
      return { covers: [remoteDetail.playlist.art.path], primaryCoverCount: 1 };
    }
    return {
      covers: baseRows.map((r) => r.song.art?.path).filter((u): u is string => Boolean(u)).slice(0, 4),
      primaryCoverCount: 0,
    };
  }, [localPlaylist, recordings, releases, offlineIndex, savedAlbums, listeningHistory, remoteDetail, baseRows]);

  if (loading && !localPlaylist && !remoteDetail) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!localPlaylist && !remoteDetail) {
    return (
      <MusicScreenState
        variant="not_found"
        title={t.states.notFoundTitle}
        description={t.states.notFoundDesc}
        actionLabel={t.back}
        onAction={onBack}
      />
    );
  }

  const title = localPlaylist ? localPlaylist.name : remoteDetail!.playlist.title;
  const description = localPlaylist ? localPlaylist.description : remoteDetail!.description;
  const remaining = baseRows.map(row => row.song).filter(song => canDownloadAlbumSong(song) && !offlineIds.has(song.ref.id));
  const completed = baseRows.filter(row => offlineIds.has(row.song.ref.id)).length;
  const isDownloading = Boolean(batch?.active);
  const allDownloaded = baseRows.length > 0 && completed === baseRows.length;
  const isFullyDownloaded = baseRows.length > 0 && remaining.length === 0 && completed > 0;
  const activeFailedTracks = getActiveFailedTracks(batch, baseRows.map(row => row.song), offlineIds);
  const hasActiveError = hasActiveBatchError(batch, isFullyDownloaded, activeFailedTracks);
  const verifiableReason =
    (batch?.error && batch.error !== 'failed' ? batch.error : undefined) ??
    activeFailedTracks.find((item) => item.reason)?.reason;
  const statusFor = (song: Song) => {
    if (offlineIds.has(song.ref.id)) return dl.saved;
    const st = batch?.states[refKey(song.ref)];
    if (!st) return undefined;
    if (st === 'failed' && !hasActiveError) return undefined;
    return st === 'failed' ? dl.trackFailed : dl[st];
  };
  const downloadRemaining = () => {
    if (!localPlaylist) return;
    setRemoveFeedback(null);
    launchFlyToBell(downloadBtnRef.current, 'music_collection');
    void startPlaylistDownload(
      localPlaylist.playlist_id,
      baseRows.map((row) => row.song),
      localPlaylist.cover_url,
      quality,
      {
        title: localPlaylist.name,
        musicRoute: `#/music-lab?screen=playlist&scope=device&id=${encodeURIComponent(localPlaylist.playlist_id)}`,
      },
    );
  };
  const handleConfirmRemoveDownloads = async (confirmedAllRecordingIds?: readonly string[]) => {
    if (!localPlaylist || removingDownloads) return;
    setRemovingMode(confirmedAllRecordingIds ? 'all' : 'batch');
    try {
      const res = await removeCollectionDownloads({
        collectionId: localPlaylist.playlist_id,
        songs: baseRows.map((row) => row.song),
        confirmedAllRecordingIds,
      });
      if (res.failedCount > 0) {
        setRemoveFeedback(
          dl.removePartialFailure
            .replace('{removed}', String(res.removedCount))
            .replace('{failed}', String(res.failedCount)),
        );
      } else if (res.removedCount > 0 && res.keptSharedCount > 0) {
        setRemoveFeedback(
          dl.removeSuccessWithShared
            .replace('{removed}', String(res.removedCount))
            .replace('{kept}', String(res.keptSharedCount)),
        );
      } else if (res.removedCount > 0) {
        setRemoveFeedback(dl.removeSuccess.replace('{count}', String(res.removedCount)));
      } else {
        setRemoveFeedback(dl.removeNoneRemoved);
      }
      setConfirmRemoveDownloadsOpen(false);
    } finally {
      setRemovingMode(null);
    }
  };

  // Automatically skip unavailable / pending_match entries during continuous playback (§5.5)
  const playableSongs = computePlayablePlaylistSongs(visibleRows, {
    offlineOnly,
    offlineIds,
  });
  const playPlaylistRow = (row: TrackListRow) => {
    if (pendingPlay.defer(row, isPersonal ? legacyReader.current : playlistReaderRef.current)) return;
    const playableRows = visibleRows.filter(item => item.song.available && (!offlineOnly || offlineIds.has(item.song.ref.id)));
    const index = playableRows.findIndex(item => item.entryId === row.entryId);
    if (index >= 0) startLoadedQueue(row.song, index);
  };

  pendingPlay.play.current = playPlaylistRow;
  const playbackSource: MusicQueueContextSource = buildPlaylistPlaybackSource({
    scope,
    provider,
    playlistId,
    title,
    locale: language,
    market,
    offlineOnly,
    filterText,
    onlyDownloaded,
    sortMode,
  });
  const isCurrentInPlaylist = queueSource?.kind === playbackSource.kind
    && queueSource.selectionKey === playbackSource.selectionKey
    && playableSongs.some(({ ref }) => ref.provider === playerCurrentEntry?.ref?.provider && ref.id === playerCurrentEntry?.ref?.id);
  const isPlaylistPlaying = isCurrentInPlaylist && (playerStatus === 'playing' || playerStatus === 'resolving' || playerStatus === 'buffering');
  const canToggleCurrentPlayback = isCurrentInPlaylist && (isPlaylistPlaying || playerStatus === 'paused');
  const isPreparingQueue = preparingPlaybackQueue !== null;
  const playbackActions = getPlaylistPlaybackActionState({
    isPersonal,
    offlineOnly,
    playableSongsCount: playableSongs.length || ((playlistReaderRef.current || legacyReader.current) && visibleRows.some(row => row.song.unavailable_reason === 'audio_pending') ? 1 : 0),
    nextCursor,
    cursorExpired,
    isCurrentInPlaylist: canToggleCurrentPlayback,
    isPreparingQueue,
    savingRemotePlaylist,
  });

  const startLoadedQueue = (song: Song, index: number) => {
    const reader = playlistReaderRef.current;
    if (isPersonal || scope !== 'remote' || offlineOnly || !remoteDetail || !reader) {
      onPlaySong(song, playableSongs, playbackSource, index);
      return;
    }
    const selected = visibleRows.filter(item => item.song.available)[index];
    if (!selected) return;
    const filters = { filterText, onlyDownloaded, offlineIds, sortMode };
    const orderRows = new Map<string, TrackListRow>();
    const shuffleAtStart = useMusicPlayerStore.getState().shuffle;
    // Skip earlier, already visible rows on an explicit sorted selection.
    // Later arrivals still belong to the future even if their title sorts first.
    const skipped = !shuffleAtStart && sortMode !== 'custom'
      ? visibleRows.filter(row => row.song.available).slice(0, index).map(row => row.entryId)
      : [];
    onPlaySong(song, [song], playbackSource, 0);
    startProgressivePlaylistPlayback({
      reader,
      player: useMusicPlayerStore,
      ordered: sortMode === 'custom' && !shuffleAtStart,
      selectedId: selected.entryId,
      initialOccurrenceIds: [selected.entryId],
      skippedOccurrenceIds: skipped,
      compare: sortMode === 'custom' ? undefined : (a, b) => {
        const left = a.catalogOccurrence && orderRows.get(a.catalogOccurrence.entry_id);
        const right = b.catalogOccurrence && orderRows.get(b.catalogOccurrence.entry_id);
        return left && right ? comparePlaylistRows(left, right, sortMode) : 0;
      },
      toQueue: (fresh) => computeVisiblePlaylistRows(remoteEntriesToTrackRows(fresh), filters)
        .filter(row => row.song.available && (!offlineOnly || offlineIds.has(row.song.ref.id)))
        .map(row => {
          if (sortMode !== 'custom') orderRows.set(row.entryId, row);
          return { occurrenceId: row.entryId, entry: onBuildQueueEntry(row.song, playbackSource) };
        }),
    });
  };

  const startRemoteMultiPagePlayback = async (mode: 'play' | 'shuffle') => {
    if (preparingPlaybackQueue !== null || !remoteDetail || cursorExpired) return;
    const gen = remoteGenRef.current;
    setPreparingPlaybackQueue(mode);
    try {
      const result = await loadAllRemotePlaylistPages();
      if (!result || !result.ok || remoteGenRef.current !== gen) return;
      const liveFilters = playbackFilterRef.current;
      const fullBaseRows = remoteEntriesToTrackRows(result.detail.entries.items);
      const fullVisibleRows = computeVisiblePlaylistRows(fullBaseRows, {
        filterText: liveFilters.filterText,
        onlyDownloaded: liveFilters.onlyDownloaded,
        offlineIds: liveFilters.offlineIds,
        sortMode: liveFilters.sortMode,
      });
      const fullPlayableSongs = computePlayablePlaylistSongs(fullVisibleRows, {
        offlineOnly: liveFilters.offlineOnly,
        offlineIds: liveFilters.offlineIds,
      });
      if (!fullPlayableSongs.length) return;
      const fullSource = buildPlaylistPlaybackSource({
        scope,
        provider,
        playlistId,
        title: result.detail.playlist.title,
        locale: language,
        market,
        offlineOnly: liveFilters.offlineOnly,
        filterText: liveFilters.filterText,
        onlyDownloaded: liveFilters.onlyDownloaded,
        sortMode: liveFilters.sortMode,
      });
      const queue = mode === 'shuffle' ? shuffleSongs(fullPlayableSongs) : fullPlayableSongs;
      onPlaySong(queue[0], queue, fullSource);
    } finally {
      if (remoteGenRef.current === gen) {
        setPreparingPlaybackQueue(null);
      }
    }
  };

  const handlePlayAll = () => {
    if (pendingPlay.waitingId) return pendingPlay.cancel();
    if (isPlaylistPlaying) {
      setPlayerPlaying(false);
      return;
    }
    if (isCurrentInPlaylist && playerStatus === 'paused') {
      setPlayerPlaying(true);
      return;
    }
    if (!playbackActions.canStartNewQueue) return;
    const first = visibleRows.find(row => row.song.available || row.song.unavailable_reason === 'audio_pending');
    if (first && (playlistReaderRef.current || legacyReader.current)) {
      playPlaylistRow(first);
      return;
    }
    if (playbackActions.needsMultiPageLoad && !playableSongs.length) {
      void startRemoteMultiPagePlayback('play');
      return;
    }
    if (playableSongs[0]) {
      startLoadedQueue(playableSongs[0], 0);
    }
  };

  const handleShuffle = () => {
    if (!playbackActions.canStartNewQueue) return;
    if (playbackActions.needsMultiPageLoad && !playableSongs.length) {
      void startRemoteMultiPagePlayback('shuffle');
      return;
    }
    if (playlistReaderRef.current && playableSongs.length) {
      const player = useMusicPlayerStore.getState();
      if (!player.shuffle) player.toggleShuffle();
      const index = Math.floor(Math.random() * playableSongs.length);
      startLoadedQueue(playableSongs[index], index);
      return;
    }
    if (!playableSongs.length) return;
    const shuffled = shuffleSongs(playableSongs);
    onPlaySong(shuffled[0], shuffled, playbackSource);
  };

  const toCatalogSnapshot = (detail: PlaylistDetail): SavedCatalogPlaylist => {
    const ref = detail.playlist.ref;
    const art = detail.playlist.art?.path;
    return {
      playlist_id: `catalog-playlist:${ref.provider}:${ref.id}`,
      name: detail.playlist.title,
      description: detail.description?.slice(0, 500) || '',
      cover_url: art?.startsWith('/api/music/') ? art : null,
      tracks: detail.entries.items.map(({ song: row, source_occurrence_id, catalog_source_id, art_owner }) => ({
        source_occurrence_id, catalog_source_id, artOwner: art_owner, catalogOccurrence: row.catalogOccurrence,
        release_id: row.album?.id || null,
        art_path: row.art?.role === 'cover' && /^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[A-Za-z0-9_-]+$/.test(row.art.path)
          ? row.art.path : null,
        recording: {
          recording_id: `rec:${row.ref.provider}:${row.ref.id}`,
          track_id: null,
          title: row.title,
          version_tag: row.version_tag,
          recording_type: 'unknown',
          track_artists: row.artists.map((a) => a.name),
          featuring_artists: row.featuring.map((a) => a.name),
          duration_ms: row.duration_ms || null,
          recording_year: null,
          isrc: null,
          source_ref:
            row.available && row.can_stream && row.ref.provider === 'youtube_music' && !row.ref.id.startsWith('unavail_')
              ? { provider: 'youtube', external_id: row.ref.id, source_url: null }
              : null,
          manual_override_fields: [],
        },
      })),
    };
  };

  const persistRemotePlaylistSnapshot = async (detail: PlaylistDetail) => {
    setSavingRemotePlaylist(true);
    setSharedSaveError(null);
    try {
      const snapshot = await saveCatalogPlaylist(toCatalogSnapshot(detail));
      await adoptSharedCatalogPlaylist(snapshot, true);

      playMusicUiSound('save', true);
    } catch {
      setSharedSaveError('failed');
    } finally {
      setSavingRemotePlaylist(false);
    }
  };

  const handleSaveRemotePlaylist = async () => {
    if (savedRemotePlaylistId) {
      onNavigate({ screen: 'playlist', scope: 'device', id: savedRemotePlaylistId });
      return;
    }
    if (savingRemotePlaylist || !remoteDetail || cursorExpired) return;
    const gen = remoteGenRef.current;
    setSavingRemotePlaylist(true);
    setSharedSaveError(null);
    if (remoteDetail.entries.items.length > MAX_CATALOG_PLAYLIST_TRACKS) {
      setSavingRemotePlaylist(false);
      setSharedSaveError('limit');
      return;
    }
    const result = await loadAllRemotePlaylistPages();
    if (!result || remoteGenRef.current !== gen) {
      if (remoteGenRef.current === gen) {
        setSavingRemotePlaylist(false);
      }
      return;
    }
    if (!result.ok) {
      setSavingRemotePlaylist(false);
      if (result.reason !== 'cursor_expired') {
        setSharedSaveError('failed');
      }
      return;
    }
    if (hasIncompleteOrigin(result.issues, result.partial, false) ||
        !result.detail.manifest?.origin_exhausted || result.detail.manifest.filtered_positions.length) {
      setSavingRemotePlaylist(false);
      setSharedSaveError('failed');
      return;
    }
    if (result.detail.entries.items.length > MAX_CATALOG_PLAYLIST_TRACKS) {
      setSavingRemotePlaylist(false);
      setSharedSaveError('limit');
      return;
    }
    await persistRemotePlaylistSnapshot(result.detail);
  };

  const repairCatalogPlaylist = async () => {
    const baseRevision = musicLibrarySync.getLastRevision();
    const parts = /^catalog-playlist:(youtube_music):([^:]+)$/.exec(playlistId);
    if (!parts || !localPlaylist || offlineOnly || repairing) return;
    const ctrl = new AbortController();
    repairAbortRef.current?.abort();
    repairAbortRef.current = ctrl;
    setRepairing(true);
    setRepairFeedback(null);
    try {
      const { playlists: snapshots } = await listSavedCatalogPlaylists(ctrl.signal);
      const baseline = snapshots.find((item) => item.playlist_id === playlistId);
      if (!baseline) throw new Error('catalog_playlist_baseline_missing');
      const [sourceProvider, sourceId] = [parts[1], parts[2]];
      const shared = savedReader.current;
      const reader = await (shared ?? MusicCollectionReader.open('playlist', {
        provider: sourceProvider, id: sourceId, locale: language, market, refresh: true,
      }, ctrl.signal));
      const { detail, partial, issues } = await reader.readAll().then(snapshot => {
        if (snapshot.detail.entries.items.length > MAX_CATALOG_PLAYLIST_TRACKS) throw new Error(CATALOG_PLAYLIST_LIMIT_ERROR);
        return reader.awaitSettled();
      }).finally(() => { if (!shared) reader.close(); });
      if (ctrl.signal.aborted) return;
      const items = detail.entries.items;
      if (hasIncompleteOrigin(issues, partial, false) || !detail.manifest?.origin_exhausted ||
          detail.manifest.filtered_positions.length) {
        throw new Error('playlist_manifest_incomplete');
      }
      const { addedCount } = await adoptSharedCatalogPlaylist(
        toCatalogSnapshot(detail), false, baseline,
        items.map(item => item.catalog_source_id ? `rec:${sourceProvider}:${item.catalog_source_id}` : null),
        baseRevision,
      );
      if (!ctrl.signal.aborted) {
        setRepairFeedback({
          message:
            addedCount > 0
              ? dl.completeCatalogAdded.replace('{count}', String(addedCount))
              : dl.completeCatalogUpToDate,
          isError: false,
        });
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (err instanceof MusicCatalogApiError && err.requiresLanPairing) onLanAuthRequired?.();
      setRepairFeedback({
        message: err instanceof Error && err.message === CATALOG_PLAYLIST_LIMIT_ERROR ? limitMessage : dl.completeCatalogFailed,
        isError: true,
      });
    } finally {
      if (repairAbortRef.current === ctrl && !ctrl.signal.aborted) setRepairing(false);
    }
  };

  const handleFindDuplicates = () => {
    if (!localPlaylist) return;
    const seen = new Set<string>();
    const dupEntryIds: string[] = [];
    for (const ent of localPlaylist.entries) {
      if (seen.has(ent.recording_id)) dupEntryIds.push(ent.entry_id);
      else seen.add(ent.recording_id);
    }
    if (dupEntryIds.length === 0) {
      setDupNotice(lt.noDuplicates);
      return;
    }
    setDupNotice(null);
    setPendingRemoval({ playlistId: localPlaylist.playlist_id, entryIds: dupEntryIds, duplicates: true });
  };

  const confirmRemoval = async () => {
    if (!pendingRemoval || localPlaylist?.playlist_id !== pendingRemoval.playlistId) return;
    setPendingRemoval(null);
    const selected = new Set(pendingRemoval.entryIds);
    const removed = localPlaylist.entries.filter((entry) => selected.has(entry.entry_id));
    for (const entry of removed) await removeFromPlaylist(localPlaylist.playlist_id, entry.entry_id);
    if (pendingRemoval.duplicates) {
      setDupNotice(lt.duplicatesFound.replace('{count}', String(removed.length)));
    } else if (removed[0]) {
      const { recording_id, release_id } = removed[0];
      onShowUndoToast?.(lt.removedUndo, () => {
        void addToPlaylist(localPlaylist.playlist_id, recording_id, release_id);
      });
    }
  };

  const formatRelativeSync = (ts: number): string => {
    const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
    if (mins < 1) return language === 'pt-BR' ? 'Atualizado agora' : 'Updated just now';
    if (mins < 60) return language === 'pt-BR' ? `Atualizado há ${mins} min` : `Updated ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return language === 'pt-BR' ? `Atualizado há ${hours}h` : `Updated ${hours}h ago`;
    const days = Math.floor(hours / 24);
    return language === 'pt-BR' ? `Atualizado há ${days}d` : `Updated ${days}d ago`;
  };

  const providerDisplayName =
    linkedImport?.provider === 'spotify'
      ? 'Spotify'
      : linkedImport?.provider === 'youtube_music'
        ? 'YouTube Music'
        : linkedImport?.provider || '';

  return (
    <div className="music-collection-screen music-screen-enter space-y-5 pb-6">
      <MusicHero
        eyebrow={dt.kindLabels.playlist}
        title={title}
        subtitle={description || undefined}
        metaLine={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>
              {(() => {
                if (isPersonal || !remoteDetail) {
                  return t.rail.tracksCount.replace('{count}', String(baseRows.length));
                }
                const total = remoteDetail.playlist.track_count;
                const manifest = remoteDetail.manifest;
                if (manifest?.origin_exhausted && manifest.filtered_positions.length) {
                  return dt.tracksFiltered.replace('{loaded}', String(baseRows.length))
                    .replace('{count}', String(manifest.filtered_positions.length));
                }
                if (total != null) {
                  if (baseRows.length < total) {
                    return dt.tracksLoadedOfTotal
                      .replace('{loaded}', String(baseRows.length))
                      .replace('{total}', String(total));
                  }
                  return t.rail.tracksCount.replace('{count}', String(baseRows.length));
                }
                if (hasMoreLocalPages(nextCursor) || hasIncompleteOrigin(remoteIssues, remotePartial, cursorExpired)) {
                  return dt.tracksLoadedCount.replace('{count}', String(baseRows.length));
                }
                return t.rail.tracksCount.replace('{count}', String(baseRows.length));
              })()}
            </span>
            {linkedImport && (
              <>
                <span aria-hidden="true">·</span>
                <span>{providerDisplayName}</span>
                <span aria-hidden="true">·</span>
                {isSyncing ? (
                  <span className="inline-flex items-center gap-1 text-[var(--music-accent-strong)]">
                    <RefreshCw size={11} className="animate-spin" />
                    {language === 'pt-BR' ? 'Sincronizando...' : 'Syncing...'}
                  </span>
                ) : (
                  <span>{formatRelativeSync(linkedImport.updated_at)}</span>
                )}
              </>
            )}
          </span>
        }
        covers={coverDisplay.covers}
        primaryCoverCount={coverDisplay.primaryCoverCount}
        playLabel={dt.menu.playNow}
        pauseLabel={t.player.pause}
        isPlaying={isPlaylistPlaying}
        backLabel={t.back}
        onBack={onBack}
        onPlay={playbackActions.canPlay ? handlePlayAll : undefined}
        onAtmosphericColor={onAtmosphericColor}
        actions={
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="music-slot-wrap">
                <MusicPlayButton
                  onClick={handlePlayAll}
                  busy={Boolean(pendingPlay.waitingId) || preparingPlaybackQueue === 'play' ||
                    (isPlaylistPlaying && playerStatus !== 'playing')}
                  disabled={!playbackActions.canPlay}
                  aria-label={
                    preparingPlaybackQueue === 'play'
                      ? dt.preparingPlaybackQueue
                      : isPlaylistPlaying || pendingPlay.waitingId
                        ? t.player.pause
                        : dt.menu.playNow
                  }
                  aria-pressed={isPlaylistPlaying}
                  className="w-11 h-11 disabled:opacity-45"
                  iconSize={22}
                />
              </span>
              <span className="music-slot-wrap">
                <button
                  type="button"
                  onClick={handleShuffle}
                  disabled={!playbackActions.canShuffle}
                  aria-busy={preparingPlaybackQueue === 'shuffle' || undefined}
                  aria-label={
                    preparingPlaybackQueue === 'shuffle'
                      ? dt.preparingPlaybackQueue
                      : dt.shuffle
                  }
                  className="music-tier1 w-11 h-11 min-w-[44px] min-h-[44px] rounded-full inline-flex items-center justify-center border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-45"
                >
                  {preparingPlaybackQueue === 'shuffle' ? (
                    <RefreshCw
                      size={18}
                      aria-hidden="true"
                      className={!disableAnimations ? 'animate-spin' : undefined}
                    />
                  ) : (
                    <Shuffle size={18} aria-hidden="true" />
                  )}
                </button>
              </span>
              {!isPersonal && remoteDetail && (
                <span className="music-slot-wrap">
                  <MusicActionButton
                    busy={savingRemotePlaylist}
                    aria-pressed={Boolean(savedRemotePlaylistId)}
                    icon={<BookmarkPlus size={14} />}
                    activeIcon={<Check size={14} />}
                    iconSize={14}
                    label={savedRemotePlaylistId ? dt.savedInLibrary : dt.saveToLibrary}
                    disabled={savingRemotePlaylist || isPreparingQueue || (!savedRemotePlaylistId && cursorExpired)}
                    onClick={() => void handleSaveRemotePlaylist()}
                    className="h-11 text-xs font-bold disabled:opacity-50"
                    shellClassName="px-4 border-[var(--tl-accent-border,rgba(56,189,248,0.45))] bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] text-[var(--music-accent-strong)]"
                  />
                </span>
              )}
              {isPersonal && localPlaylist && (() => {
                const isQueued = Boolean(batch?.queued && !batch?.active);
                const isPaused = Boolean(batch?.paused && !batch?.active);
                const canTriggerDownload = !offlineOnly && remaining.length > 0;
                const dlState = isDownloading
                  ? 'downloading'
                  : isPaused
                    ? 'paused'
                    : isQueued
                      ? 'queued'
                      : isFullyDownloaded
                        ? 'complete'
                        : hasActiveError
                          ? 'error'
                          : 'idle';
                const dlProgress = isDownloading && baseRows.length > 0 ? completed / baseRows.length : null;
                const retryLabel = language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry';
                const dlLabel = isDownloading
                  ? dl.pause
                  : isPaused
                    ? dl.pausedAction
                    : isQueued
                      ? dl.queuedAction.replace('{pos}', String(batch?.queuePosition || 1))
                      : isFullyDownloaded
                        ? `${allDownloaded ? dl.playlistComplete : dl.partial} · ${dl.removePlaylistAction}`
                        : hasActiveError
                          ? retryLabel
                          : dl.action;
                return (
                  <span ref={downloadBtnRef} className="music-slot-wrap">
                    <MusicDownloadButton
                      state={dlState}
                      progress={dlProgress}
                      errorPulseKey={hasActiveError ? (batch?.errorRevision ?? 0) : 0}
                      iconSize={18}
                      disabled={!isDownloading && !isQueued && !isPaused && !isFullyDownloaded && !canTriggerDownload}
                      aria-label={dlLabel}
                      title={dlLabel}
                      onClick={() => {
                        if (isDownloading || isQueued) {
                          pauseAlbumDownload(playlistId);
                          return;
                        }
                        if (isPaused) {
                          resumeAlbumDownload(playlistId);
                          return;
                        }
                        if (isFullyDownloaded) {
                          setConfirmRemoveDownloadsOpen(true);
                          return;
                        }
                        if (!canTriggerDownload) return;
                        downloadRemaining();
                      }}
                      className="w-11 h-11 disabled:opacity-45"
                    />
                  </span>
                );
              })()}
              {isPersonal && localPlaylist && (
                <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle}>
                  {(close) => (
                    <>
                        {remaining.length > 0 && !offlineOnly && !batch?.active && !batch?.queued && !batch?.paused && (
                          <MusicActionMenuItem onClick={() => { close(); downloadRemaining(); }}>
                            <Download size={14} aria-hidden="true" /><span>{dl.action}</span>
                          </MusicActionMenuItem>
                        )}
                        {completed > 0 && !batch?.active && (
                          <MusicActionMenuItem
                            className="text-rose-300 hover:bg-rose-500/15"
                            onClick={() => {
                              close();
                              setConfirmRemoveDownloadsOpen(true);
                            }}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                            <span>{dl.removePlaylistAction}</span>
                          </MusicActionMenuItem>
                        )}
                        {!linkedImport && !offlineOnly && playlistId.startsWith('catalog-playlist:youtube_music:') && (
                          <MusicActionMenuItem
                            disabled={repairing}
                            onClick={() => {
                              close();
                              void repairCatalogPlaylist();
                            }}
                          >
                            <RefreshCw size={14} aria-hidden="true" className={repairing && !disableAnimations ? 'animate-spin' : undefined} />
                            <span>{dl.completeCatalogAction}</span>
                          </MusicActionMenuItem>
                        )}
                        {linkedImport && !offlineOnly && (
                          <MusicActionMenuItem
                            disabled={isSyncing}
                            onClick={() => {
                              close();
                              void musicPlaylistSync.syncNow(localPlaylist.playlist_id, { force: true });
                            }}
                          >
                            <RefreshCw size={14} className={isSyncing ? 'animate-spin text-[var(--music-accent-strong)]' : 'text-[var(--music-accent-strong)]'} />
                            <span className="font-semibold">
                              {isSyncing
                                ? language === 'pt-BR'
                                  ? 'Sincronizando...'
                                  : 'Syncing...'
                                : language === 'pt-BR'
                                  ? `Sincronizar com ${providerDisplayName}`
                                  : `Sync with ${providerDisplayName}`}
                            </span>
                          </MusicActionMenuItem>
                        )}
                        <MusicActionMenuItem
                          onClick={() => {
                            close();
                            setEditOpen(true);
                          }}
                        >
                          <Pencil size={14} />
                          <span>{lt.editPlaylist}</span>
                        </MusicActionMenuItem>
                        <MusicActionMenuItem
                          onClick={() => {
                            close();
                            handleFindDuplicates();
                          }}
                        >
                          <CopyCheck size={14} />
                          <span>{lt.findDuplicates}</span>
                        </MusicActionMenuItem>
                        <MusicActionMenuItem
                          onClick={() => {
                            close();
                            setCollabOpen(true);
                          }}
                        >
                          <Users size={14} className="text-[var(--music-accent-strong)]" />
                          <span>{t.collab.collaborateBtn}</span>
                        </MusicActionMenuItem>
                        <MusicActionMenuItem
                          onClick={() => {
                            close();
                            setShareOpen(true);
                          }}
                        >
                          <Share2 size={14} />
                          <span>{dt.menu.share}</span>
                        </MusicActionMenuItem>
                    </>
                  )}
                </MusicActionMenu>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 h-9 px-2.5 rounded-full bg-[var(--tl-bg,#0b0f19)]/70 border border-[var(--tl-border,rgba(148,163,184,0.2))]">
                <Search size={13} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                <input
                  type="search"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder={dt.filterInList}
                  className="w-32 sm:w-40 bg-transparent text-xs text-[var(--tl-text-primary,#f1f5f9)] placeholder:text-[var(--tl-text-secondary,#94a3b8)] focus:outline-none"
                />
              </div>

              <button
                type="button"
                aria-pressed={onlyDownloaded}
                onClick={() => setOnlyDownloaded((v) => !v)}
                className={`music-tier1 h-9 min-h-[36px] px-3 rounded-full text-xs font-semibold leading-tight inline-flex items-center justify-center gap-1.5 border ${
                  onlyDownloaded
                    ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                    : 'border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                <WifiOff size={12} />
                {dt.onlyDownloaded}
              </button>

              <MusicPlaylistSortMenu
                value={sortMode}
                onChange={setSortMode}
                labels={{
                  ...lt.playlistSort,
                  close: dt.close,
                }}
              />
            </div>
          </>
        }
      />
      {sharedSaveError && <p role="alert" className="px-3 text-sm text-rose-300">{sharedSaveError === 'limit' ? limitMessage : dl.playlistSaveFailed}</p>}
      {!isPersonal && remoteDetail && (remotePartial || remoteIssues.length > 0) && (() => {
        const originStatus = classifyRemotePlaylistOrigin(remoteIssues, remotePartial, false);
        const notices: string[] = [];
        if (originStatus.hasWindowLimit) {
          notices.push(dt.playlistWindowLimitNotice);
        }
        if (originStatus.hasValidationOrRetryableIncomplete) {
          notices.push(dt.playlistPartialNotice);
        }
        if (originStatus.hasFilteredTracks) {
          notices.push(dt.playlistFilteredNotice);
        }
        if (notices.length === 0) return null;
        return (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--tl-border,rgba(148,163,184,0.2))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] px-3.5 py-2.5 text-xs text-[var(--tl-text-secondary,#94a3b8)]"
          >
            <span className="min-w-0 flex-1 leading-relaxed">{notices.join(' ')}</span>
            {(originStatus.hasRetryableIssue || originStatus.hasValidationOrRetryableIncomplete) && (
              <button
                type="button"
                disabled={loading || isPreparingQueue}
                onClick={handleReloadRemotePlaylist}
                className="music-tier1 min-h-[44px] px-3.5 rounded-full inline-flex items-center justify-center gap-1.5 text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50 shrink-0"
              >
                <RefreshCw
                  size={13}
                  aria-hidden="true"
                  className={loading && !disableAnimations ? 'animate-spin' : undefined}
                />
                <span>{loading ? t.loading : dt.playlistReload}</span>
              </button>
            )}
          </div>
        );
      })()}
      {repairing ? (
        <p role="status" aria-live="polite" className="px-3 text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
          {dl.completingCatalog}
        </p>
      ) : repairFeedback ? (
        <p
          role={repairFeedback.isError ? 'alert' : 'status'}
          aria-live={repairFeedback.isError ? undefined : 'polite'}
          className={`px-3 text-sm ${repairFeedback.isError ? 'text-rose-300' : 'text-[var(--tl-text-secondary,#cbd5e1)]'}`}
        >
          {repairFeedback.message}
        </p>
      ) : null}
      {isPersonal && (batch || completed > 0 || Boolean(removeFeedback)) && (
        <div className="px-3 flex flex-wrap items-center gap-2 text-sm">
          {(batch || completed > 0) && (
            <p role="status" className="text-[var(--tl-text-secondary,#cbd5e1)]">
              {dl.count.replace('{done}', String(completed)).replace('{total}', String(baseRows.length))}
              {batch?.queued && !batch?.active
                ? ` · ${dl.queuedPosition.replace('{pos}', String(batch.queuePosition || 1))}`
                : batch?.paused && !batch?.active
                  ? ` · ${dl.paused}`
                  : !batch?.active && completed > 0 && ` · ${completed === baseRows.length ? dl.playlistComplete : dl.partial}`}
            </p>
          )}
          {!batch?.active && removeFeedback && (
            <p role="status" className="text-xs text-[var(--tl-text-secondary,#cbd5e1)]">
              {removeFeedback}
            </p>
          )}
          {hasActiveError && (
            <p role="alert" className="music-download-error-text flex flex-wrap items-center gap-1 min-w-0">
              {activeFailedTracks.length === 1 ? (
                <>
                  <span>{dl.failedTrackSingle.split('{title}')[0]}</span>
                  <span className="truncate max-w-[14rem] sm:max-w-[20rem] inline-block align-bottom font-medium">
                    {activeFailedTracks[0].title}
                  </span>
                  {dl.failedTrackSingle.split('{title}')[1] && <span>{dl.failedTrackSingle.split('{title}')[1]}</span>}
                </>
              ) : activeFailedTracks.length > 1 ? (
                (() => {
                  const template = dl.failedTrackMultiple
                    .replace('{count}', String(activeFailedTracks.length))
                    .replace('{more}', String(activeFailedTracks.length - 1));
                  const [before, after] = template.split('{title}');
                  return (
                    <>
                      <span>{before}</span>
                      <span className="truncate max-w-[14rem] sm:max-w-[20rem] inline-block align-bottom font-medium">
                        {activeFailedTracks[0].title}
                      </span>
                      {after && <span>{after}</span>}
                    </>
                  );
                })()
              ) : (
                <span>{verifiableReason ? dl[verifiableReason] : dl.failed}</span>
              )}
              {activeFailedTracks.length > 0 && verifiableReason && (
                <span>{`· ${dl[verifiableReason]}`}</span>
              )}
            </p>
          )}
          {batch?.active || batch?.queued ? (
            <>
              <button
                type="button"
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
                onClick={() => pauseAlbumDownload(playlistId)}
              >
                <Pause size={13} aria-hidden="true" />
                <span>{dl.pause}</span>
              </button>
              <button
                type="button"
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
                onClick={() => cancelAlbumDownload(playlistId)}
              >
                <X size={13} aria-hidden="true" />
                <span>{dl.cancel}</span>
              </button>
            </>
          ) : batch?.paused ? (
            <>
              <button
                type="button"
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-amber-500/40 bg-amber-500/15 text-amber-200 text-xs font-semibold"
                onClick={() => resumeAlbumDownload(playlistId)}
              >
                <Play size={13} aria-hidden="true" />
                <span>{dl.resume}</span>
              </button>
              <button
                type="button"
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
                onClick={() => cancelAlbumDownload(playlistId)}
              >
                <X size={13} aria-hidden="true" />
                <span>{dl.cancel}</span>
              </button>
            </>
          ) : hasActiveError ? (
            <>
              {remaining.length > 0 && !offlineOnly && (
                <button
                  type="button"
                  className="music-tier1 min-h-[44px] px-3 rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
                  onClick={downloadRemaining}
                >
                  {dl.retry}
                </button>
              )}
              <button
                type="button"
                aria-label={dl.dismissErrorAria}
                onClick={() => dismissAlbumDownloadError(playlistId)}
                className="music-tier1 min-w-[44px] min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
              >
                <X size={14} aria-hidden="true" />
                <span>{dl.dismissError}</span>
              </button>
            </>
          ) : null}
        </div>
      )}

      {dupNotice && (
        <div className="px-3.5 py-2 rounded-xl bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] text-xs font-semibold text-[var(--music-accent-strong)]">
          {dupNotice}
        </div>
      )}

      {isPersonal && sortMode !== 'custom' && (
        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{lt.reorderHint}</p>
      )}

      {/* Personal playlist custom order controls (Alt+Up/Down & reorder grip) vs Virtualized list */}
      {isPersonal && sortMode === 'custom' && !filterText && !onlyDownloaded && visibleRows.length <= 80 ? (
        <div className="space-y-1">
          {visibleRows.map((row, idx) => (
            <div
              key={row.entryId}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.altKey && e.key === 'ArrowUp' && idx > 0) {
                  e.preventDefault();
                  void reorderPlaylist(localPlaylist!.playlist_id, idx, idx - 1);
                } else if (e.altKey && e.key === 'ArrowDown' && idx < visibleRows.length - 1) {
                  e.preventDefault();
                  void reorderPlaylist(localPlaylist!.playlist_id, idx, idx + 1);
                }
              }}
              data-music-wave-host="playlist-row"
              className="relative flex items-center gap-2 p-2 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.45))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <span className="relative z-10 text-[var(--tl-text-secondary,#94a3b8)] touch-none" aria-hidden="true">
                <GripVertical size={15} />
              </span>
              <button
                type="button"
                disabled={
                  (!row.song.available && row.song.unavailable_reason !== 'audio_pending') ||
                  (offlineOnly && !offlineIds.has(row.song.ref.id))
                }
                aria-disabled={
                  (!row.song.available && row.song.unavailable_reason !== 'audio_pending') ||
                  (offlineOnly && !offlineIds.has(row.song.ref.id)) ||
                  undefined
                }
                onClick={() => playPlaylistRow(row)}
                className={`relative z-10 flex-1 min-w-0 flex items-center gap-3 text-left disabled:cursor-not-allowed ${
                  offlineOnly && !offlineIds.has(row.song.ref.id) ? 'opacity-45' : ''
                }`}
              >
                <MusicTrackCover
                  song={row.song}
                  localOnly={offlineOnly}
                  sizeClass="w-10 h-10"
                  roundedClass="rounded-lg"
                  iconSize={15}
                />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] min-w-0">
                    <span className="truncate">
                      {row.song.version_tag ? `${row.song.title} (${row.song.version_tag})` : row.song.title}
                    </span>
                    {offlineIds.has(row.song.ref.id) && (
                      <WifiOff size={12} className="shrink-0 text-emerald-400" aria-hidden="true" />
                    )}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {row.song.artists.map((a) => a.name).join(', ')}
                  </p>
                  {!row.song.available && row.song.unavailable_reason !== 'audio_pending' && (
                    <p className="truncate text-[11px] font-medium text-amber-400">
                      {row.song.unavailable_reason === 'playlist_audio_unconfirmed'
                        ? dt.playlistAudioUnconfirmed
                        : row.song.unavailable_reason === 'album_audio_unavailable_only_music_video'
                        ? dt.albumAudioUnavailable
                        : dt.menu.unavailable}
                    </p>
                  )}
                  {statusFor(row.song) && <p className="truncate text-[11px] text-slate-300">{statusFor(row.song)}</p>}
                </div>
              </button>
              <div className="relative z-10 flex items-center gap-1 shrink-0">
                {row.song.duration_ms && row.song.duration_ms > 0 ? (
                  <span className="hidden sm:inline text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] mr-1">
                    {`${Math.floor(row.song.duration_ms / 60000)}:${String(Math.floor((row.song.duration_ms % 60000) / 1000)).padStart(2, '0')}`}
                  </span>
                ) : null}
                <span className="music-slot-wrap">
                  <MusicLikeButton
                    onClick={() => onToggleLikeSong(row.song)}
                    aria-pressed={likedIds.has(localPlaylist!.entries[idx]?.recording_id ?? row.song.ref.id)}
                    aria-label={likedIds.has(localPlaylist!.entries[idx]?.recording_id ?? row.song.ref.id) ? dt.menu.unlike : dt.menu.like}
                    className="w-9 h-9"
                    iconSize={15}
                    shellClassName={likedIds.has(localPlaylist!.entries[idx]?.recording_id ?? row.song.ref.id) ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                  />
                </span>
                <span className="music-slot-wrap">
                  <button
                    type="button"
                    aria-label={t.moreOptions}
                    aria-haspopup="dialog"
                    onClick={() => onOpenSongMenu(row.song, {
                      moveUp: {
                        label: lt.moveUp,
                        run: idx > 0 ? () => void reorderPlaylist(localPlaylist!.playlist_id, idx, idx - 1) : undefined,
                      },
                      moveDown: {
                        label: lt.moveDown,
                        run: idx < visibleRows.length - 1 ? () => void reorderPlaylist(localPlaylist!.playlist_id, idx, idx + 1) : undefined,
                      },
                      remove: {
                        label: lt.removeSelected,
                        run: () => setPendingRemoval({
                          playlistId: localPlaylist!.playlist_id, entryIds: [row.entryId], duplicates: false,
                        }),
                      },
                    })}
                    className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                  >
                    <MoreHorizontal size={15} className="music-action-menu-face pointer-events-none" />
                  </button>
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <MusicTrackList
          waitingId={pendingPlay.waitingId}
          onPrepareRow={id => (isPersonal ? legacyReader.current : playlistReaderRef.current)?.prepare(id)}
          onVisiblePending={ids => (isPersonal ? legacyReader.current : playlistReaderRef.current)?.setVisible(ids)}
          useCanvasOnTouch
          rows={visibleRows.map(row => ({ ...row, downloadStatus: statusFor(row.song) }))}
          density={density}
          showAlbumColumn
          activeSongId={currentRecordingId}
          isPlaying={isPlaying}
          offlineIds={offlineIds}
          likedIds={likedIds}
          offlineOnlyMode={offlineOnly}
          sortMode={sortMode}
          disableAnimations={disableAnimations}
          labels={{
            ...dt.tableHeaders,
            jumpToActive: dt.jumpToActive,
            moreOptions: t.moreOptions,
            like: dt.menu.like,
            unlike: dt.menu.unlike,
            albumAudioUnavailable: dt.albumAudioUnavailable,
            audioChecking: dt.audioChecking,
            playlistAudioUnconfirmed: dt.playlistAudioUnconfirmed,
            unavailable: dt.menu.unavailable,
          }}
          onPlayRow={(row) => playPlaylistRow(row)}
          onToggleLike={onToggleLikeSong}
          onOpenMenu={onOpenSongMenu}
        />
      )}

      {!isPersonal && remoteDetail && (nextCursor || loadMoreError || cursorExpired) && (
        <div className="flex flex-col items-center gap-2.5 pt-2">
          {cursorExpired ? (
            <>
              <p role="alert" className="text-xs text-[var(--tl-text-secondary,#94a3b8)] text-center">
                {dt.loadMoreFailed}
              </p>
              <button
                type="button"
                disabled={loading}
                onClick={handleReloadRemotePlaylist}
                className="music-tier1 min-h-[44px] px-6 rounded-full inline-flex items-center justify-center gap-2 text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50"
              >
                <RefreshCw
                  size={14}
                  aria-hidden="true"
                  className={loading && !disableAnimations ? 'animate-spin' : undefined}
                />
                <span>{loading ? t.loading : dt.playlistReload}</span>
              </button>
            </>
          ) : (
            <>
              {loadMoreError && (
                <p role="alert" className="text-xs text-rose-300 text-center">
                  {loadMoreError}
                </p>
              )}
              {nextCursor && !loadMoreError && (
                <p role="status" className="text-xs text-[var(--tl-text-secondary)]">{t.loading}</p>
              )}
              {loadMoreError && (
                <button
                  type="button"
                  onClick={() => void handleLoadMore()}
                  disabled={loadingMore || loading || isPreparingQueue || savingRemotePlaylist}
                  aria-busy={loadingMore}
                  className="music-tier1 min-h-[44px] px-6 rounded-full inline-flex items-center justify-center gap-2 text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50"
                >
                  {loadingMore && (
                    <RefreshCw
                      size={14}
                      aria-hidden="true"
                      className={!disableAnimations ? 'animate-spin' : undefined}
                    />
                  )}
                  <span>{loadingMore ? t.loading : t.retry}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}

      {isPersonal && offlineOnly && (
        <section className="px-3 pt-4 pb-2 space-y-1">
          <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {dt.recommendedTitle}
          </h2>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
            {dt.recommendedOfflineHint}
          </p>
        </section>
      )}

      <MusicBottomSheet
        open={Boolean(pendingRemoval && pendingRemoval.playlistId === localPlaylist?.playlist_id)}
        onClose={() => setPendingRemoval(null)}
        title={pendingRemoval?.duplicates ? lt.removeDuplicates : lt.removeSelected}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        {pendingRemoval?.duplicates && (
          <p className="mb-2 text-sm">{lt.duplicatesFound.replace('{count}', String(pendingRemoval.entryIds.length))}</p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <MusicActionMenuItem onClick={() => setPendingRemoval(null)}>{dt.cancel}</MusicActionMenuItem>
          <MusicActionMenuItem
            className="bg-rose-500 text-white hover:bg-rose-600"
            onClick={() => void confirmRemoval()}
          >
            {pendingRemoval?.duplicates ? lt.removeDuplicates : lt.removeSelected}
          </MusicActionMenuItem>
        </div>
      </MusicBottomSheet>

      {localPlaylist && (
        <MusicPlaylistDialog
          open={editOpen}
          playlist={localPlaylist}
          folders={playlistFolders}
          initialFolderId={localPlaylist.folder_id ?? null}
          labels={{
            ...lt,
            cancel: dt.cancel,
            close: t.close,
            dragHandle: t.sheet.dragHandle,
          }}
          onClose={() => setEditOpen(false)}
          onSave={async ({ name, description, folderId }) => {
            await renamePlaylist(localPlaylist.playlist_id, name, description, folderId);
          }}
          onDelete={async (id) => {
            await deletePlaylist(id);
            onNavigate({ screen: 'library', tab: 'playlists' });
          }}
        />
      )}

      <MusicCollaboratorsDialog
        open={collabOpen}
        playlist={localPlaylist}
        onClose={() => setCollabOpen(false)}
      />

      <MusicShareDialog
        open={shareOpen}
        target={
          localPlaylist
            ? {
                kindLabel: dt.kindLabels.playlist,
                title: localPlaylist.name,
                subtitle: t.rail.tracksCount.replace('{count}', String(localPlaylist.entries.length)),
                shareUrl: typeof window !== 'undefined' ? window.location.href : '',
              }
            : null
        }
        onClose={() => setShareOpen(false)}
      />


      {isPersonal && offlineOnly && (
        <section className="px-3 pt-4 pb-2 space-y-1">
          <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {dt.recommendedTitle}
          </h2>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
            {dt.recommendedOfflineHint}
          </p>
        </section>
      )}

      <MusicBottomSheet
        open={Boolean(confirmRemoveDownloadsOpen && localPlaylist)}
        onClose={() => { if (!removingDownloads) setConfirmRemoveDownloadsOpen(false); }}
        title={dl.removePlaylistConfirmTitle}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        {(() => {
          const removableCount = removePreview?.removableRecordingIds.length ?? 0;
          const keptSharedCount = removePreview?.keptSharedRecordingIds.length ?? 0;
          const allOfflineIds = [
            ...(removePreview?.removableRecordingIds ?? []),
            ...(removePreview?.keptSharedRecordingIds ?? []),
          ];
          const hasBothOptions = removableCount > 0 && keptSharedCount > 0;
          return (
            <div className="space-y-4">
              <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
                {dl.removeConfirmBody}
              </p>
              <div className="space-y-2">
                {removableCount > 0 && (
                  <p className="text-sm font-medium text-[var(--tl-text-primary,#f1f5f9)]">
                    {dl.removeConfirmCount.replace('{count}', String(removableCount))}
                  </p>
                )}
                {keptSharedCount > 0 && (
                  <p
                    role="note"
                    className="rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--tl-text-primary,#f1f5f9)]"
                  >
                    {dl.removeConfirmSharedImpact.replace('{count}', String(keptSharedCount))}
                  </p>
                )}
              </div>
              <div className={hasBothOptions ? 'flex flex-col gap-2' : 'flex flex-col sm:flex-row gap-2'}>
                {removableCount > 0 && (
                  <button
                    type="button"
                    disabled={removingDownloads}
                    onClick={() => void handleConfirmRemoveDownloads()}
                    className="w-full sm:flex-1 min-h-[44px] px-4 py-2.5 rounded-full text-sm font-bold bg-rose-500 text-white hover:bg-rose-600 transition-colors disabled:opacity-50"
                  >
                    {removingMode === 'batch'
                      ? dl.removingDownloads
                      : hasBothOptions
                        ? dl.removeConfirmOnlyBatch
                        : dl.removeConfirmButton}
                  </button>
                )}
                {keptSharedCount > 0 && (
                  <button
                    type="button"
                    disabled={removingDownloads}
                    onClick={() => void handleConfirmRemoveDownloads(allOfflineIds)}
                    className={
                      hasBothOptions
                        ? 'w-full min-h-[44px] px-4 py-2.5 rounded-full text-sm font-semibold border border-rose-400/50 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20 transition-colors disabled:opacity-50'
                        : 'w-full sm:flex-1 min-h-[44px] px-4 py-2.5 rounded-full text-sm font-bold bg-rose-500 text-white hover:bg-rose-600 transition-colors disabled:opacity-50'
                    }
                  >
                    {removingMode === 'all'
                      ? dl.removingDownloads
                      : dl.removeConfirmAll.replace('{count}', String(allOfflineIds.length))}
                  </button>
                )}
                <button
                  type="button"
                  disabled={removingDownloads}
                  onClick={() => setConfirmRemoveDownloadsOpen(false)}
                  className="w-full sm:flex-1 min-h-[44px] px-4 py-2.5 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors disabled:opacity-50"
                >
                  {dt.cancel}
                </button>
              </div>
            </div>
          );
        })()}
      </MusicBottomSheet>
    </div>
  );
};
