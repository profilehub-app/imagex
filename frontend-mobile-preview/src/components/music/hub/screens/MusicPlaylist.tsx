/**
 * Personal / Imported / Remote Playlist screen (`screen=playlist`) — Plan 3 §5.5 & §5.6.
 *
 * - Full-Width `MusicHero` + sticky compact header
 * - Quick filter, "Downloaded only", "Find duplicates" (opt-in), Edit dialog
 * - Pointer Events drag-and-drop reorder ONLY when `sort === 'custom'` + Alt+ArrowUp/Down keyboard reorder
 * - Automatically skips `pending_match` / `unavailable` entries during continuous playback
 * - 5s Undo toast on remove
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  CopyCheck,
  GripVertical,
  Heart,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Share2,
  Shuffle,
  Trash2,
  Users,
  WifiOff,
} from 'lucide-react';
import type { PlaylistDetail, Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogPlaylist, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { getCoverUrl } from '../../../../services/musicApi';
import { musicPlaylistSync, type PlaylistSyncUiState } from '../../../../services/musicPlaylistSync';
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

export interface MusicPlaylistProps {
  provider?: string;
  scope?: 'remote' | 'device';
  playlistId: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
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
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const lt = t.library;
  const dt = t.discovery;

  const playlists = useMusicStore((s) => s.playlists);
  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const playlistFolders = useMusicStore((s) => s.playlistFolders);
  const importLinks = useMusicStore((s) => s.importLinks);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const upsertRecordingLocal = useMusicStore((s) => s.upsertRecordingLocal);
  const renamePlaylist = useMusicStore((s) => s.renamePlaylist);
  const reorderPlaylist = useMusicStore((s) => s.reorderPlaylist);
  const removeFromPlaylist = useMusicStore((s) => s.removeFromPlaylist);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);
  const deletePlaylist = useMusicStore((s) => s.deletePlaylist);
  const [savingRemotePlaylist, setSavingRemotePlaylist] = useState(false);
  const [savedRemotePlaylistId, setSavedRemotePlaylistId] = useState<string | null>(null);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [syncUi, setSyncUi] = useState<PlaylistSyncUiState>(() => musicPlaylistSync.getState());
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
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

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (actionsMenuRef.current && !actionsMenuRef.current.contains(e.target as Node)) {
        setActionsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActionsMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [actionsMenuOpen]);

  const [remoteDetail, setRemoteDetail] = useState<PlaylistDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [sortMode, setSortMode] = useState<PlaylistSortMode>('custom');
  const [editOpen, setEditOpen] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [dupNotice, setDupNotice] = useState<string | null>(null);

  useEffect(() => {
    if (isPersonal || scope === 'device' || offlineOnly) {
      setRemoteDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const res = await getCatalogPlaylist(provider, playlistId, {
          locale: language,
          market: language === 'pt-BR' ? 'BR' : 'US',
          signal: ctrl.signal,
        });
        setRemoteDetail(res.data);
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setRemoteDetail(null);
      } finally {
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [isPersonal, scope, provider, playlistId, language, offlineOnly, onLanAuthRequired]);

  const likedIds = useMemo(() => new Set(Object.keys(likedTracks)), [likedTracks]);
  const offlineIds = useMemo(() => new Set(Object.keys(offlineIndex)), [offlineIndex]);

  const baseRows = useMemo<TrackListRow[]>(() => {
    if (localPlaylist) {
      return localPlaylist.entries.map((ent, idx) => {
        const rec = recordings[ent.recording_id];
        const rel =
          (ent.release_id ? releases[ent.release_id] : undefined) ||
          Object.values(releases).find((r) =>
            r.tracks.some((tr) => tr.recording_id === ent.recording_id),
          );
        const cover = rel?.cover_art
          ? {
              path: getCoverUrl(rel.cover_art.cover_id),
              role: 'cover' as const,
              width: rel.cover_art.width,
              height: rel.cover_art.height,
            }
          : rec?.cover_url
            ? {
                path: rec.cover_url,
                role: 'cover' as const,
                width: 544,
                height: 544,
              }
            : null;
        const ytId =
          rec?.source_ref?.provider === 'youtube' && rec.source_ref.external_id
            ? rec.source_ref.external_id
            : null;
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
          available: Boolean(rec),
          can_stream: Boolean(rec),
          can_save_offline: Boolean(rec && ytId && !offlineIndex[ent.recording_id]),
          can_export: Boolean(rec?.track_id),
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
      return remoteDetail.entries.items.map((ent) => ({
        entryId: ent.entry_id,
        position: ent.position,
        song: ent.song,
        albumTitle: null,
        addedAt: null,
      }));
    }
    return [];
  }, [localPlaylist, remoteDetail, recordings, releases, offlineIndex]);

  const visibleRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    let list = baseRows.filter((row) => {
      if (onlyDownloaded && !offlineIds.has(row.song.ref.id)) return false;
      if (!q) return true;
      return `${row.song.title} ${row.song.artists.map((a) => a.name).join(' ')} ${row.albumTitle || ''}`
        .toLowerCase()
        .includes(q);
    });
    if (sortMode === 'title') {
      list = [...list].sort((a, b) => a.song.title.localeCompare(b.song.title));
    } else if (sortMode === 'artist') {
      list = [...list].sort((a, b) =>
        (a.song.artists[0]?.name || '').localeCompare(b.song.artists[0]?.name || ''),
      );
    } else if (sortMode === 'album') {
      list = [...list].sort((a, b) => {
        const albumA = (a.albumTitle || '').trim();
        const albumB = (b.albumTitle || '').trim();
        if (!albumA && !albumB) return a.position - b.position;
        if (!albumA) return 1;
        if (!albumB) return -1;
        return albumA.localeCompare(albumB) || a.song.title.localeCompare(b.song.title);
      });
    } else if (sortMode === 'recent') {
      list = [...list].sort((a, b) => {
        const tsA = a.addedAt ?? 0;
        const tsB = b.addedAt ?? 0;
        if (tsA !== tsB) return tsB - tsA;
        return b.position - a.position;
      });
    }
    return list;
  }, [baseRows, filterText, onlyDownloaded, offlineIds, sortMode]);

  const covers = useMemo(() => {
    if (localPlaylist?.cover_url) return [localPlaylist.cover_url];
    if (!localPlaylist && remoteDetail?.playlist.art?.path) return [remoteDetail.playlist.art.path];
    return baseRows.map((r) => r.song.art?.path).filter((u): u is string => Boolean(u)).slice(0, 4);
  }, [localPlaylist, remoteDetail, baseRows]);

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

  // Automatically skip unavailable / pending_match entries during continuous playback (§5.5)
  const playableSongs = visibleRows
    .map((r) => r.song)
    .filter((s) => s.available && (!offlineOnly || offlineIds.has(s.ref.id)));

  const handlePlayAll = () => {
    if (playableSongs[0]) onPlaySong(playableSongs[0], playableSongs);
  };

  const handleShuffle = () => {
    if (!playableSongs.length) return;
    const shuffled = [...playableSongs].sort(() => Math.random() - 0.5);
    onPlaySong(shuffled[0], shuffled);
  };

  const handleFindAndRemoveDuplicates = async () => {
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
    for (const eid of dupEntryIds) {
      await removeFromPlaylist(localPlaylist.playlist_id, eid);
    }
    setDupNotice(lt.duplicatesFound.replace('{count}', String(dupEntryIds.length)));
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
    <div className="space-y-5 pb-6">
      <MusicHero
        eyebrow={dt.kindLabels.playlist}
        title={title}
        subtitle={description || undefined}
        metaLine={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{t.rail.tracksCount.replace('{count}', String(baseRows.length))}</span>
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
        backLabel={t.back}
        onBack={onBack}
        onPlay={handlePlayAll}
        actions={
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handlePlayAll}
                disabled={playableSongs.length === 0}
                aria-label={dt.menu.playNow}
                className="w-13 h-13 sm:w-14 sm:h-14 rounded-full flex items-center justify-center bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shadow-lg disabled:opacity-45"
              >
                <Play size={22} fill="currentColor" className="ml-0.5" />
              </button>
              <button
                type="button"
                onClick={handleShuffle}
                disabled={playableSongs.length === 0}
                aria-label={dt.shuffle}
                className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]"
              >
                <Shuffle size={18} />
              </button>
              {!isPersonal && remoteDetail && (
                <button
                  type="button"
                  disabled={savingRemotePlaylist}
                  onClick={() => {
                    if (savedRemotePlaylistId) {
                      onNavigate({ screen: 'playlist', scope: 'device', id: savedRemotePlaylistId });
                      return;
                    }
                    void (async () => {
                      setSavingRemotePlaylist(true);
                      try {
                        const created = await createPlaylist(
                          remoteDetail.playlist.title,
                          remoteDetail.description || '',
                          remoteDetail.playlist.art?.path ?? null,
                        );
                        for (const row of playableSongs) {
                          const recId = `rec:${row.ref.provider}:${row.ref.id}`;
                          if (!useMusicStore.getState().recordings[recId]) {
                            await upsertRecordingLocal({
                              recording_id: recId,
                              track_id: null,
                              title: row.title,
                              version_tag: row.version_tag,
                              recording_type: 'unknown',
                              track_artists: row.artists.map((a) => a.name),
                              featuring_artists: row.featuring.map((a) => a.name),
                              duration_ms: row.duration_ms,
                              recording_year: null,
                              isrc: null,
                              source_ref:
                                row.ref.provider === 'youtube_music'
                                  ? { provider: 'youtube', external_id: row.ref.id, source_url: null }
                                  : null,
                              cover_url: row.art?.path ?? null,
                              manual_override_fields: [],
                            });
                          }
                          await addToPlaylist(created.playlist_id, recId, row.album?.id ?? null);
                        }
                        setSavedRemotePlaylistId(created.playlist_id);
                      } finally {
                        setSavingRemotePlaylist(false);
                      }
                    })();
                  }}
                  className="min-h-[40px] px-4 rounded-full text-xs font-bold border border-[var(--tl-accent-border,rgba(56,189,248,0.45))] bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] text-[var(--music-accent-strong)] inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savedRemotePlaylistId ? <Check size={14} /> : <BookmarkPlus size={14} />}
                  {savedRemotePlaylistId
                    ? language === 'pt-BR'
                      ? 'Salva na biblioteca'
                      : 'Saved to library'
                    : language === 'pt-BR'
                      ? 'Salvar na biblioteca'
                      : 'Save to library'}
                </button>
              )}
              {isPersonal && localPlaylist && (
                <div ref={actionsMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setActionsMenuOpen((v) => !v)}
                    aria-expanded={actionsMenuOpen}
                    aria-label={t.moreOptions}
                    title={t.moreOptions}
                    className={`min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center border transition-colors ${
                      actionsMenuOpen
                        ? 'border-[var(--tl-accent-border,rgba(56,189,248,0.45))] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--music-accent-strong)]'
                        : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                    }`}
                  >
                    <MoreHorizontal size={18} />
                  </button>

                  {actionsMenuOpen && (
                    <div className="absolute left-0 sm:left-auto sm:right-0 top-12 w-56 rounded-xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] shadow-2xl p-1.5 z-40 text-xs">
                      {linkedImport && !offlineOnly && (
                        <button
                          type="button"
                          disabled={isSyncing}
                          onClick={() => {
                            setActionsMenuOpen(false);
                            void musicPlaylistSync.syncNow(localPlaylist.playlist_id, { force: true });
                          }}
                          className="w-full px-3 py-2.5 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50"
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
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          setEditOpen(true);
                        }}
                        className="w-full px-3 py-2.5 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                      >
                        <Pencil size={14} />
                        <span>{lt.editPlaylist}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          void handleFindAndRemoveDuplicates();
                        }}
                        className="w-full px-3 py-2.5 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                      >
                        <CopyCheck size={14} />
                        <span>{lt.findDuplicates}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          setCollabOpen(true);
                        }}
                        className="w-full px-3 py-2.5 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                      >
                        <Users size={14} className="text-[var(--music-accent-strong)]" />
                        <span>{t.collab.collaborateBtn}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          setShareOpen(true);
                        }}
                        className="w-full px-3 py-2.5 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                      >
                        <Share2 size={14} />
                        <span>{dt.menu.share}</span>
                      </button>
                    </div>
                  )}
                </div>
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
                className={`min-h-[36px] px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 border ${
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
              className="flex items-center gap-2 p-2 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.45))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <span className="text-[var(--tl-text-secondary,#94a3b8)] touch-none" aria-hidden="true">
                <GripVertical size={15} />
              </span>
              <button
                type="button"
                disabled={!row.song.available}
                onClick={() => onPlaySong(row.song, playableSongs)}
                className="flex-1 min-w-0 flex items-center gap-3 text-left disabled:opacity-50"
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
                </div>
              </button>
              <div className="flex items-center gap-1 shrink-0">
                {row.song.duration_ms && row.song.duration_ms > 0 ? (
                  <span className="hidden sm:inline text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] mr-1">
                    {`${Math.floor(row.song.duration_ms / 60000)}:${String(Math.floor((row.song.duration_ms % 60000) / 1000)).padStart(2, '0')}`}
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => onToggleLikeSong(row.song)}
                  aria-label={likedIds.has(localPlaylist!.entries[idx]?.recording_id || row.song.ref.id) ? dt.menu.unlike : dt.menu.like}
                  className={`w-8 h-8 rounded-full flex items-center justify-center ${
                    likedIds.has(localPlaylist!.entries[idx]?.recording_id || row.song.ref.id)
                      ? 'text-rose-400'
                      : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                  }`}
                >
                  <Heart
                    size={14}
                    fill={likedIds.has(localPlaylist!.entries[idx]?.recording_id || row.song.ref.id) ? 'currentColor' : 'none'}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => onOpenSongMenu(row.song)}
                  aria-label={t.moreOptions}
                  title={t.moreOptions}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                >
                  <MoreHorizontal size={15} />
                </button>
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => void reorderPlaylist(localPlaylist!.playlist_id, idx, idx - 1)}
                  aria-label={lt.moveUp}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] disabled:opacity-30"
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  disabled={idx === visibleRows.length - 1}
                  onClick={() => void reorderPlaylist(localPlaylist!.playlist_id, idx, idx + 1)}
                  aria-label={lt.moveDown}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] disabled:opacity-30"
                >
                  <ArrowDown size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const removedEntry = localPlaylist!.entries[idx];
                    void removeFromPlaylist(localPlaylist!.playlist_id, row.entryId);
                    if (removedEntry) {
                      onShowUndoToast?.(lt.removedUndo, () => {
                        void addToPlaylist(
                          localPlaylist!.playlist_id,
                          removedEntry.recording_id,
                          removedEntry.release_id,
                        );
                      });
                    }
                  }}
                  aria-label={lt.removeSelected}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-rose-400 hover:bg-rose-500/10"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <MusicTrackList
          rows={visibleRows}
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
          }}
          onPlayRow={(row) => onPlaySong(row.song, playableSongs)}
          onToggleLike={onToggleLikeSong}
          onOpenMenu={onOpenSongMenu}
        />
      )}

      {localPlaylist && (
        <MusicPlaylistDialog
          open={editOpen}
          playlist={localPlaylist}
          folders={playlistFolders}
          labels={{
            ...lt,
            cancel: dt.cancel,
            close: t.close,
            dragHandle: t.sheet.dragHandle,
          }}
          onClose={() => setEditOpen(false)}
          onSave={async ({ name, description }) => {
            await renamePlaylist(localPlaylist.playlist_id, name, description);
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
    </div>
  );
};
