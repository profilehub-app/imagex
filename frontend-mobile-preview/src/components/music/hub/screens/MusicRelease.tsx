import { captureDiagnosticError, recordDiagnosticAction } from '../../../../services/feedbackService';
/**
 * Album / Edition detail screen (`screen=album`) — Plan 3 §5.5.
 *
 * - Full-Width Horizontal Hero (`MusicHero`) + sticky compact header
 * - Actions: Play 56/52px, Shuffle, Save to library, Save offline (with MB confirmation for batch > 1),
 *   quick search filter, "Downloaded only" chip, "Other editions" selector (`alternate_editions`),
 *   and List (60px) vs Compact (48px) density toggle.
 * - Full-width virtualized `MusicTrackList`.
 */

import { MusicActionButton, MusicDownloadButton, MusicPlayButton } from '../parts/MusicActionButton';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  List,
  Pause,
  Play,
  Plus,
  Search,
  Shuffle,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { refKey, type Album, type AlbumDetail, type Ref, type Song } from '../../../../types/musicCatalog';
import type { MusicQueueEntry, MusicQueueContextSource, MusicRouteState } from '../../../../types/musicHub';
import { collectionSelectionKey } from '../../../../services/musicQueueSelection';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { translations } from '../../../../i18n/translations';
import { usePendingTrackPlay } from '../../../../hooks/usePendingTrackPlay';
import { MusicCollectionReader } from '../../../../services/musicCollectionReader';
import { startProgressivePlaylistPlayback } from '../../../../services/musicProgressivePlaylistPlayback';
import { MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { artworkFromStoredCover, editionReleaseId, sameCoverEdition } from '../../../../services/musicCoverArt';
import { classifyOfflineRecord } from '../../../../services/musicPlaybackIdentity';
import { useMusicEditionCover } from '../../../../hooks/useMusicEditionCover';
import { useBrowserOnline } from '../../../../hooks/useBrowserOnline';
import { MusicHero } from '../parts/MusicHero';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';
import { MusicScreenState } from '../parts/MusicScreenState';
import { MusicBottomSheet } from '../parts/MusicBottomSheet';
import {
  albumDownloadId,
  cancelAlbumDownload,
  canDownloadAlbumSong,
  dismissAlbumDownloadError,
  getActiveFailedTracks,
  hasActiveBatchError,
  pauseAlbumDownload,
  previewCollectionOfflineRemoval,
  removeCollectionDownloads,
  resumeAlbumDownload,
  saveAlbumMetadata,
  songRecordingId,
  startAlbumDownload,
  useAlbumDownload,
} from '../../../../services/musicAlbumDownload';
import { playMusicUiSound } from '../parts/musicLivingMotion';
import { launchFlyToBell } from '../../../../services/flyToBell';
import { getLikedSongIds, getOfflineSongIds } from '../../../../services/musicActions';

export interface MusicReleaseProps {
  provider?: string;
  scope?: 'remote' | 'device';
  albumId: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[], source?: MusicQueueContextSource, index?: number) => void;
  onBuildQueueEntry: (song: Song, source: MusicQueueContextSource) => MusicQueueEntry;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onAtmosphericColor?: (hex: string | null) => void;
  onLanAuthRequired?: () => void;
}

export const MusicRelease: React.FC<MusicReleaseProps> = ({
  provider = 'youtube_music',
  scope = 'remote',
  albumId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onPlaySong,
  onBuildQueueEntry,
  onToggleLikeSong,
  onOpenSongMenu,
  onAtmosphericColor,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const market = useEffectiveMusicMarket(language);
  const queueSource = useMusicPlayerStore((s) => s.contextSource);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const playerStatus = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;
  const dl = t.albumDownload;

  const releases = useMusicStore((s) => s.releases);
  const recordings = useMusicStore((s) => s.recordings);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const offlineJobs = useMusicStore((s) => s.offlineJobs);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const toggleSaveAlbum = useMusicStore((s) => s.toggleSaveAlbum);
  const removeAlbumFromLibrary = useMusicStore((s) => s.removeAlbumFromLibrary);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const quality = useMusicPreferencesStore((s) => s.preferredQuality);
  const setDensity = useMusicPreferencesStore((s) => s.setTracklistDensity);
  const isBrowserOnline = useBrowserOnline();
  const offlineOnly = isOfflineShell || offlineModeManual || !isBrowserOnline;

  const [remoteSnapshot, setRemoteDetail] = useState<{ key: string; value: AlbumDetail } | null>(null);
  const [loading, setLoading] = useState(true);
  const readerRef = React.useRef<MusicCollectionReader<AlbumDetail> | null>(null);
  const bypassCacheNextRef = React.useRef(false);
  const pendingDownloadRef = React.useRef<MusicCollectionReader<AlbumDetail> | null>(null);
  const mountedRef = React.useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [albumPagesLoading, setAlbumPagesLoading] = useState(false);
  const [albumPagesError, setAlbumPagesError] = useState(false);
  const [albumReload, setAlbumReload] = useState(0);
  const [filterText, setFilterText] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [removingMode, setRemovingMode] = useState<'batch' | 'all' | null>(null);
  const removingDownloads = removingMode !== null;
  const [removeFeedback, setRemoveFeedback] = useState<string | null>(null);
  const downloadBtnRef = useRef<HTMLSpanElement | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [savingMetadata, setSavingMetadata] = useState(false);
  const [optimisticSaved, setOptimisticSaved] = useState<boolean | null>(null);
  const [detachedSnapshot, setDetachedDetail] = useState<{ key: string; value: AlbumDetail } | null>(null);

  const downloadId = scope === 'remote' ? albumDownloadId({ provider, kind: 'album', id: albumId }) : albumId;
  // Older device links use the raw browse id instead of the namespaced release id.
  const catalogId = scope === 'device' ? /^(?:catalog:youtube_music:)?((?:MPREb_|OLAK5uy_)[\w-]+)$/.exec(albumId)?.[1] : undefined;
  const selectedEdition: Ref<'album'> = catalogId
    ? { provider: 'youtube_music', kind: 'album', id: catalogId }
    : { provider: scope === 'remote' ? provider : 'device', kind: 'album', id: albumId };
  const routeKey = JSON.stringify([scope, provider, albumId, language, market, offlineOnly]);
  const remoteDetail = !offlineOnly && remoteSnapshot?.key === routeKey ? remoteSnapshot.value : null;
  const detachedDetail = detachedSnapshot?.key === routeKey ? detachedSnapshot.value : null;

  useEffect(() => {
    setDetachedDetail(null);
    setOptimisticSaved(null);
  }, [provider, scope, albumId]);

  useEffect(() => {
    setRemoveFeedback(null);
    setConfirmRemoveOpen(false);
  }, [downloadId]);
  const batch = useAlbumDownload(downloadId);
  const localRelease = releases[editionReleaseId(selectedEdition)] ??
    releases[downloadId] ??
    (scope === 'device' ? releases[albumId] : undefined) ?? null;
  const sharedRelease = Boolean(localRelease?.release_id.startsWith('catalog:'));

  useEffect(() => {
    if ((scope === 'device' && !catalogId) || offlineOnly || (localRelease && !provider && !catalogId)) {
      bypassCacheNextRef.current = false;
      setRemoteDetail(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setAlbumPagesError(false);
    setAlbumPagesLoading(false);
    const forceRefresh = bypassCacheNextRef.current;
    bypassCacheNextRef.current = false;
    void (async () => {
      try {
        const reader = await MusicCollectionReader.open('album', {
          provider: catalogId ? 'youtube_music' : provider, id: catalogId || albumId, locale: language, market,
          refresh: forceRefresh, display: true,
        }, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setAlbumPagesLoading(true);
        void reader.watchForDisplay(ctrl.signal, current => {
          if (readerRef.current && readerRef.current !== current) pendingPlay.cancel();
          readerRef.current = current;
          setRemoteDetail({ key: routeKey, value: current.current().detail });
        }).catch(error => {
          if (!ctrl.signal.aborted) {
            if (error instanceof MusicCatalogApiError && error.requiresLanPairing) onLanAuthRequired?.();
            setAlbumPagesError(true);
          }
        }).finally(() => { if (!ctrl.signal.aborted) setAlbumPagesLoading(false); });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        captureDiagnosticError('music.album_load', err, {
          screen: 'music_hub',
          httpStatus: err instanceof MusicCatalogApiError ? err.status : undefined,
        });
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setAlbumPagesError(true);
        setRemoteDetail(null);
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    })();
    return () => { ctrl.abort(); readerRef.current = null; };
  }, [provider, scope, albumId, language, market, offlineOnly, onLanAuthRequired, routeKey, albumReload]);

  const likedIds = useMemo(() => getLikedSongIds(likedTracks, recordings, entityAliases), [likedTracks, recordings, entityAliases]);
  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, entityAliases), [offlineIndex, recordings, entityAliases]);

  // Unified AlbumDetail projection (remote or local SQLite/IDB release)
  const detail = useMemo<AlbumDetail | null>(() => {
    if (remoteDetail?.tracks.items.length || !localRelease) return remoteDetail || detachedDetail;
    if (!localRelease) return null;
    const coverArt = artworkFromStoredCover(localRelease.cover_art);
    const album: Album = {
      ref: { provider: 'device', kind: 'album', id: localRelease.release_id },
      title: localRelease.album_title,
      art: coverArt,
      artists: [{ name: localRelease.album_artist, artist: null }],
      release_type: 'album',
      edition_label: localRelease.edition_label,
      year: localRelease.release_year,
      track_count: localRelease.total_tracks ?? localRelease.tracks.length,
      explicit: null,
    };
    const tracks = localRelease.tracks.map((rt) => {
      const rec = rt.recording || recordings[rt.recording_id];
      const offline = offlineIndex[rt.recording_id];
      const eligibility = classifyOfflineRecord(rec, offline, { catalogId });
      const hasOfflineCopy = catalogId
        ? eligibility === 'verified_edition_offline'
        : eligibility !== 'not_offline';
      const hasLocalTrack = Boolean(rec?.track_id && !catalogId);
      const hasValidRemoteRef = Boolean(
        rec?.source_ref?.external_id &&
        /^[A-Za-z0-9_-]{11}$/.test(rec.source_ref.external_id),
      );
      const checking = Boolean(catalogId && !offlineOnly && !albumPagesError && !hasOfflineCopy && !hasLocalTrack);
      const hasPlayableSource = hasOfflineCopy || hasLocalTrack || (!catalogId && hasValidRemoteRef);
      const song: Song = {
        ref: { provider: 'device', kind: 'song', id: rt.recording_id },
        title: rec?.title || rt.recording_id,
        art: null,
        artists: (rec?.track_artists?.length ? rec.track_artists : [localRelease.album_artist]).map(
          (name) => ({ name, artist: null }),
        ),
        featuring: (rec?.featuring_artists || []).map((name) => ({ name, artist: null })),
        version_tag: rec?.version_tag ?? null,
        album: album.ref,
        duration_ms: rec?.duration_ms ?? null,
        explicit: null,
        available: hasPlayableSource,
        can_stream: hasPlayableSource,
        can_save_offline: hasPlayableSource && !hasOfflineCopy && (hasLocalTrack || hasValidRemoteRef),
        can_export: hasLocalTrack,
        unavailable_reason: hasPlayableSource ? null : checking ? 'audio_pending' : 'playlist_audio_unconfirmed',
      };
      return {
        song,
        disc_number: rt.disc_number,
        track_number: rt.track_number,
      };
    });
    return {
      album,
      release_date: localRelease.release_date,
      total_discs: localRelease.total_discs || 1,
      alternate_editions: [],
      tracks: { items: tracks, next_cursor: null },
    };
  }, [remoteDetail, detachedDetail, localRelease, recordings, offlineIndex, catalogId, offlineOnly, albumPagesError]);

  const allRows = useMemo<TrackListRow[]>(() => {
    if (!detail) return [];
    return detail.tracks.items.map((row, idx) => {
      const recId = songRecordingId(row.song);
      const job = offlineJobs[recId];
      const isReplacing = Boolean(
        job &&
        job.message_key === 'replacing_audio' &&
        (job.state === 'resolving' || job.state === 'downloading' || job.state === 'persisting_client'),
      );
      const isSavedOffline = offlineIds.has(row.song.ref.id) || Boolean(offlineIndex[recId]);
      const rawBatchState = batch?.states[refKey(row.song.ref)];
      const effectiveBatchState =
        rawBatchState === 'saved' && !isSavedOffline
          ? undefined
          : rawBatchState === 'failed' && batch?.errorDismissed
            ? undefined
            : rawBatchState;
      const downloadStatus = isReplacing
        ? dl.replacingAudio
        : isSavedOffline
          ? dl.saved
          : effectiveBatchState === 'failed'
            ? dl.trackFailed
            : (effectiveBatchState ? dl[effectiveBatchState] : undefined) || undefined;
      return {
        entryId: row.entry_id ?? `${row.song.ref.provider}:${row.song.ref.id}:${row.disc_number ?? 1}:${row.track_number ?? idx + 1}`,
        position: row.position ?? idx + 1,
        discNumber: row.disc_number,
        trackNumber: row.track_number,
        song: row.song,
        albumTitle: detail.album.title,
        downloadStatus,
      };
    });
  }, [detail, offlineIds, offlineIndex, offlineJobs, dl, batch]);

  const visibleRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return allRows.filter((row) => {
      if (onlyDownloaded && !offlineIds.has(row.song.ref.id) && !offlineIndex[songRecordingId(row.song)]) return false;
      if (!q) return true;
      const hay = `${row.song.title} ${row.song.version_tag || ''} ${row.song.artists.map((a) => a.name).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [allRows, filterText, onlyDownloaded, offlineIds]);

  const downloadCandidates = useMemo(
    () => allRows.map((r) => r.song).filter((s) => canDownloadAlbumSong(s) && !offlineIds.has(s.ref.id)),
    [allRows, offlineIds, recordings],
  );
  const estimatedMb = Math.max(1, Math.round(downloadCandidates.length * 6.5));
  const removePreview = useMemo(
    () => (confirmRemoveOpen ? previewCollectionOfflineRemoval(downloadId, allRows.map((r) => r.song)) : null),
    [confirmRemoveOpen, downloadId, allRows, offlineIndex],
  );

  const pendingPlay = usePendingTrackPlay(visibleRows, JSON.stringify([routeKey, filterText, onlyDownloaded, offlineOnly]), albumPagesError, offlineOnly);
  const matchingDetailArt = detail && (sameCoverEdition(selectedEdition, detail.album.ref) || (catalogId && detail.album.ref.id === albumId)) ? detail.album.art : null;
  const heroCover = useMusicEditionCover({
    identity: routeKey,
    edition: selectedEdition,
    candidates: [matchingDetailArt?.path],
    locale: language,
    localOnly: offlineOnly,
    recovery: Boolean(detail) && !loading,
  });
  const heroCovers = heroCover ? [heroCover] : [];

  if (loading && !detail) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!detail) {
    const orphanKeys = [
      `${provider}:${albumId}`,
      `${provider}:${downloadId}`,
      `device:${albumId}`,
      `device:${downloadId}`,
    ].filter((k) => Boolean(savedAlbums[k]));
    const hasOrphan = orphanKeys.length > 0 || Boolean(localRelease);
    return (
      <MusicScreenState
        variant="not_found"
        title={t.states.notFoundTitle}
        description={t.states.notFoundDesc}
        actionLabel={hasOrphan ? (language === 'pt-BR' ? 'Remover da biblioteca' : 'Remove from library') : t.back}
        onAction={
          hasOrphan
            ? () => {
                void removeAlbumFromLibrary({
                  albumKeys: orphanKeys,
                  releaseId: localRelease?.release_id ?? downloadId,
                }).finally(() => onBack());
              }
            : onBack
        }
        secondaryActionLabel={hasOrphan ? t.back : undefined}
        onSecondaryAction={hasOrphan ? onBack : undefined}
      />
    );
  }

  const albumKey = `${detail.album.ref.provider}:${detail.album.ref.id}`;
  const persistedSaved = Boolean(
    savedAlbums[albumKey] ||
    savedAlbums[`${provider}:${albumId}`] ||
    savedAlbums[`${provider}:${downloadId}`] ||
    savedAlbums[`device:${downloadId}`] ||
    savedAlbums[`device:${albumId}`] ||
    sharedRelease,
  );
  const isSaved = optimisticSaved !== null ? optimisticSaved : persistedSaved;
  const savedCount = allRows.filter(({ song }) => offlineIds.has(song.ref.id) || Boolean(offlineIndex[songRecordingId(song)])).length;
  const totalCount = Math.max(allRows.length, detail.album.track_count ?? 0);
  const isDownloading = Boolean(batch?.active);
  const allSaved = totalCount > 0 && savedCount === totalCount;
  const isFullyDownloaded = allRows.length > 0 && downloadCandidates.length === 0 && savedCount > 0;
  const activeFailedTracks = getActiveFailedTracks(batch, allRows.map((r) => r.song), offlineIds);
  const hasActiveError = hasActiveBatchError(batch, isFullyDownloaded, activeFailedTracks);
  const verifiableReason =
    (batch?.error && batch.error !== 'failed' ? batch.error : undefined) ??
    activeFailedTracks.find((item) => item.reason)?.reason;
  const totalDurationMs = allRows.reduce((sum, r) => sum + (r.song.duration_ms || 0), 0);
  const totalMin = totalDurationMs > 0 ? Math.round(totalDurationMs / 60000) : null;

  const playable = visibleRows.map(({ song }) => song).filter((song) => song.available);
  const playbackSource: MusicQueueContextSource = {
    kind: 'album',
    scope,
    id: albumId,
    title: detail.album.title,
    ref: selectedEdition,
    album_art: matchingDetailArt,
    selectionKey: collectionSelectionKey({
      kind: 'album', scope, provider, id: albumId, locale: language,
      market, offlineOnly, filterText, onlyDownloaded,
    }),
  };
  const releaseTrackIsCurrent = queueSource?.kind === playbackSource.kind
    && queueSource.selectionKey === playbackSource.selectionKey
    && playable.some(({ ref }) => ref.provider === currentEntry?.ref?.provider && ref.id === currentEntry?.ref?.id);
  const releaseStarting = releaseTrackIsCurrent && (playerStatus === 'resolving' || playerStatus === 'buffering');
  const isReleasePlaying = releaseTrackIsCurrent && (playerStatus === 'playing' || releaseStarting);
  const startRow = (row: TrackListRow) => {
    const reader = readerRef.current;
    if (pendingPlay.defer(row, reader) || !row.song.available) return;
    if (!reader || !detail.manifest) {
      onPlaySong(row.song, playable, playbackSource, playable.indexOf(row.song));
      return;
    }
    onPlaySong(row.song, [row.song], playbackSource, 0);
    const query = filterText.trim().toLowerCase();
    startProgressivePlaylistPlayback({
      reader, player: useMusicPlayerStore, selectedId: row.entryId,
      ordered: !useMusicPlayerStore.getState().shuffle, initialOccurrenceIds: [row.entryId],
      toQueue: entries => entries.filter(({ song }) => song.available &&
        (!onlyDownloaded || offlineIds.has(song.ref.id)) &&
        (!query || [song.title, song.version_tag, ...song.artists.map(a => a.name)].join(' ').toLowerCase().includes(query)))
        .map(entry => ({ occurrenceId: entry.entry_id, entry: onBuildQueueEntry(entry.song, playbackSource) })),
    });
  };
  pendingPlay.play.current = startRow;
  const handlePlayAll = () => {
    if (pendingPlay.waitingId) return pendingPlay.cancel();
    if (releaseTrackIsCurrent && (playerStatus === 'paused' || isReleasePlaying)) {
      setPlaying(!isReleasePlaying);
      return;
    }
    const first = visibleRows.find(row => row.song.available || row.song.unavailable_reason === 'audio_pending');
    if (first) startRow(first);
  };
  const download = () => {
    setRemoveFeedback(null);
    const activeReader = readerRef.current;
    if (activeReader) {
      if (pendingDownloadRef.current === activeReader) return;
      let release: (() => void) | null = null;
      try {
        release = activeReader.retain();
      } catch {
        return;
      }
      pendingDownloadRef.current = activeReader;
      void activeReader.awaitSettled()
        .then(settled => {
          if (mountedRef.current && downloadBtnRef.current) {
            launchFlyToBell(downloadBtnRef.current, 'music_collection');
          }
          return startAlbumDownload(settled.detail, quality);
        })
        .catch(err => {
          const aborted = err instanceof Error && err.name === 'AbortError';
          if (!aborted && mountedRef.current && readerRef.current === activeReader) {
            setAlbumPagesError(true);
          }
        })
        .finally(() => {
          if (pendingDownloadRef.current === activeReader) pendingDownloadRef.current = null;
          release?.();
        });
      return;
    }
    launchFlyToBell(downloadBtnRef.current, 'music_collection');
    void startAlbumDownload(detail, quality);
  };
  const handleConfirmRemoveDownloads = async (confirmedAllRecordingIds?: readonly string[]) => {
    if (removingDownloads) return;
    setRemovingMode(confirmedAllRecordingIds ? 'all' : 'batch');
    try {
      const res = await removeCollectionDownloads({
        collectionId: downloadId,
        songs: allRows.map((r) => r.song),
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
      setConfirmRemoveOpen(false);
    } finally {
      setRemovingMode(null);
    }
  };
  const saveMetadata = async () => {
    if (savingMetadata) return;
    const nextSaved = !isSaved;
    setOptimisticSaved(nextSaved);
    setSavingMetadata(true);
    setSaveError(false);
    try {
      if (!nextSaved) {
        if (!remoteDetail && detail) setDetachedDetail({ key: routeKey, value: detail });
        const targetReleaseId = localRelease?.release_id ?? downloadId;
        await removeAlbumFromLibrary({
          albumKeys: [
            albumKey,
            `${provider}:${albumId}`,
            `${provider}:${downloadId}`,
            `device:${downloadId}`,
            `device:${albumId}`,
          ],
          releaseId: targetReleaseId,
        });
      } else {
        const activeReader = readerRef.current;
        let settledDetail = detail;
        if (activeReader) {
          const release = activeReader.retain();
          try {
            settledDetail = (await activeReader.awaitSettled()).detail;
          } finally {
            release();
          }
        }
        let coverKey: string | null = null;
        if (!offlineOnly) coverKey = await saveAlbumMetadata(settledDetail);
        await toggleSaveAlbum({
          album_key: albumKey,
          ref: settledDetail.album.ref.provider === 'device' ? null : settledDetail.album.ref,
          release_id: localRelease?.release_id ?? downloadId,
          title: settledDetail.album.title,
          artist_display: settledDetail.album.artists.map(a => a.name).join(', '),
          year: settledDetail.album.year,
          art: settledDetail.album.art,
          cover_blob_key: coverKey ?? null,
          saved_at: Date.now(),
        });
      }
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      if (mountedRef.current) {
        setOptimisticSaved(null);
        if (!aborted) setSaveError(true);
      }
    } finally {
      if (mountedRef.current) {
        setSavingMetadata(false);
        setOptimisticSaved(null);
      }
    }
  };

  const handleShuffle = () => {
    if (!playable.length) return;
    if (readerRef.current) {
      const player = useMusicPlayerStore.getState();
      if (!player.shuffle) player.toggleShuffle();
      const rows = visibleRows.filter(row => row.song.available);
      startRow(rows[Math.floor(Math.random() * rows.length)]);
      return;
    }
    const shuffled = [...playable].sort(() => Math.random() - 0.5);
    onPlaySong(shuffled[0], shuffled, playbackSource);
  };

  return (
    <div className="music-collection-screen space-y-5 pb-6">
      <MusicHero
        eyebrow={
          detail.album.edition_label
            ? `${dt.kindLabels[detail.album.release_type]} · ${detail.album.edition_label}`
            : dt.kindLabels[detail.album.release_type]
        }
        title={detail.album.title}
        subtitle={
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
            {detail.album.artists.map((credit, idx) => (
              <button
                key={`${credit.name}-${idx}`}
                type="button"
                onClick={() =>
                  onNavigate({
                    screen: 'artist',
                    scope: credit.artist ? 'remote' : 'device',
                    provider: credit.artist?.provider,
                    id: credit.artist?.id || credit.name,
                  })
                }
                className="font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline"
              >
                {credit.name}
              </button>
            ))}
          </div>
        }
        metaLine={
          <>
            {detail.album.year && <span>{detail.album.year}</span>}
            {detail.album.year && <span>·</span>}
            <span>{t.rail.tracksCount.replace('{count}', String(detail.album.track_count ?? allRows.length))}</span>
            {totalMin !== null && (
              <>
                <span>·</span>
                <span className="font-mono tabular-nums">{totalMin} min</span>
              </>
            )}
          </>
        }
        covers={heroCovers}
        playLabel={dt.menu.playNow}
        pauseLabel={t.player.pause}
        isPlaying={isReleasePlaying}
        backLabel={t.back}
        onBack={onBack}
        onPlay={handlePlayAll}
        onAtmosphericColor={onAtmosphericColor}
        actions={
          <>
            {/* Left primary controls */}
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="music-slot-wrap">
                <MusicPlayButton
                  onClick={handlePlayAll}
                  busy={releaseStarting || Boolean(pendingPlay.waitingId)}
                  disabled={!isReleasePlaying && !visibleRows.some(({ song }) => song.available || song.unavailable_reason === 'audio_pending')}
                  aria-label={isReleasePlaying || pendingPlay.waitingId ? t.player.pause : dt.menu.playNow}
                  aria-pressed={isReleasePlaying}
                  className="w-11 h-11 disabled:opacity-45"
                  iconSize={22}
                />
              </span>

              <span className="music-slot-wrap">
                <button
                  type="button"
                  onClick={handleShuffle}
                  disabled={!visibleRows.some(({ song }) => song.available)}
                  aria-label={dt.shuffle}
                  className="music-tier1 w-11 h-11 rounded-full inline-flex items-center justify-center border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] disabled:opacity-45"
                >
                  <Shuffle size={18} />
                </button>
              </span>

              <span className="music-slot-wrap">
                <MusicActionButton
                  sound="save"
                  icon={<Plus size={18} />}
                  activeIcon={<Check size={18} />}
                  aria-pressed={isSaved}
                  aria-label={isSaved ? dt.savedInLibrary : dt.saveToLibrary}
                  disabled={savingMetadata || (!isSaved && (albumPagesLoading || albumPagesError))}
                  onClick={() => void saveMetadata()}
                  className="w-11 h-11"
                  shellClassName={
                    isSaved
                      ? 'is-saved-active'
                      : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]'
                  }
                />
              </span>

              {(() => {
                const batchStates = Object.values(batch?.states || {});
                const batchSavedCount = batchStates.filter((st) => st === 'saved').length;
                const batchFailedCount = hasActiveError ? (batch?.errorRevision ?? activeFailedTracks.length) : 0;
                const isQueued = Boolean(batch?.queued && !batch?.active);
                const isPaused = Boolean(batch?.paused && !batch?.active);
                const canTriggerDownload = !albumPagesLoading && !albumPagesError && !offlineOnly && downloadCandidates.length > 0;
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
                const dlProgress = isDownloading && totalCount > 0 ? savedCount / totalCount : null;
                const retryLabel = language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry';
                const dlLabel = isDownloading
                  ? dl.pause
                  : isPaused
                    ? dl.pausedAction
                    : isQueued
                      ? dl.queuedAction.replace('{pos}', String(batch?.queuePosition || 1))
                      : isFullyDownloaded
                        ? `${allSaved ? dl.complete : dl.partial} · ${dl.removeAlbumAction}`
                        : hasActiveError
                          ? retryLabel
                          : dl.action;
                return (
                  <span ref={downloadBtnRef} className="music-slot-wrap">
                    <MusicDownloadButton
                      state={dlState}
                      progress={dlProgress}
                      successPulseKey={batchSavedCount}
                      errorPulseKey={batchFailedCount}
                      iconSize={18}
                      disabled={!isDownloading && !isQueued && !isPaused && !isFullyDownloaded && !canTriggerDownload}
                      aria-label={dlLabel}
                      title={dlLabel}
                      onClick={() => {
                        if (isDownloading || isQueued) {
                          pauseAlbumDownload(downloadId);
                          return;
                        }
                        if (isPaused) {
                          resumeAlbumDownload(downloadId);
                          return;
                        }
                        if (isFullyDownloaded) {
                          setConfirmRemoveOpen(true);
                          return;
                        }
                        if (!canTriggerDownload) return;
                        if (downloadCandidates.length > 1 && !hasActiveError) setConfirmBatchOpen(true);
                        else download();
                      }}
                      className="w-11 h-11 disabled:opacity-45"
                    />
                  </span>
                );
              })()}

              <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle}>
                {(close) => (
                  <>
                    {downloadCandidates.length > 0 && !offlineOnly && !batch?.active && !batch?.queued && !batch?.paused && (
                      <MusicActionMenuItem onClick={() => {
                        close();
                        if (downloadCandidates.length > 1) setConfirmBatchOpen(true);
                        else download();
                      }}>
                        <Download size={15} />
                        {dl.action}
                      </MusicActionMenuItem>
                    )}
                    {savedCount > 0 && !batch?.active && (
                      <MusicActionMenuItem
                        className="text-rose-300 hover:bg-rose-500/15"
                        onClick={() => {
                          close();
                          setConfirmRemoveOpen(true);
                        }}
                      >
                        <Trash2 size={15} aria-hidden="true" />
                        <span>{dl.removeAlbumAction}</span>
                      </MusicActionMenuItem>
                    )}
                    {detail.alternate_editions.length > 0 && (
                      <label className="flex flex-col gap-1 px-3 py-1 text-xs font-semibold">
                        {dt.otherVersions}
                        <select
                          value={detail.album.ref.id}
                          onChange={(event) => {
                            close();
                            onNavigate({
                              screen: 'album',
                              provider: detail.album.ref.provider,
                              id: event.target.value,
                            });
                          }}
                          className="h-10 max-w-full px-3 rounded-full text-xs font-semibold leading-tight bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
                        >
                          <option value={detail.album.ref.id}>
                            {detail.album.edition_label || detail.album.title}
                          </option>
                          {detail.alternate_editions.map((edition) => (
                            <option key={edition.ref.id} value={edition.ref.id}>
                              {edition.edition_label || `${edition.title} (${edition.track_count ?? '?'})`}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <MusicActionMenuItem onClick={() => {
                      close();
                      setDensity(density === 'comfortable' ? 'compact' : 'comfortable');
                    }}>
                      <List size={13} />
                      {density === 'comfortable' ? dt.densityComfortable : dt.densityCompact}
                    </MusicActionMenuItem>
                  </>
                )}
              </MusicActionMenu>
            </div>

            {/* Track filters */}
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
                className={`music-tier1 h-9 px-3 rounded-full text-xs font-semibold inline-flex items-center justify-center leading-tight gap-1.5 border ${
                  onlyDownloaded
                    ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                    : 'border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                <WifiOff size={12} />
                {dt.onlyDownloaded}
              </button>
            </div>
          </>
        }
      />

      {saveError && <p role="alert" className="px-3 text-sm text-rose-300">{dl.saveFailed}</p>}
      {totalCount > 0 && (
        <div className="px-3 pb-2 flex flex-wrap items-center gap-2 text-sm">
          <p role="status" className="text-[var(--tl-text-secondary,#cbd5e1)]">
            {dl.count.replace('{done}', String(savedCount)).replace('{total}', String(totalCount))}
            {batch?.queued && !batch?.active
              ? ` · ${dl.queuedPosition.replace('{pos}', String(batch.queuePosition || 1))}`
              : batch?.paused && !batch?.active
                ? ` · ${dl.paused}`
                : !batch?.active && ` · ${savedCount === totalCount ? dl.complete : savedCount ? dl.partial : dl.none}`}
          </p>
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
                onClick={() => pauseAlbumDownload(downloadId)}
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
              >
                <Pause size={13} aria-hidden="true" />
                <span>{dl.pause}</span>
              </button>
              <button
                type="button"
                onClick={() => cancelAlbumDownload(downloadId)}
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
              >
                <X size={13} aria-hidden="true" />
                <span>{dl.cancel}</span>
              </button>
            </>
          ) : batch?.paused ? (
            <>
              <button
                type="button"
                onClick={() => resumeAlbumDownload(downloadId)}
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-amber-500/40 bg-amber-500/15 text-amber-200 text-xs font-semibold"
              >
                <Play size={13} aria-hidden="true" />
                <span>{dl.resume}</span>
              </button>
              <button
                type="button"
                onClick={() => cancelAlbumDownload(downloadId)}
                className="music-tier1 min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
              >
                <X size={13} aria-hidden="true" />
                <span>{dl.cancel}</span>
              </button>
            </>
          ) : hasActiveError ? (
            <>
              {downloadCandidates.length > 0 && !offlineOnly && (
                <button
                  type="button"
                  onClick={download}
                  className="music-tier1 min-h-[44px] px-3 rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
                >
                  {dl.retry}
                </button>
              )}
              <button
                type="button"
                aria-label={dl.dismissErrorAria}
                onClick={() => dismissAlbumDownloadError(downloadId)}
                className="music-tier1 min-w-[44px] min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
              >
                <X size={14} aria-hidden="true" />
                <span>{dl.dismissError}</span>
              </button>
            </>
          ) : null}
        </div>
      )}

      {offlineOnly && (
        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{dt.offlineUnavailableTracks}</p>
      )}

      {/* Full-Width Tracklist */}
      <MusicTrackList
        waitingId={pendingPlay.waitingId}
        onPrepareRow={id => readerRef.current?.prepare(id)}
        onVisiblePending={ids => readerRef.current?.setVisible(ids)}
        useCanvasOnTouch
        rows={visibleRows}
        density={density}
        showCover={false}
        activeSongId={currentRecordingId}
        activeExternalId={
          currentEntry?.recording_id
            ? (recordings[currentEntry.recording_id]?.source_ref?.external_id ?? currentEntry.ref?.id ?? null)
            : (currentEntry?.ref?.id ?? null)
        }
        entityAliases={entityAliases}
        isPlaying={isPlaying}
        offlineIds={offlineIds}
        likedIds={likedIds}
        offlineOnlyMode={offlineOnly}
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
        }}
        onPlayRow={startRow}
        onToggleLike={onToggleLikeSong}
        onOpenMenu={onOpenSongMenu}
      />

      {offlineOnly && savedCount === 0 && !albumPagesLoading && (
        <div className="px-4 py-8 text-center flex flex-col items-center gap-3">
          <WifiOff size={32} className="text-[var(--tl-text-secondary,#94a3b8)]" aria-hidden="true" />
          <div className="space-y-1 max-w-sm">
            <p className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {t.library.offlineEmptyTitle}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">
              {t.library.offlineEmptyDesc}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'preferences' })}
            className="music-tier1 min-h-[44px] px-5 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] text-sm font-bold inline-flex items-center justify-center leading-tight"
          >
            {dt.manageAutoDownloads}
          </button>
        </div>
      )}

      {albumPagesLoading && <p role="status" className="text-center text-xs text-[var(--tl-text-secondary)]">{t.loading}</p>}
      {albumPagesError && (
        <div role="alert" className="flex flex-col items-center gap-2 text-xs text-[var(--tl-text-secondary)]">
          <span>{dt.loadMoreFailed}</span>
          <button type="button" onClick={() => { bypassCacheNextRef.current = true; setAlbumReload(value => value + 1); }}
            className="music-tier1 min-h-[44px] px-4 rounded-full inline-flex items-center justify-center border border-[var(--tl-border-strong)]">
            {t.retry}
          </button>
        </div>
      )}

      {/* Batch Offline Confirmation Sheet (§5.5) */}
      <MusicBottomSheet
        open={confirmBatchOpen}
        onClose={() => setConfirmBatchOpen(false)}
        title={dl.action}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        <div className="space-y-4">
          <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
            {dt.offlineEstimateConfirm
              .replace('{mb}', String(estimatedMb))
              .replace('{count}', String(downloadCandidates.length))}
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <button
              type="button"
              onClick={() => {
                setConfirmBatchOpen(false);
                download();
              }}
              className="flex-1 min-h-[44px] rounded-full text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
            >
              {dt.confirmDownload}
            </button>
            <button
              type="button"
              onClick={() => setConfirmBatchOpen(false)}
              className="flex-1 min-h-[44px] rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              {dt.cancel}
            </button>
          </div>
        </div>
      </MusicBottomSheet>

      {/* Batch Offline Removal Confirmation Sheet */}
      <MusicBottomSheet
        open={confirmRemoveOpen}
        onClose={() => { if (!removingDownloads) setConfirmRemoveOpen(false); }}
        title={dl.removeAlbumConfirmTitle}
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
                  onClick={() => setConfirmRemoveOpen(false)}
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
