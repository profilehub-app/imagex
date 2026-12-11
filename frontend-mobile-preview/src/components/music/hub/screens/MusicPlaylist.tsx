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
  Pencil,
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
import type { MusicQueueContextSource, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogPlaylist, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { saveCatalogPlaylist } from '../../../../services/musicApi';
import {
  findReleaseForRecording,
  pickArtworkFromCandidates,
  resolvePlaylistCoverCandidates,
  resolveRecordingCoverCandidates,
} from '../../../../services/musicCoverArt';
import { getLikedSongIds, getOfflineSongIds } from '../../../../services/musicActions';
import {
  cancelAlbumDownload,
  canDownloadAlbumSong,
  dismissAlbumDownloadError,
  getActiveFailedTracks,
  hasActiveBatchError,
  previewCollectionOfflineRemoval,
  removeCollectionDownloads,
  startPlaylistDownload,
  useAlbumDownload,
} from '../../../../services/musicAlbumDownload';
import { musicPlaylistSync, type PlaylistSyncUiState } from '../../../../services/musicPlaylistSync';
import { playMusicUiSound } from '../parts/musicLivingMotion';
import { MusicActionButton, MusicLikeButton, MusicPlayButton, MusicDownloadButton } from '../parts/MusicActionButton';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { MusicBottomSheet } from '../parts/MusicBottomSheet';
import { MusicHero } from '../parts/MusicHero';
import { MusicCoverMosaic } from '../parts/MusicCoverMosaic';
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
  computePlayablePlaylistSongs,
  computeVisiblePlaylistRows,
  getPlaylistPlaybackActionState,
  hasIncompleteOrigin,
  hasMoreLocalPages,
  mergePlaylistIssues,
  mergeRemotePlaylistEntries,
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
  onPlaySong: (song: Song, queue?: Song[], source?: MusicQueueContextSource) => void;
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
  const [sharedSaveError, setSharedSaveError] = useState(false);
  const [preparingPlaybackQueue, setPreparingPlaybackQueue] = useState<'play' | 'shuffle' | null>(null);
  const [pendingPartialSave, setPendingPartialSave] = useState<{
    detail: PlaylistDetail;
    issues: Issue[];
    partial: boolean;
  } | null>(null);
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
  const offlineOnly = isOfflineShell || offlineModeManual;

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

  const market = language === 'pt-BR' ? 'BR' : 'US';
  const [remoteDetail, setRemoteDetail] = useState<PlaylistDetail | null>(null);
  const [remotePartial, setRemotePartial] = useState(false);
  const [remoteIssues, setRemoteIssues] = useState<Issue[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [cursorExpired, setCursorExpired] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const remoteGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const bypassCacheNextRef = useRef(false);

  const sharedId = remoteDetail && `catalog-playlist:${remoteDetail.playlist.ref.provider}:${remoteDetail.playlist.ref.id}`;
  const savedRemotePlaylistId = sharedId && playlists.some(playlist => playlist.playlist_id === sharedId) ? sharedId : null;
  const [loading, setLoading] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [sortMode, setSortMode] = useState<PlaylistSortMode>('custom');
  const [editOpen, setEditOpen] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [dupNotice, setDupNotice] = useState<string | null>(null);
  const [confirmRemoveDownloadsOpen, setConfirmRemoveDownloadsOpen] = useState(false);
  const [removingDownloads, setRemovingDownloads] = useState(false);
  const [removeFeedback, setRemoveFeedback] = useState<string | null>(null);

  useEffect(() => {
    setRemoveFeedback(null);
    setConfirmRemoveDownloadsOpen(false);
  }, [playlistId]);

  useEffect(() => {
    const gen = ++remoteGenRef.current;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setLoadingMore(false);
    setLoadMoreError(null);
    setCursorExpired(false);
    setPreparingPlaybackQueue(null);
    setPendingPartialSave(null);
    setSharedSaveError(false);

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
        const res = await getCatalogPlaylist(provider, playlistId, {
          locale: language,
          market,
          limit: 50,
          bypassCache,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
        setRemoteDetail(res.data);
        setRemotePartial(Boolean(res.partial));
        setRemoteIssues(Array.isArray(res.issues) ? res.issues : []);
        setNextCursor(res.data.entries.next_cursor ?? null);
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
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [isPersonal, scope, provider, playlistId, language, market, offlineOnly, reloadToken, onLanAuthRequired]);

  const handleReloadRemotePlaylist = useCallback(() => {
    if (isPersonal || scope === 'device' || offlineOnly) return;
    bypassCacheNextRef.current = true;
    setReloadToken((n) => n + 1);
  }, [isPersonal, scope, offlineOnly]);

  const handleLoadMore = useCallback(async () => {
    if (isPersonal || scope === 'device' || offlineOnly || !nextCursor || loadingMore || loading) return;
    const gen = remoteGenRef.current;
    loadMoreAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreAbortRef.current = ctrl;
    setLoadingMore(true);
    setLoadMoreError(null);
    setCursorExpired(false);
    try {
      const page = await getCatalogPlaylist(provider, playlistId, {
        locale: language,
        market,
        limit: 50,
        cursor: nextCursor,
        allowPersistentSnapshot: false,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
      setRemoteDetail((prev) => {
        if (!prev) return page.data;
        return {
          ...prev,
          playlist: {
            ...prev.playlist,
            track_count: page.data.playlist.track_count ?? prev.playlist.track_count,
          },
          entries: {
            items: mergeRemotePlaylistEntries(prev.entries.items, page.data.entries.items),
            next_cursor: page.data.entries.next_cursor ?? null,
          },
        };
      });
      setNextCursor(page.data.entries.next_cursor ?? null);
      setRemotePartial((prev) => prev || Boolean(page.partial));
      if (Array.isArray(page.issues) && page.issues.length > 0) {
        setRemoteIssues((prev) => mergePlaylistIssues(prev, page.issues));
      }
    } catch (err) {
      if (ctrl.signal.aborted || remoteGenRef.current !== gen) return;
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
      if (loadMoreAbortRef.current === ctrl) {
        loadMoreAbortRef.current = null;
      }
      if (remoteGenRef.current === gen) {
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
    provider,
    playlistId,
    language,
    market,
    onLanAuthRequired,
    dt.loadMoreFailed,
  ]);

  const loadAllRemotePlaylistPages = useCallback(async (): Promise<
    | { ok: true; detail: PlaylistDetail; partial: boolean; issues: Issue[] }
    | { ok: false; reason: 'cursor_expired' | 'error' }
    | null
  > => {
    if (isPersonal || scope === 'device' || offlineOnly || !remoteDetail) return null;
    if (!hasMoreLocalPages(nextCursor)) {
      return {
        ok: true,
        detail: remoteDetail,
        partial: remotePartial,
        issues: remoteIssues,
      };
    }

    const gen = remoteGenRef.current;
    loadMoreAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreAbortRef.current = ctrl;
    setLoadMoreError(null);
    setCursorExpired(false);

    const ref = remoteDetail.playlist.ref;
    let mergedItems = [...remoteDetail.entries.items];
    let latestTrackCount = remoteDetail.playlist.track_count;
    let anyPartial = remotePartial;
    let allIssues = [...remoteIssues];
    let cursor: string | null = nextCursor;
    const seenCursors = new Set<string>();
    let currentDetail: PlaylistDetail = remoteDetail;

    try {
      while (hasMoreLocalPages(cursor)) {
        if (seenCursors.has(cursor!) || mergedItems.length >= 2000) {
          throw new Error('playlist_manifest_incomplete');
        }
        seenCursors.add(cursor!);
        const page = await getCatalogPlaylist(ref.provider, ref.id, {
          locale: language,
          market,
          limit: 50,
          cursor,
          allowPersistentSnapshot: false,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || remoteGenRef.current !== gen) return null;
        if (
          page.data.playlist.ref.id !== ref.id ||
          page.data.playlist.ref.provider !== ref.provider
        ) {
          throw new Error('playlist_manifest_changed');
        }
        mergedItems = mergeRemotePlaylistEntries(mergedItems, page.data.entries.items);
        latestTrackCount = page.data.playlist.track_count ?? latestTrackCount;
        anyPartial = anyPartial || Boolean(page.partial);
        allIssues = mergePlaylistIssues(allIssues, page.issues);
        cursor = page.data.entries.next_cursor ?? null;
        currentDetail = {
          ...remoteDetail,
          playlist: {
            ...remoteDetail.playlist,
            track_count: latestTrackCount,
          },
          entries: {
            items: mergedItems,
            next_cursor: cursor,
          },
        };
        setRemoteDetail(currentDetail);
        setNextCursor(cursor);
        setRemotePartial(anyPartial);
        setRemoteIssues(allIssues);
      }

      return {
        ok: true,
        detail: currentDetail,
        partial: anyPartial,
        issues: allIssues,
      };
    } catch (err) {
      if (ctrl.signal.aborted || remoteGenRef.current !== gen) return null;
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
    } finally {
      if (loadMoreAbortRef.current === ctrl) {
        loadMoreAbortRef.current = null;
      }
    }
  }, [
    isPersonal,
    scope,
    offlineOnly,
    remoteDetail,
    nextCursor,
    remotePartial,
    remoteIssues,
    language,
    market,
    onLanAuthRequired,
    dt.loadMoreFailed,
  ]);

  const likedIds = useMemo(() => getLikedSongIds(likedTracks, recordings, aliases), [likedTracks, recordings, aliases]);
  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, aliases), [offlineIndex, recordings, aliases]);

  const baseRows = useMemo<TrackListRow[]>(() => {
    if (localPlaylist) {
      return localPlaylist.entries.map((ent, idx) => {
        const rec = recordings[ent.recording_id];
        const off = offlineIndex[ent.recording_id];
        const rel = findReleaseForRecording(ent.recording_id, releases, off, ent.release_id);
        const cover = rec
          ? pickArtworkFromCandidates(
              resolveRecordingCoverCandidates(rec, {
                release: rel,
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
        const hasPlayableSource = Boolean(rec && (off || rec.track_id || ytId));
        const song: Song = {
          ref: ytId
            ? { provider: 'youtube_music', kind: 'song', id: ytId }
            : { provider: 'device', kind: 'song', id: ent.recording_id },
          title: rec?.title || ent.recording_id,
          art: cover,
          artists: (rec?.track_artists?.length ? rec.track_artists : ['Unknown Artist']).map((name) => ({
            name,
            artist: null,
          })),
          featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
          version_tag: rec?.version_tag ?? null,
          album: rel ? { provider: 'device', kind: 'album', id: rel.release_id } : null,
          duration_ms: rec?.duration_ms ?? null,
          explicit: null,
          available: hasPlayableSource,
          can_stream: hasPlayableSource,
          can_save_offline: Boolean(rec && (ytId || rec.track_id) && !off),
          can_export: Boolean(rec?.track_id),
          unavailable_reason: hasPlayableSource
            ? null
            : ent.recording_id.includes(':unavail_')
              ? 'album_audio_unavailable_only_music_video'
              : null,
        };
        return {
          entryId: ent.entry_id,
          position: idx + 1,
          song,
          albumTitle: rel?.album_title ?? null,
          addedAt: ent.added_at ?? null,
        };
      });
    }
    if (remoteDetail) {
      return remoteEntriesToTrackRows(remoteDetail.entries.items);
    }
    return [];
  }, [localPlaylist, remoteDetail, recordings, releases, offlineIndex]);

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

  const removePreview = useMemo(
    () =>
      confirmRemoveDownloadsOpen && localPlaylist
        ? previewCollectionOfflineRemoval(localPlaylist.playlist_id, baseRows.map((row) => row.song))
        : null,
    [confirmRemoveDownloadsOpen, localPlaylist, baseRows, offlineIndex],
  );

  const covers = useMemo(() => {
    if (localPlaylist) {
      return resolvePlaylistCoverCandidates(localPlaylist, {
        recordings,
        releases,
        offlineIndex,
        savedAlbums,
        listeningHistory,
      });
    }
    if (remoteDetail?.playlist.art?.path) return [remoteDetail.playlist.art.path];
    return baseRows.map((r) => r.song.art?.path).filter((u): u is string => Boolean(u)).slice(0, 4);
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
    void startPlaylistDownload(
      localPlaylist.playlist_id,
      baseRows.map((row) => row.song),
      localPlaylist.cover_url,
      quality,
    );
  };
  const handleConfirmRemoveDownloads = async () => {
    if (!localPlaylist || removingDownloads) return;
    setRemovingDownloads(true);
    try {
      const res = await removeCollectionDownloads({
        collectionId: localPlaylist.playlist_id,
        songs: baseRows.map((row) => row.song),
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
      setRemovingDownloads(false);
    }
  };

  // Automatically skip unavailable / pending_match entries during continuous playback (§5.5)
  const playableSongs = computePlayablePlaylistSongs(visibleRows, {
    offlineOnly,
    offlineIds,
  });

  const playbackSource: MusicQueueContextSource = buildPlaylistPlaybackSource({
    scope,
    provider,
    playlistId,
    title,
    playableSongs,
  });
  const isCurrentInPlaylist = queueSource?.kind === playbackSource.kind
    && queueSource.selectionKey === playbackSource.selectionKey
    && playableSongs.some(({ ref }) => ref.provider === playerCurrentEntry?.ref?.provider && ref.id === playerCurrentEntry?.ref?.id);
  const isPlaylistPlaying = isCurrentInPlaylist && playerStatus === 'playing';
  const canToggleCurrentPlayback = isCurrentInPlaylist && (playerStatus === 'playing' || playerStatus === 'paused');
  const isPreparingQueue = preparingPlaybackQueue !== null;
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
  const playbackActions = getPlaylistPlaybackActionState({
    isPersonal,
    offlineOnly,
    playableSongsCount: playableSongs.length,
    nextCursor,
    cursorExpired,
    isCurrentInPlaylist: canToggleCurrentPlayback,
    isPreparingQueue,
    savingRemotePlaylist,
  });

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
        playableSongs: fullPlayableSongs,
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
    if (isPlaylistPlaying) {
      setPlayerPlaying(false);
      return;
    }
    if (isCurrentInPlaylist && playerStatus === 'paused') {
      setPlayerPlaying(true);
      return;
    }
    if (!playbackActions.canStartNewQueue) return;
    if (playbackActions.needsMultiPageLoad) {
      void startRemoteMultiPagePlayback('play');
      return;
    }
    if (playableSongs[0]) {
      onPlaySong(playableSongs[0], playableSongs, playbackSource);
    }
  };

  const handleShuffle = () => {
    if (!playbackActions.canStartNewQueue) return;
    if (playbackActions.needsMultiPageLoad) {
      void startRemoteMultiPagePlayback('shuffle');
      return;
    }
    if (!playableSongs.length) return;
    const shuffled = shuffleSongs(playableSongs);
    onPlaySong(shuffled[0], shuffled, playbackSource);
  };

  const persistRemotePlaylistSnapshot = async (detail: PlaylistDetail) => {
    const ref = detail.playlist.ref;
    const art = detail.playlist.art?.path;
    setSavingRemotePlaylist(true);
    setSharedSaveError(false);
    try {
      const snapshot = await saveCatalogPlaylist({
        playlist_id: `catalog-playlist:${ref.provider}:${ref.id}`,
        name: detail.playlist.title,
        description: detail.description?.slice(0, 500) || '',
        cover_url: art?.startsWith('/api/music/') ? art : null,
        tracks: detail.entries.items.map(({ song: row }) => ({
          release_id: row.album?.id || null,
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
      });
      await adoptSharedCatalogPlaylist(snapshot, true);
      setPendingPartialSave(null);
      playMusicUiSound('save', true);
    } catch {
      setSharedSaveError(true);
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
    setSharedSaveError(false);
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
        setSharedSaveError(true);
      }
      return;
    }
    if (hasIncompleteOrigin(result.issues, result.partial, false)) {
      setSavingRemotePlaylist(false);
      setPendingPartialSave({
        detail: result.detail,
        issues: result.issues,
        partial: result.partial,
      });
      return;
    }
    await persistRemotePlaylistSnapshot(result.detail);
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
        covers={covers}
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
                  busy={preparingPlaybackQueue === 'play'}
                  disabled={!playbackActions.canPlay}
                  aria-label={
                    preparingPlaybackQueue === 'play'
                      ? dt.preparingPlaybackQueue
                      : isPlaylistPlaying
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
                const canTriggerDownload = !offlineOnly && remaining.length > 0;
                const dlState = isDownloading
                  ? 'downloading'
                  : isFullyDownloaded
                    ? 'complete'
                    : hasActiveError
                      ? 'error'
                      : 'idle';
                const dlProgress = isDownloading && baseRows.length > 0 ? completed / baseRows.length : null;
                const retryLabel = language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry';
                const dlLabel = isDownloading
                  ? dl.cancel
                  : isFullyDownloaded
                    ? `${dl.playlistComplete} · ${dl.removePlaylistAction}`
                    : hasActiveError
                      ? retryLabel
                      : dl.action;
                return (
                  <span className="music-slot-wrap">
                    <MusicDownloadButton
                      state={dlState}
                      progress={dlProgress}
                      errorPulseKey={hasActiveError ? (batch?.errorRevision ?? 0) : 0}
                      iconSize={18}
                      disabled={!isDownloading && !isFullyDownloaded && !canTriggerDownload}
                      aria-label={dlLabel}
                      title={dlLabel}
                      onClick={() => {
                        if (isDownloading) {
                          cancelAlbumDownload(playlistId);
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
                        {remaining.length > 0 && !offlineOnly && !batch?.active && (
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
      {sharedSaveError && <p role="alert" className="px-3 text-sm text-rose-300">{t.albumDownload.playlistSaveFailed}</p>}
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
      {isPersonal && (batch || completed > 0 || Boolean(removeFeedback)) && (
        <div className="px-3 flex flex-wrap items-center gap-2 text-sm">
          {(batch || completed > 0) && (
            <p role="status" className="text-[var(--tl-text-secondary,#cbd5e1)]">
              {dl.count.replace('{done}', String(completed)).replace('{total}', String(baseRows.length))}
              {!batch?.active && completed > 0 && ` · ${completed === baseRows.length ? dl.playlistComplete : dl.partial}`}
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
          {batch?.active ? (
            <button
              type="button"
              className="music-tier1 min-h-[44px] px-3 rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
              onClick={() => cancelAlbumDownload(playlistId)}
            >
              {dl.cancel}
            </button>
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
                disabled={!row.song.available}
                onClick={() => onPlaySong(row.song, playableSongs, playbackSource)}
                className="relative z-10 flex-1 min-w-0 flex items-center gap-3 text-left disabled:opacity-50"
              >
                <MusicCoverMosaic
                  covers={row.song.art?.path ? [row.song.art.path] : []}
                  alt={row.song.title}
                  sizeClass="w-10 h-10"
                  roundedClass="rounded-lg"
                  iconSize={15}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {row.song.version_tag ? `${row.song.title} (${row.song.version_tag})` : row.song.title}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {row.song.artists.map((a) => a.name).join(', ')}
                  </p>
                  {!row.song.available && (
                    <p className="truncate text-[11px] font-medium text-amber-400">
                      {row.song.unavailable_reason === 'album_audio_unavailable_only_music_video'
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
            unavailable: dt.menu.unavailable,
          }}
          onPlayRow={(row) => onPlaySong(row.song, playableSongs, playbackSource)}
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
              {nextCursor && (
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
                  <span>{loadingMore ? t.loading : loadMoreError ? t.retry : dt.loadMore}</span>
                </button>
              )}
            </>
          )}
        </div>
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

      <MusicBottomSheet
        open={Boolean(pendingPartialSave && !isPersonal && remoteDetail)}
        onClose={() => { if (!savingRemotePlaylist) setPendingPartialSave(null); }}
        title={dt.saveIncompleteTitle}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        {pendingPartialSave && (() => {
          const originStatus = classifyRemotePlaylistOrigin(
            pendingPartialSave.issues,
            pendingPartialSave.partial,
            false,
          );
          const loadedCount = pendingPartialSave.detail.entries.items.length;
          const totalCount = pendingPartialSave.detail.playlist.track_count;
          const countSummary =
            totalCount != null && loadedCount < totalCount
              ? dt.saveIncompleteCountOfTotal
                  .replace('{loaded}', String(loadedCount))
                  .replace('{total}', String(totalCount))
              : dt.saveIncompleteCount.replace('{count}', String(loadedCount));
          return (
            <div className="space-y-4">
              <div className="space-y-2">
                {originStatus.hasWindowLimit && (
                  <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
                    {dt.saveIncompleteWindowBody}
                  </p>
                )}
                {originStatus.hasValidationOrRetryableIncomplete && (
                  <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
                    {dt.saveIncompleteRetryableBody}
                  </p>
                )}
                <p className="text-sm font-medium text-[var(--tl-text-primary,#f1f5f9)]">
                  {countSummary}
                </p>
                {originStatus.hasFilteredTracks && (
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                    {dt.playlistFilteredNotice}
                  </p>
                )}
              </div>
              {sharedSaveError && (
                <p role="alert" className="text-sm text-rose-300">
                  {t.albumDownload.playlistSaveFailed}
                </p>
              )}
              <div className="flex flex-col sm:flex-row flex-wrap gap-2">
                <button
                  type="button"
                  disabled={savingRemotePlaylist}
                  onClick={() => void persistRemotePlaylistSnapshot(pendingPartialSave.detail)}
                  className="flex-1 min-h-[44px] px-4 rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] hover:opacity-95 disabled:opacity-50"
                >
                  {savingRemotePlaylist ? t.loading : dt.savePartialAnyway}
                </button>
                {(originStatus.hasRetryableIssue || originStatus.hasValidationOrRetryableIncomplete) && (
                  <button
                    type="button"
                    disabled={savingRemotePlaylist || loading}
                    onClick={() => {
                      setPendingPartialSave(null);
                      handleReloadRemotePlaylist();
                    }}
                    className="flex-1 min-h-[44px] px-4 rounded-full text-sm font-semibold inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50"
                  >
                    <RefreshCw
                      size={14}
                      aria-hidden="true"
                      className={loading && !disableAnimations ? 'animate-spin' : undefined}
                    />
                    <span>{dt.playlistReload}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={savingRemotePlaylist}
                  onClick={() => setPendingPartialSave(null)}
                  className="flex-1 min-h-[44px] px-4 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50"
                >
                  {dt.cancel}
                </button>
              </div>
            </div>
          );
        })()}
      </MusicBottomSheet>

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
          const allShared = removableCount === 0 && keptSharedCount > 0;
          return (
            <div className="space-y-4">
              <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
                {dl.removeConfirmBody}
              </p>
              {allShared ? (
                <p className="text-sm font-medium text-[var(--tl-text-primary,#f1f5f9)]">
                  {dl.removeConfirmAllShared.replace('{count}', String(keptSharedCount))}
                </p>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-sm font-medium text-[var(--tl-text-primary,#f1f5f9)]">
                    {dl.removeConfirmCount.replace('{count}', String(removableCount))}
                  </p>
                  {keptSharedCount > 0 && (
                    <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                      {dl.removeConfirmSharedNote.replace('{count}', String(keptSharedCount))}
                    </p>
                  )}
                </div>
              )}
              <div className="flex flex-col sm:flex-row gap-2">
                {!allShared && (
                  <button
                    type="button"
                    disabled={removingDownloads || removableCount === 0}
                    onClick={() => void handleConfirmRemoveDownloads()}
                    className="flex-1 min-h-[44px] rounded-full text-sm font-bold bg-rose-500 text-white hover:bg-rose-600 disabled:opacity-50"
                  >
                    {removingDownloads ? dl.removingDownloads : dl.removeConfirmButton}
                  </button>
                )}
                <button
                  type="button"
                  disabled={removingDownloads}
                  onClick={() => setConfirmRemoveDownloadsOpen(false)}
                  className="flex-1 min-h-[44px] rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] disabled:opacity-50"
                >
                  {allShared ? t.close : dt.cancel}
                </button>
              </div>
            </div>
          );
        })()}
      </MusicBottomSheet>
    </div>
  );
};
