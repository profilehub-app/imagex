/**
 * Complete "My Music Library" screen (`screen=library`) — Plan 3 §5.6.
 *
 * - Tabs: Liked · Playlists · Albums · Artists · Podcasts · Offline
 * - Instant RAM search (< 50ms), origin chips (All · Created · Collab · Imported · Downloaded)
 * - List <-> 2-col Grid toggle on mobile, up to 4 Pins, Playlist Folders, Batch selection mode
 * - Works 100% offline for liked songs, playlists, saved releases, and offline tracks.
 */

import { MusicPlayButton } from '../parts/MusicActionButton';
import { MusicActionMenu, MusicActionMenuItem } from '../parts/MusicActionMenu';
import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useMemo, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  CheckSquare,
  Disc3,
  Download,
  FolderPlus,
  Heart,
  LayoutGrid,
  Link2,
  List,
  ListMusic,
  Loader2,
  Mic2,
  Pause,
  Pin,
  Play,
  Plus,
  Rss,
  Search,
  Trash2,
  UserRound,
  WifiOff,
  X,
} from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import {
  canDownloadAlbumSong,
  cancelAlbumDownload,
  likedDownloadId,
  pauseAlbumDownload,
  resumeAlbumDownload,
  startLikedDownload,
  useAlbumDownload,
} from '../../../../services/musicAlbumDownload';
import { translations } from '../../../../i18n/translations';
import {
  editionRefFromReleaseId,
  exactEditionCoverCandidates,
  normalizeMusicCoverUrl,
  orderEditionCoverUrls,
  findReleaseForRecording,
  pickArtworkFromCandidates,
  resolvePlaylistCoverDisplay,
  resolveRecordingCoverCandidates,
} from '../../../../services/musicCoverArt';
import { shouldUseDeviceRefForOfflineSong } from '../../../../services/musicPlaybackIdentity';
import { useMusicCoverNetworkAllowed } from '../../../../hooks/useMusicEditionCover';
import { addPodcastFeed, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { MusicCoverMosaic } from '../parts/MusicCoverMosaic';
import { MusicTrackCover } from '../parts/MusicTrackCover';
import { MusicScreenState } from '../parts/MusicScreenState';
import { MusicPlaylistDialog } from '../parts/MusicPlaylistDialog';
import { MusicPlaylistFolderDialog } from '../parts/MusicPlaylistFolderDialog';
import { MusicBottomSheet } from '../parts/MusicBottomSheet';
import { MusicBatchActionBar } from '../parts/MusicBatchActionBar';
import { MusicTrackSwipeRow } from '../parts/MusicTrackSwipeRow';

export interface MusicLibraryProps {
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState, opts?: { replace?: boolean }) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onOpenAddToPlaylist: (recordingIds: string[]) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
}

type LibraryTab = 'liked' | 'playlists' | 'albums' | 'artists' | 'podcasts' | 'offline';
type LibraryOrigin = 'all' | 'created' | 'collab' | 'imported' | 'offline';

export const MusicLibrary: React.FC<MusicLibraryProps> = ({
  route,
  onNavigate,
  onPlaySong,
  onToggleLikeSong,
  onOpenSongMenu,
  onOpenAddToPlaylist,
  onShowUndoToast,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const lt = t.library;
  const dt = t.discovery;

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const playlists = useMusicStore((s) => s.playlists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const isSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const preferredQuality = useMusicPreferencesStore((s) => s.preferredQuality);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const likedBatchId = likedDownloadId();
  const likedBatch = useAlbumDownload(likedBatchId);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const allowCoverNetwork = useMusicCoverNetworkAllowed();
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const playlistFolders = useMusicStore((s) => s.playlistFolders);
  const pinnedItems = useMusicStore((s) => s.pinnedItems);
  const importLinks = useMusicStore((s) => s.importLinks);
  const podcastShows = useMusicStore((s) => s.podcastShows);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const podcastSubscriptions = useMusicStore((s) => s.podcastSubscriptions);
  const podcastProgress = useMusicStore((s) => s.podcastProgress);

  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const createPlaylistFolder = useMusicStore((s) => s.createPlaylistFolder);
  const removePlaylistFolder = useMusicStore((s) => s.removePlaylistFolder);
  const togglePin = useMusicStore((s) => s.togglePin);
  const removeOffline = useMusicStore((s) => s.removeOffline);
  const upsertPodcastShowLocal = useMusicStore((s) => s.upsertPodcastShowLocal);
  const upsertPodcastEpisodesLocal = useMusicStore((s) => s.upsertPodcastEpisodesLocal);
  const togglePodcastSubscription = useMusicStore((s) => s.togglePodcastSubscription);
  const audiobooks = useMusicStore((s) => s.audiobooks);
  const collaborationMeta = useMusicStore((s) => s.collaborationMeta);

  const viewMode = useMusicPreferencesStore((s) => s.libraryViewMode);
  const setViewMode = useMusicPreferencesStore((s) => s.setLibraryViewMode);

  const activeTab: LibraryTab = (route.tab as LibraryTab) || 'playlists';
  const activeOrigin: LibraryOrigin = (route.origin as LibraryOrigin) || 'all';

  const [query, setQuery] = useState('');
  const [newPlaylistOpen, setNewPlaylistOpen] = useState(false);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedRecIds, setSelectedRecIds] = useState<Set<string>>(new Set());
  const [rssFormOpen, setRssFormOpen] = useState(false);
  const [rssUrlInput, setRssUrlInput] = useState('');
  const [rssBusy, setRssBusy] = useState(false);
  const [rssError, setRssError] = useState<string | null>(null);
  const [episodesChip, setEpisodesChip] = useState<'new' | 'in_progress' | 'saved'>('new');
  const [confirmRemoveOffline, setConfirmRemoveOffline] = useState<{ recordingId: string; title: string } | null>(null);

  const q = query.trim().toLowerCase();
  const importedPlaylistIds = useMemo(
    () => new Set(importLinks.map((il) => il.playlist_id)),
    [importLinks],
  );
  const pinnedKeys = useMemo(() => new Set(pinnedItems.map((p) => p.pin_key)), [pinnedItems]);

  const makeSong = (recId: string): Song | null => {
    const rec = recordings[recId];
    if (!rec) return null;
    const off = offlineIndex[recId];
    const rel = findReleaseForRecording(recId, releases, off);
    const artCandidates = resolveRecordingCoverCandidates(rec, {
      release: rel,
      offline: off,
      savedAlbums,
      listeningHistory,
    });
    const art = pickArtworkFromCandidates(artCandidates, rel?.cover_art ?? undefined);
    const ytId =
      rec.source_ref && ['youtube', 'youtube_music'].includes(rec.source_ref.provider) && rec.source_ref.external_id
        ? rec.source_ref.external_id
        : null;
    const useDeviceRef = !ytId || shouldUseDeviceRefForOfflineSong(rec, off, false);
    return {
      ref: useDeviceRef
        ? { provider: 'device', kind: 'song', id: rec.recording_id }
        : { provider: 'youtube_music', kind: 'song', id: ytId },
      title: rec.title,
      art,
      artists: (rec.track_artists.length ? rec.track_artists : ['Unknown Artist']).map((name) => ({
        name,
        artist: null,
      })),
      featuring: rec.featuring_artists.map((name) => ({ name, artist: null })),
      version_tag: rec.version_tag,
      album: rel ? { provider: 'device', kind: 'album', id: rel.release_id } : null,
      duration_ms: rec.duration_ms,
      explicit: null,
      available: true,
      can_stream: true,
      can_save_offline: Boolean((ytId || rec.track_id) && !off),
      can_export: Boolean(rec.track_id),
    };
  };

  const likedRows = useMemo(() => {
    return Object.values(likedTracks)
      .sort((a, b) => b.liked_at - a.liked_at)
      .map((l) => ({ recordingId: l.recording_id, song: makeSong(l.recording_id) }))
      .filter((item): item is { recordingId: string; song: Song } => {
        if (!item.song) return false;
        if (activeOrigin === 'offline' && !offlineIndex[item.recordingId]) return false;
        if (!q) return true;
        return `${item.song.title} ${item.song.artists.map((a) => a.name).join(' ')}`.toLowerCase().includes(q);
      });
  }, [likedTracks, recordings, offlineIndex, releases, savedAlbums, listeningHistory, activeOrigin, q]);

  const likedSongs = useMemo(() => likedRows.map((r) => r.song), [likedRows]);

  const offlineSongs = useMemo(() => {
    return Object.values(offlineIndex)
      .sort((a, b) => b.saved_at - a.saved_at)
      .map((o) => {
        const song = makeSong(o.recording_id);
        const rec = recordings[o.recording_id];
        const rel = findReleaseForRecording(o.recording_id, releases, o);
        const rawCandidates = rec
          ? resolveRecordingCoverCandidates(rec, {
              release: rel,
              offline: o,
              savedAlbums,
              listeningHistory,
            })
          : [];
        const idbFirst = rawCandidates.filter((u) => u.startsWith('idb-cover:'));
        const rest = rawCandidates
          .filter((u) => !u.startsWith('idb-cover:'))
          .map((u) => normalizeMusicCoverUrl(u) ?? u);
        const coverUrls = orderEditionCoverUrls([...idbFirst, ...rest], allowCoverNetwork);
        return { off: o, song, coverUrls };
      })
      .filter((x): x is { off: (typeof offlineIndex)[string]; song: Song; coverUrls: string[] } => {
        if (!x.song) return false;
        if (!q) return true;
        return `${x.song.title} ${x.song.artists.map((a) => a.name).join(' ')}`.toLowerCase().includes(q);
      });
  }, [offlineIndex, recordings, releases, savedAlbums, listeningHistory, allowCoverNetwork, q]);

  const filteredPlaylists = useMemo(() => {
    return playlists.filter((pl) => {
      if (activeOrigin === 'imported' && !importedPlaylistIds.has(pl.playlist_id)) return false;
      if (activeOrigin === 'created' && importedPlaylistIds.has(pl.playlist_id)) return false;
      if (activeOrigin === 'collab') {
        const meta = collaborationMeta[pl.playlist_id];
        const isCollab = Boolean(meta?.enabled);
        if (!isCollab) return false;
      }
      if (activeOrigin === 'offline') {
        const hasAnyOff = pl.entries.some((e) => Boolean(offlineIndex[e.recording_id]));
        if (!hasAnyOff) return false;
      }
      if (!q) return true;
      return pl.name.toLowerCase().includes(q) || pl.description.toLowerCase().includes(q);
    });
  }, [playlists, activeOrigin, importedPlaylistIds, collaborationMeta, offlineIndex, q]);

  const allAlbums = useMemo(() => {
    const out: Array<{ id: string; title: string; artist: string; coverUrls: string[]; scope: 'device' | 'remote'; provider?: string }> = [];
    const seen = new Set<string>();
    for (const rel of Object.values(releases)) {
      seen.add(rel.release_id);
      out.push({
        id: rel.release_id,
        title: rel.album_title,
        artist: rel.album_artist,
        coverUrls: orderEditionCoverUrls(exactEditionCoverCandidates(editionRefFromReleaseId(rel.release_id), {
          releases,
          savedAlbums,
          offlineIndex,
        }), allowCoverNetwork),
        scope: 'device',
      });
    }
    for (const sa of Object.values(savedAlbums)) {
      const id = sa.ref?.id || sa.release_id || sa.album_key;
      const sharedId = sa.ref && `catalog:${sa.ref.provider}:${sa.ref.id}`;
      if (seen.has(id) || (sa.release_id && seen.has(sa.release_id)) || (sharedId && seen.has(sharedId))) continue;
      out.push({
        id,
        title: sa.title,
        artist: sa.artist_display,
        coverUrls: orderEditionCoverUrls(exactEditionCoverCandidates(sa.ref ?? editionRefFromReleaseId(id), {
          savedAlbums: [sa],
          releases,
          offlineIndex,
        }), allowCoverNetwork),
        scope: sa.ref ? 'remote' : 'device',
        provider: sa.ref?.provider,
      });
    }
    return q
      ? out.filter((a) => a.title.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q))
      : out;
  }, [releases, savedAlbums, offlineIndex, allowCoverNetwork, q]);

  const allArtists = useMemo(() => {
    const list = Object.values(savedArtists);
    return q ? list.filter((a) => a.name.toLowerCase().includes(q)) : list;
  }, [savedArtists, q]);

  const followedShows = useMemo(() => {
    const list = Object.values(podcastShows).filter((s) => Boolean(podcastSubscriptions[s.podcast_id]));
    const base = list.length > 0 ? list : Object.values(podcastShows);
    return q
      ? base.filter((s) => `${s.title} ${s.publisher || ''}`.toLowerCase().includes(q))
      : base;
  }, [podcastShows, podcastSubscriptions, q]);

  const yourEpisodesList = useMemo(() => {
    const followedIds = new Set(Object.keys(podcastSubscriptions));
    const list = Object.values(podcastEpisodes)
      .filter((ep) => {
        const prog = podcastProgress[ep.episode_id];
        if (episodesChip === 'saved') return Boolean(ep.offline_blob_key);
        if (episodesChip === 'in_progress') return Boolean(prog && !prog.played && prog.position_ms > 0);
        // 'new': unplayed episodes from followed shows (or any indexed show if no subscription yet)
        if (followedIds.size > 0 && !followedIds.has(ep.podcast_id)) return false;
        return !prog?.played;
      })
      .filter((ep) => (!q ? true : `${ep.title} ${ep.description || ''}`.toLowerCase().includes(q)))
      .sort((a, b) => (b.published_at || '').localeCompare(a.published_at || ''));
    return list;
  }, [podcastEpisodes, podcastSubscriptions, podcastProgress, episodesChip, q]);

  const handleAddRssFeed = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = rssUrlInput.trim();
    if (!cleaned || rssBusy) return;
    setRssBusy(true);
    setRssError(null);
    try {
      const res = await addPodcastFeed(cleaned);
      const p = res.data.show;
      await upsertPodcastShowLocal({
        podcast_id: p.ref.id,
        provider: p.ref.provider,
        title: p.title,
        publisher: p.publisher,
        description: p.description,
        category: p.category,
        language: p.language,
        art: p.art,
        feed_url: cleaned,
        updated_at: Date.now(),
      });
      await upsertPodcastEpisodesLocal(
        res.data.episodes.items.map((ep) => ({
          episode_id: ep.ref.id,
          podcast_id: p.ref.id,
          provider: ep.ref.provider,
          title: ep.title,
          published_at: ep.published_at,
          duration_ms: ep.duration_ms,
          description: ep.description,
          explicit: ep.explicit,
          art: ep.art,
          chapters: ep.chapters,
          can_stream: ep.can_stream,
          can_save_offline: ep.can_save_offline,
          updated_at: Date.now(),
        })),
      );
      if (!podcastSubscriptions[p.ref.id]) {
        await togglePodcastSubscription(p.ref.id, p.ref.provider);
      }
      setRssUrlInput('');
      setRssFormOpen(false);
      onNavigate({ screen: 'podcast', provider: p.ref.provider, id: p.ref.id });
    } catch (err) {
      if (err instanceof MusicCatalogApiError) {
        setRssError(t.podcasts.rssErrorInvalid);
      } else {
        setRssError(t.podcasts.rssErrorInvalid);
      }
    } finally {
      setRssBusy(false);
    }
  };

  const toggleSelectRec = (recId: string) => {
    setSelectedRecIds((prev) => {
      const next = new Set(prev);
      if (next.has(recId)) next.delete(recId);
      else next.add(recId);
      return next;
    });
  };

  const tabs: LibraryTab[] = ['liked', 'playlists', 'albums', 'artists', 'podcasts', 'offline'];
  const origins: LibraryOrigin[] = ['all', 'created', 'collab', 'imported', 'offline'];

  return (
    <div className="space-y-4 pb-8">
      {/* Header + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
          {t.screens.libraryTitle}
        </h1>

        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
            <button
              type="button"
              onClick={() => setNewPlaylistOpen(true)}
              className="music-tier1 min-h-[40px] py-1.5 px-3 sm:px-3.5 rounded-full text-xs font-bold whitespace-nowrap shrink-0 bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5 max-w-full"
            >
              <Plus size={15} className="shrink-0" />
              {lt.newPlaylist}
            </button>
            {activeTab === 'playlists' && (
              <button
                type="button"
                onClick={() => onNavigate({ screen: 'imports' })}
                className="music-tier1 min-h-[40px] py-1.5 px-3 sm:px-3.5 rounded-full text-xs font-bold whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 max-w-full border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
              >
                <Link2 size={15} className="shrink-0" />
                {t.nav.imports}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setViewMode(viewMode === 'list' ? 'grid' : 'list')}
              aria-label={viewMode === 'list' ? lt.viewGrid : lt.viewList}
              className="music-tier1 w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-secondary,#cbd5e1)]"
            >
              {viewMode === 'list' ? <LayoutGrid size={16} /> : <List size={16} />}
            </button>
            <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle} className="w-10 h-10">
              {(close) => (
                <>
                  <MusicActionMenuItem onClick={() => { close(); setFoldersOpen(true); }}>
                    <FolderPlus size={16} /> {lt.foldersTitle}
                  </MusicActionMenuItem>
                  {activeTab === 'liked' && (
                    <MusicActionMenuItem aria-pressed={batchMode} onClick={() => {
                      close();
                      setBatchMode((value) => !value);
                      setSelectedRecIds(new Set());
                    }}>
                      <CheckSquare size={16} /> {lt.selectMultiple}
                    </MusicActionMenuItem>
                  )}
                </>
              )}
            </MusicActionMenu>
          </div>
        </div>
      </div>

      {/* Scrollable Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
        {tabs.map((tab) => {
          const active = activeTab === tab;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => onNavigate({ ...route, screen: 'library', tab }, { replace: true })}
              className={`music-tier1 h-10 px-4 rounded-full text-xs font-bold whitespace-nowrap border inline-flex items-center justify-center leading-tight ${
                active
                  ? 'border-transparent bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                  : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-primary,#f1f5f9)] border-[var(--tl-border,rgba(148,163,184,0.16))]'
              }`}
            >
              {lt.tabs[tab]}
            </button>
          );
        })}
      </div>

      {/* Instant RAM Search + Origin Sub-Chips */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 h-10 px-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.2))] sm:w-64 shrink-0">
          <Search size={14} className="text-[var(--tl-text-secondary,#94a3b8)] shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={lt.searchPlaceholder}
            className="flex-1 min-w-0 bg-transparent text-sm text-[var(--tl-text-primary,#f1f5f9)] placeholder:text-[var(--tl-text-secondary,#94a3b8)] focus:outline-none"
          />
        </div>

        {(activeTab === 'playlists' || activeTab === 'liked') && (
          <div className="flex flex-1 min-w-0 items-center gap-1.5 overflow-x-auto no-scrollbar">
            {(activeTab === 'liked' ? (['all', 'offline'] as LibraryOrigin[]) : origins).map((orig) => (
              <button
                key={orig}
                type="button"
                onClick={() => onNavigate({ ...route, screen: 'library', tab: activeTab, origin: orig }, { replace: true })}
                className={`music-tier1 h-10 px-3 rounded-full text-[11px] inline-flex items-center justify-center leading-tight font-semibold whitespace-nowrap border shrink-0 ${
                  activeOrigin === orig
                    ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                    : 'border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                {lt.origins[orig]}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* TAB: LIKED */}
      {activeTab === 'liked' && (
        likedSongs.length === 0 ? (
          <MusicScreenState variant="empty" title={t.rail.likedSongs} description={t.states.emptyDesc} />
        ) : (() => {
          const offlineRecIds = new Set(Object.keys(offlineIndex));
          const eligibleLiked = likedSongs.filter(
            (song) => canDownloadAlbumSong(song) && !offlineRecIds.has(song.ref.id),
          );
          const batchEntries = Object.values(likedBatch?.states || {});
          const batchDone = batchEntries.filter((st) => st === 'saved').length;
          const batchTotal = batchEntries.length || eligibleLiked.length;
          const batchRunning = Boolean(likedBatch?.active || likedBatch?.queued);
          const batchPaused = Boolean(likedBatch?.paused);
          const showLikedOfflineAction = !isSafeModeLocked && !offlineModeManual && (eligibleLiked.length > 0 || batchRunning || batchPaused);

          return (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {showLikedOfflineAction && !batchRunning && !batchPaused && (
                <button
                  type="button"
                  onClick={() => {
                    if (eligibleLiked.length === 0) return;
                    void startLikedDownload(
                      eligibleLiked,
                      eligibleLiked[0]?.art?.path || null,
                      preferredQuality,
                      { title: t.rail.likedSongs, musicRoute: '#/music-lab?screen=library&tab=liked' },
                    );
                  }}
                  className="cute-press h-10 min-h-[44px] sm:min-h-[40px] px-3.5 rounded-full inline-flex items-center justify-center gap-2 text-xs font-bold border border-[var(--tl-border,rgba(148,163,184,0.2))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.65))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))]"
                >
                  <Download size={14} />
                  <span>{lt.saveLikedOffline}</span>
                </button>
              )}
              <MusicPlayButton
                onClick={() => likedSongs[0] && onPlaySong(likedSongs[0], likedSongs)}
                aria-label={dt.playAll}
                label={dt.playAll}
                className="h-10 min-h-[44px] sm:min-h-[40px] text-xs font-bold"
                shellClassName="px-4"
                iconSize={14}
              />
            </div>

            {(batchRunning || batchPaused) && (
              <div className="rounded-xl px-3.5 py-2.5 border border-[var(--tl-border,rgba(148,163,184,0.18))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  {batchPaused ? (
                    <Pause size={14} className="text-amber-400 shrink-0" />
                  ) : (
                    <Loader2 size={14} className="animate-spin text-[var(--music-accent-strong)] shrink-0" />
                  )}
                  <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {(batchPaused ? lt.likedOfflinePaused : lt.likedOfflineProgress)
                      .replace('{done}', String(batchDone))
                      .replace('{total}', String(batchTotal))}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {batchPaused ? (
                    <button
                      type="button"
                      onClick={() => resumeAlbumDownload(likedBatchId)}
                      className="cute-press h-8 min-h-[44px] sm:min-h-[32px] px-2.5 rounded-lg inline-flex items-center gap-1 font-semibold bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--music-accent-strong)]"
                    >
                      <Play size={12} />
                      <span>{t.player.play}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => pauseAlbumDownload(likedBatchId)}
                      className="cute-press h-8 min-h-[44px] sm:min-h-[32px] px-2.5 rounded-lg inline-flex items-center gap-1 font-semibold bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)]"
                    >
                      <Pause size={12} />
                      <span>{t.player.pause}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => cancelAlbumDownload(likedBatchId)}
                    aria-label={t.close}
                    className="cute-press h-8 w-8 min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] rounded-lg inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-rose-400"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}
            {!batchRunning && !batchPaused && batchTotal > 0 && batchDone > 0 && batchDone === batchTotal && (
              <div className="rounded-xl px-3.5 py-2 border border-emerald-500/25 bg-emerald-500/10 flex items-center gap-2 text-xs text-emerald-300">
                <span className="inline-flex bookmark-boing"><CheckCircle2 size={14} /></span>
                <span>{lt.likedOfflineAllSaved}</span>
              </div>
            )}

            <div className="space-y-1">
              {likedRows.map(({ recordingId, song }) => {
                const selected = selectedRecIds.has(recordingId);
                return (
                  <MusicTrackSwipeRow
                    key={recordingId}
                    disabled={batchMode}
                    leftActionKind="remove"
                    onSwipeRight={() => {
                      useMusicPlayerStore.getState().playNextInQueue({
                        entry_id: `swipe_${recordingId}_${Date.now()}`,
                        kind: 'song',
                        ref: song.ref,
                        recording_id: recordingId,
                        release_id: null,
                        album_ref: song.album || null,
                        title: song.title,
                        version_tag: song.version_tag || null,
                        artist_display: song.artists.map((a) => a.name).join(', '),
                        album_title: null,
                        art: song.art || null,
                        duration_ms: song.duration_ms ?? null,
                        explicit: song.explicit ?? null,
                      });
                      onShowUndoToast?.(lt.swipePlayNext, () => {});
                    }}
                    onSwipeLeft={() => {
                      onToggleLikeSong(song);
                      onShowUndoToast?.(lt.unlikedUndo, () => onToggleLikeSong(song));
                    }}
                  >
                    <div
                      onClick={() => (batchMode ? toggleSelectRec(recordingId) : onPlaySong(song, likedSongs))}
                      className={`flex items-center gap-3 p-2.5 rounded-xl cursor-pointer transition-colors ${
                        selected
                          ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                          : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                      }`}
                    >
                      {batchMode && (
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleSelectRec(recordingId)}
                          onClick={(e) => e.stopPropagation()}
                          className="h-4 w-4 accent-[var(--tl-accent,#38bdf8)]"
                        />
                      )}
                      <MusicTrackCover
                        song={song}
                        sizeClass="w-11 h-11"
                        roundedClass="rounded-lg"
                        iconSize={16}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                          {song.version_tag ? `${song.title} (${song.version_tag})` : song.title}
                        </p>
                        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                          {song.artists.map((a) => a.name).join(', ')}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenSongMenu(song);
                        }}
                        aria-label={t.moreOptions}
                        className="min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-[var(--music-accent-strong)]"
                      >
                        <Heart size={15} fill="currentColor" />
                      </button>
                    </div>
                  </MusicTrackSwipeRow>
                );
              })}
            </div>
          </div>
          );
        })()
      )}

      {/* TAB: PLAYLISTS */}
      {activeTab === 'playlists' && (
        filteredPlaylists.length === 0 ? (
          <MusicScreenState
            variant="empty"
            title={lt.tabs.playlists}
            description={t.states.emptyDesc}
            actionLabel={lt.newPlaylist}
            onAction={() => setNewPlaylistOpen(true)}
            secondaryActionLabel={t.nav.imports}
            onSecondaryAction={() => onNavigate({ screen: 'imports' })}
          />
        ) : (
          <div className={viewMode === 'grid' ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3' : 'space-y-1.5'}>
            {filteredPlaylists.map((pl) => {
              const pinKey = `playlist:${pl.playlist_id}`;
              const isPinned = pinnedKeys.has(pinKey);
              const plCoverDisplay = resolvePlaylistCoverDisplay(pl, {
                recordings,
                releases,
                offlineIndex,
                savedAlbums,
                listeningHistory,
              });
              return (
                <div
                  key={pl.playlist_id}
                  className={`group rounded-2xl border border-[var(--tl-border,rgba(148,163,184,0.14))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors ${
                    viewMode === 'grid' ? 'p-3 flex flex-col gap-2.5' : 'p-2.5 flex items-center gap-3'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onNavigate({ screen: 'playlist', scope: 'device', id: pl.playlist_id })}
                    className={`flex-1 min-w-0 text-left ${viewMode === 'grid' ? 'space-y-2' : 'flex items-center gap-3'}`}
                  >
                    <MusicCoverMosaic
                      covers={plCoverDisplay.covers}
                      primaryCoverCount={plCoverDisplay.primaryCoverCount}
                      alt={pl.name}
                      sizeClass={viewMode === 'grid' ? 'w-full aspect-square' : 'w-12 h-12'}
                      roundedClass="rounded-xl"
                      iconSize={viewMode === 'grid' ? 28 : 18}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                        {pl.name}
                      </p>
                      <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        {t.rail.tracksCount.replace('{count}', String(pl.entries.length))}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void togglePin({
                        pin_key: pinKey,
                        kind: 'playlist',
                        entity_id: pl.playlist_id,
                        title: pl.name,
                        subtitle: t.rail.tracksCount.replace('{count}', String(pl.entries.length)),
                        art: null,
                        cover_blob_key: pl.cover_blob_key,
                        position: pinnedItems.length,
                        pinned_at: Date.now(),
                      }).catch(() => undefined)
                    }
                    aria-label={isPinned ? lt.unpin : lt.pinTop}
                    title={isPinned ? lt.unpin : lt.pinTop}
                    className={`min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center shrink-0 ${
                      isPinned
                        ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))]'
                        : 'text-[var(--tl-text-secondary,#94a3b8)]'
                    }`}
                  >
                    <Pin size={15} />
                  </button>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* TAB: ALBUMS */}
      {activeTab === 'albums' && (
        allAlbums.length === 0 ? (
          <MusicScreenState variant="empty" title={lt.tabs.albums} description={t.states.emptyDesc} />
        ) : (
          <div className={viewMode === 'grid' ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3' : 'space-y-1.5'}>
            {allAlbums.map((alb) => (
              <button
                key={`${alb.scope}:${alb.id}`}
                type="button"
                onClick={() => onNavigate({ screen: 'album', scope: alb.scope, provider: alb.provider, id: alb.id })}
                className={`w-full text-left rounded-2xl border border-[var(--tl-border,rgba(148,163,184,0.14))] bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors ${
                  viewMode === 'grid' ? 'p-3 space-y-2' : 'p-2.5 flex items-center gap-3'
                }`}
              >
                <MusicCoverMosaic
                  covers={alb.coverUrls}
                  alt={alb.title}
                  sizeClass={viewMode === 'grid' ? 'w-full aspect-square' : 'w-12 h-12'}
                  roundedClass="rounded-xl"
                  iconSize={20}
                  singleCover
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {alb.title}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {alb.artist}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )
      )}

      {/* TAB: ARTISTS */}
      {activeTab === 'artists' && (
        allArtists.length === 0 ? (
          <MusicScreenState variant="empty" title={lt.tabs.artists} description={t.states.emptyDesc} />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {allArtists.map((art) => (
              <button
                key={art.artist_key}
                type="button"
                onClick={() =>
                  onNavigate({
                    screen: 'artist',
                    scope: art.ref ? 'remote' : 'device',
                    provider: art.ref?.provider,
                    id: art.ref?.id || art.name,
                  })
                }
                className="p-3 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex flex-col items-center text-center gap-2.5"
              >
                <div className="w-24 h-24 rounded-full overflow-hidden bg-[var(--tl-surface,#111827)] flex items-center justify-center">
                  <MusicSafeImage
                    src={art.art?.path ? art.art.path : null}
                    alt={art.name}
                    className="w-full h-full object-cover"
                    fallback={(
                      <UserRound size={32} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                </div>
                <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate w-full">
                  {art.name}
                </span>
              </button>
            ))}
          </div>
        )
      )}

      {/* TAB: PODCASTS (Phase 7 / F3 / P1 — + Add by RSS & Your Episodes) */}
      {activeTab === 'podcasts' && (
        <div className="space-y-5">
          {/* Top Action Bar: + Add by RSS */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {t.podcasts.yourEpisodes}
            </h2>
            <button
              type="button"
              onClick={() => setRssFormOpen((v) => !v)}
              className="min-h-[40px] px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5 cute-press"
            >
              <Rss size={14} />
              + {t.podcasts.addByRss}
            </button>
          </div>

          {rssFormOpen && (
            <form
              onSubmit={(e) => void handleAddRssFeed(e)}
              className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] border border-[var(--tl-accent-border,rgba(56,189,248,0.4))] space-y-3"
            >
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="url"
                  required
                  value={rssUrlInput}
                  onChange={(e) => setRssUrlInput(e.target.value)}
                  placeholder={t.podcasts.rssInputPlaceholder}
                  className="flex-1 min-h-[44px] px-3.5 rounded-xl text-base bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
                />
                <button
                  type="submit"
                  disabled={rssBusy || !rssUrlInput.trim()}
                  className="min-h-[44px] px-5 rounded-xl text-sm font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  {rssBusy ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                  {rssBusy ? t.podcasts.addingFeed : t.podcasts.addFeedBtn}
                </button>
              </div>
              {rssError && <p className="text-xs text-rose-400">{rssError}</p>}
            </form>
          )}

          {/* Your Episodes: 3 Sub-chips (New / In Progress / Saved) */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
              {(
                [
                  ['new', t.podcasts.filterNew],
                  ['in_progress', t.podcasts.filterInProgress],
                  ['saved', t.podcasts.filterSaved],
                ] as const
              ).map(([chip, label]) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => setEpisodesChip(chip)}
                  className={`min-h-[36px] px-3.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors ${
                    episodesChip === chip
                      ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                      : 'bg-[var(--tl-surface-hover,rgba(148,163,184,0.1))] text-[var(--tl-text-secondary,#94a3b8)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {yourEpisodesList.length === 0 ? (
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] px-1">{t.podcasts.emptyEpisodes}</p>
            ) : (
              <div className="space-y-2">
                {yourEpisodesList.slice(0, 20).map((ep) => {
                  const parentShow = podcastShows[ep.podcast_id];
                  const epArt = ep.art?.path || parentShow?.art?.path;
                  return (
                    <button
                      key={ep.episode_id}
                      type="button"
                      onClick={() =>
                        onNavigate({
                          screen: 'episode',
                          provider: ep.provider,
                          id: ep.episode_id,
                        })
                      }
                      className="w-full p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.28))] flex items-center gap-3 text-left transition-colors"
                    >
                      <div className="w-12 h-12 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                        <MusicSafeImage
                          src={epArt}
                          alt={ep.title}
                          className="w-full h-full object-cover"
                          fallback={(
                            <Mic2 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                          )}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                          {ep.title}
                        </p>
                        <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                          {parentShow?.title || t.discovery.kindLabels.podcast}
                          {ep.offline_blob_key ? ` · ${t.podcasts.savedOffline}` : ''}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Followed / Indexed Shows Grid */}
          <div className="space-y-3 pt-2">
            <h3 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {Object.keys(podcastSubscriptions).length > 0
                ? t.podcasts.followedShowsTitle
                : t.podcasts.catalogShowsTitle}
            </h3>
            {followedShows.length === 0 ? (
              <MusicScreenState variant="empty" title={lt.tabs.podcasts} description={t.podcasts.emptyShows} />
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {followedShows.map((show) => {
                  const artSrc = show.art?.path || null;
                  return (
                    <button
                      key={show.podcast_id}
                      type="button"
                      onClick={() =>
                        onNavigate({
                          screen: 'podcast',
                          provider: show.provider,
                          id: show.podcast_id,
                        })
                      }
                      className="p-3 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))] text-left space-y-2 transition-colors"
                    >
                      <div className="w-full aspect-square rounded-xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                        <MusicSafeImage
                          src={artSrc}
                          alt={show.title}
                          className="w-full h-full object-cover"
                          fallback={(
                            <Mic2 size={32} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                          )}
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                          {show.title}
                        </p>
                        {show.publisher && (
                          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                            {show.publisher}
                          </p>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Conditional Audiobooks Shelf (only shown when user has .m4b books) */}
      {Object.keys(audiobooks).length > 0 && activeTab === 'podcasts' && (
        <section className="space-y-2.5 pt-2">
          <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
            <BookOpen size={14} className="text-amber-300" />
            {t.screens.audiobooksTitle}
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {Object.values(audiobooks).map((book) => (
              <button
                key={book.audiobook_id}
                type="button"
                onClick={() => onNavigate({ screen: 'audiobook', id: book.audiobook_id })}
                className="p-3 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-amber-400/40 flex items-center gap-3 text-left"
              >
                <div className="w-12 h-12 rounded-lg bg-amber-500/15 border border-amber-400/30 flex items-center justify-center text-amber-300 shrink-0">
                  <BookOpen size={20} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{book.title}</p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {book.author || '.m4b'} · {book.chapters.length} {t.audiobooks.chaptersTitle.toLowerCase()}
                  </p>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* TAB: OFFLINE */}
      {activeTab === 'offline' && (
        offlineSongs.length === 0 ? (
          <MusicScreenState variant="empty" title={lt.offlineEmptyTitle} description={lt.offlineEmptyDesc} />
        ) : (
          <div className="space-y-1.5">
            {offlineSongs.map(({ off, song, coverUrls }) => {
              const displayTitle = song.version_tag ? `${song.title} (${song.version_tag})` : song.title;
              return (
                <div
                  key={off.recording_id}
                  className="flex items-center gap-3 p-2.5 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))]"
                >
                  <button
                    type="button"
                    onClick={() => onPlaySong(song, offlineSongs.map((x) => x.song))}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                    <MusicCoverMosaic
                      covers={coverUrls}
                      alt={displayTitle}
                      sizeClass="w-11 h-11"
                      roundedClass="rounded-lg"
                      iconSize={18}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] min-w-0">
                        <span className="truncate">{displayTitle}</span>
                        <WifiOff size={12} className="shrink-0 text-emerald-400" aria-hidden="true" />
                      </p>
                      <p className="text-xs font-mono text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        {song.artists.map((a) => a.name).join(', ')} · {(off.byte_size / (1024 * 1024)).toFixed(1)} MB
                      </p>
                    </div>
                  </button>
                  <MusicActionMenu
                    label={t.moreOptions}
                    closeLabel={t.close}
                    dragHandleLabel={t.sheet.dragHandle}
                    className="w-10 h-10 shrink-0"
                  >
                    {(close) => (
                      <>
                        <MusicActionMenuItem onClick={() => { close(); onPlaySong(song, offlineSongs.map((x) => x.song)); }}>
                          <ListMusic size={15} /> {dt.menu.playNow}
                        </MusicActionMenuItem>
                        <MusicActionMenuItem onClick={() => { close(); onOpenAddToPlaylist([off.recording_id]); }}>
                          <Plus size={15} /> {dt.menu.addToPlaylist}
                        </MusicActionMenuItem>
                        <div className="my-1 border-t border-[var(--tl-border,rgba(148,163,184,0.16))]" />
                        <MusicActionMenuItem
                          className="text-rose-400 hover:bg-rose-500/10"
                          onClick={() => {
                            close();
                            setConfirmRemoveOffline({ recordingId: off.recording_id, title: displayTitle });
                          }}
                        >
                          <Trash2 size={15} /> {dt.menu.removeOffline}
                        </MusicActionMenuItem>
                      </>
                    )}
                  </MusicActionMenu>
                </div>
              );
            })}
          </div>
        )
      )}

      <MusicBottomSheet
        open={Boolean(confirmRemoveOffline)}
        title={lt.removeOfflineConfirmTitle}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
        onClose={() => setConfirmRemoveOffline(null)}
      >
        {confirmRemoveOffline && (
          <div className="space-y-4">
            <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
              {lt.removeOfflineConfirmDesc.replace('{title}', confirmRemoveOffline.title)}
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmRemoveOffline(null)}
                className="music-tier1 h-10 px-4 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-xs font-bold inline-flex items-center justify-center leading-tight"
              >
                {dt.cancel}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = confirmRemoveOffline;
                  setConfirmRemoveOffline(null);
                  void removeOffline(target.recordingId);
                }}
                className="music-tier1 h-10 px-4 rounded-full border border-transparent bg-rose-500 text-white text-xs font-bold inline-flex items-center justify-center leading-tight"
              >
                {dt.menu.removeOffline}
              </button>
            </div>
          </div>
        )}
      </MusicBottomSheet>

      {/* Batch Action Bar */}
      <MusicBatchActionBar
        selectedCount={selectedRecIds.size}
        labels={{
          selectedCount: lt.selectedCount,
          playNext: dt.menu.playNext,
          addToQueue: dt.menu.addToQueue,
          addToPlaylist: dt.menu.addToPlaylist,
          saveOffline: dt.menu.saveOffline,
          remove: lt.removeSelected,
          clear: lt.clearSelection,
        }}
        onAddToPlaylist={() => {
          onOpenAddToPlaylist(Array.from(selectedRecIds));
          setSelectedRecIds(new Set());
          setBatchMode(false);
        }}
        onClear={() => {
          setSelectedRecIds(new Set());
          setBatchMode(false);
        }}
      />

      {/* Dialogs */}
      <MusicPlaylistDialog
        open={newPlaylistOpen}
        playlist={null}
        folders={playlistFolders}
        labels={{
          ...lt,
          cancel: dt.cancel,
          close: t.close,
          dragHandle: t.sheet.dragHandle,
        }}
        onClose={() => setNewPlaylistOpen(false)}
        onSave={async ({ name, description, folderId }) => {
          const created = await createPlaylist(name, description, null, folderId);
          onNavigate({ screen: 'playlist', scope: 'device', id: created.playlist_id });
        }}
      />

      <MusicPlaylistFolderDialog
        open={foldersOpen}
        folders={playlistFolders}
        labels={{
          foldersTitle: lt.foldersTitle,
          newFolderPlaceholder: lt.newFolderPlaceholder,
          addFolder: lt.addFolder,
          close: t.close,
          dragHandle: t.sheet.dragHandle,
        }}
        onClose={() => setFoldersOpen(false)}
        onCreateFolder={createPlaylistFolder}
        onDeleteFolder={removePlaylistFolder}
      />
    </div>
  );
};
