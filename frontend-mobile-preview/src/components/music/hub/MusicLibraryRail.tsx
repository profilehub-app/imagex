/**
 * Desktop Library Rail (`248px` expanded / `72px` compact) for Music Hub (Plan 3 §3.1).
 * Shows Liked Songs, pinned items, folders, all playlists/albums (no artificial 5-item cap),
 * quick filter chips, internal filter, and a discrete Preferences footer link.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Disc3,
  Folder,
  Heart,
  Link2,
  ListMusic,
  Mic2,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Search,
  Settings,
  WifiOff,
} from 'lucide-react';
import type { MusicRouteState } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';
import {
  editionRefFromReleaseId,
  exactEditionCoverCandidates,
  orderEditionCoverUrls,
  resolvePlaylistCoverDisplay,
} from '../../../services/musicCoverArt';
import { useMusicCoverNetworkAllowed, useMusicEditionCover } from '../../../hooks/useMusicEditionCover';
import { MusicCoverMosaic } from './parts/MusicCoverMosaic';

function RailEditionCover({ id, title, covers }: { id: string; title: string; covers: string[] }) {
  const locale = useAppStore(state => state.settings.language);
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!host.current || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  const path = useMusicEditionCover({
    identity: visible ? id : null, edition: editionRefFromReleaseId(id), candidates: covers, locale,
  });
  return (
    <div ref={host} className="w-12 h-12 rounded-lg shrink-0 bg-[var(--tl-surface-elevated)] flex items-center justify-center text-[var(--tl-text-secondary)]">
      {path ? <MusicCoverMosaic covers={[path]} alt={title} sizeClass="w-12 h-12" roundedClass="rounded-lg" iconSize={18} singleCover />
        : <Disc3 size={19} />}
    </div>
  );
}

export interface MusicLibraryRailProps {
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState) => void;
  forceCompact?: boolean;
}

type RailFilter = 'all' | 'playlists' | 'albums' | 'podcasts' | 'offline';

export const MusicLibraryRail: React.FC<MusicLibraryRailProps> = ({
  route,
  onNavigate,
  forceCompact = false,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const railMode = useMusicPreferencesStore((s) => s.railMode);
  const setRailMode = useMusicPreferencesStore((s) => s.setRailMode);
  const isCompact = forceCompact || railMode === 'compact';

  const likedCount = useMusicStore((s) => Object.keys(s.likedTracks).length);
  const playlists = useMusicStore((s) => s.playlists);
  const releases = useMusicStore((s) => s.releases);
  const recordings = useMusicStore((s) => s.recordings);
  const pinnedItems = useMusicStore((s) => s.pinnedItems);
  const playlistFolders = useMusicStore((s) => s.playlistFolders);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const offlineCount = Object.keys(offlineIndex).length;
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const allowCoverNetwork = useMusicCoverNetworkAllowed();
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const podcastSubsCount = useMusicStore((s) => Object.keys(s.podcastSubscriptions).length);
  const podcastEpisodesCount = useMusicStore((s) => Object.keys(s.podcastEpisodes).length);
  const podcastShows = useMusicStore((s) => s.podcastShows);
  const podcastSubscriptions = useMusicStore((s) => s.podcastSubscriptions);

  const [filter, setFilter] = useState<RailFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const chipsScrollRef = useRef<HTMLDivElement | null>(null);
  const [chipsCanScrollLeft, setChipsCanScrollLeft] = useState(false);
  const [chipsCanScrollRight, setChipsCanScrollRight] = useState(false);

  const syncChipsOverflow = useCallback(() => {
    const el = chipsScrollRef.current;
    if (!el) return;
    setChipsCanScrollLeft(el.scrollLeft > 4);
    setChipsCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    if (isCompact) return;
    syncChipsOverflow();
    const el = chipsScrollRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncChipsOverflow);
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [isCompact, syncChipsOverflow, language]);

  useEffect(() => {
    const onFocusRail = () => {
      if (railMode === 'compact' && !forceCompact) {
        setRailMode('expanded');
      }
      setSearchOpen(true);
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    };
    window.addEventListener('imagex:music-focus-rail', onFocusRail);
    return () => window.removeEventListener('imagex:music-focus-rail', onFocusRail);
  }, [railMode, forceCompact, setRailMode]);

  const releaseList = useMemo(() => Object.values(releases), [releases]);
  const q = searchTerm.trim().toLowerCase();

  const filteredPlaylists = useMemo(() => {
    if (filter !== 'all' && filter !== 'playlists' && filter !== 'offline') return [];
    const base =
      filter === 'offline'
        ? playlists.filter((p) => p.entries.some((e) => Boolean(offlineIndex[e.recording_id])))
        : playlists;
    return q ? base.filter((p) => p.name.toLowerCase().includes(q)) : base;
  }, [playlists, filter, offlineIndex, q]);

  const filteredPodcastShows = useMemo(() => {
    if (filter !== 'podcasts') return [];
    const subscribed = Object.values(podcastShows).filter((s) => Boolean(podcastSubscriptions[s.podcast_id]));
    const base = subscribed.length > 0 ? subscribed : Object.values(podcastShows);
    return q ? base.filter((s) => s.title.toLowerCase().includes(q)) : base;
  }, [podcastShows, podcastSubscriptions, filter, q]);

  const filteredReleases = useMemo(() => {
    if (filter !== 'all' && filter !== 'albums') return [];
    return q
      ? releaseList.filter(
          (r) =>
            r.album_title.toLowerCase().includes(q) || r.album_artist.toLowerCase().includes(q),
        )
      : releaseList;
  }, [releaseList, filter, q]);

  return (
    <aside
      className="music-hub-rail"
      data-rail-mode={isCompact ? 'compact' : 'expanded'}
      aria-label={t.rail.yourLibrary}
    >
      {/* Sticky Header */}
      <div className={`${isCompact ? 'px-0 pt-3.5 pb-2.5 justify-center' : 'px-4 pt-4 pb-2.5 justify-between'} flex items-center gap-2 shrink-0`}>
        <button
          type="button"
          onClick={() => setRailMode(isCompact ? 'expanded' : 'compact')}
          aria-label={isCompact ? t.rail.expandRail : t.rail.collapseRail}
          title={isCompact ? t.rail.expandRail : t.rail.collapseRail}
          className={`flex items-center min-w-0 text-[var(--tl-text-primary,#f1f5f9)] hover:text-[var(--music-accent-strong)] transition-colors cursor-pointer ${
            isCompact
              ? 'w-11 h-11 rounded-xl justify-center hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
              : 'gap-2.5'
          }`}
        >
          {isCompact ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}
          {!isCompact && (
            <span className="text-base font-bold truncate tracking-tight">
              {t.rail.yourLibrary}
            </span>
          )}
        </button>

        {!isCompact && (
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'imports' })}
            aria-label={t.rail.createNew}
            title={t.rail.importByLink}
            className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors cursor-pointer"
          >
            <Plus size={18} />
          </button>
        )}
      </div>

      {/* Chips & Internal Filter (expanded only) */}
      {!isCompact && (
        <div className="px-4 pt-1 pb-2.5 space-y-2.5 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {chipsCanScrollLeft && (
              <button
                type="button"
                onClick={() => chipsScrollRef.current?.scrollBy({ left: -120, behavior: 'smooth' })}
                aria-label={t.rail.scrollFiltersLeft}
                className="music-tier1 w-[34px] h-[34px] rounded-full shrink-0 bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center justify-center leading-tight cursor-pointer"
              >
                <ChevronLeft size={14} />
              </button>
            )}
            <div
              ref={chipsScrollRef}
              onScroll={syncChipsOverflow}
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar flex-1 min-w-0"
              style={{
                maskImage:
                  chipsCanScrollLeft && chipsCanScrollRight
                    ? 'linear-gradient(to right, transparent 0%, black 12px, black calc(100% - 14px), transparent 100%)'
                    : chipsCanScrollRight
                      ? 'linear-gradient(to right, black calc(100% - 14px), transparent 100%)'
                      : chipsCanScrollLeft
                        ? 'linear-gradient(to right, transparent 0%, black 12px, black 100%)'
                        : undefined,
                WebkitMaskImage:
                  chipsCanScrollLeft && chipsCanScrollRight
                    ? 'linear-gradient(to right, transparent 0%, black 12px, black calc(100% - 14px), transparent 100%)'
                    : chipsCanScrollRight
                      ? 'linear-gradient(to right, black calc(100% - 14px), transparent 100%)'
                      : chipsCanScrollLeft
                        ? 'linear-gradient(to right, transparent 0%, black 12px, black 100%)'
                        : undefined,
              }}
            >
              {(
                [
                  ['playlists', t.rail.filterPlaylists],
                  ['albums', t.rail.filterAlbums],
                  ['podcasts', t.rail.filterPodcasts],
                  ['offline', t.rail.filterOffline],
                ] as const
              ).map(([key, label]) => {
                const active = filter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilter(active ? 'all' : key)}
                    aria-pressed={active}
                    className={`music-tier1 h-[34px] px-3 rounded-full inline-flex items-center justify-center leading-tight text-[13px] font-medium whitespace-nowrap border shrink-0 ${
                      active
                        ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                        : 'border-transparent bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            {chipsCanScrollRight && (
              <button
                type="button"
                onClick={() => chipsScrollRef.current?.scrollBy({ left: 120, behavior: 'smooth' })}
                aria-label={t.rail.scrollFiltersRight}
                className="music-tier1 w-[34px] h-[34px] rounded-full shrink-0 bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center justify-center leading-tight cursor-pointer"
              >
                <ChevronRight size={14} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {searchOpen ? (
              <input
                ref={searchInputRef}
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder={t.rail.searchLibraryPlaceholder}
                autoFocus
                onBlur={() => {
                  if (!searchTerm) setSearchOpen(false);
                }}
                className="flex-1 min-w-0 h-9 px-3 rounded-lg text-[13px] bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)] focus:outline-none focus:border-[var(--tl-accent,#38bdf8)]"
              />
            ) : (
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                aria-label={t.rail.searchLibraryPlaceholder}
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
              >
                <Search size={16} />
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate({ screen: 'library' })}
              className="music-tier1 h-9 ml-auto shrink-0 inline-flex items-center justify-center leading-tight text-[13px] font-medium text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
            >
              {t.showAll}
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Library Items */}
      <div className={`flex-1 min-h-0 overflow-y-auto py-2 space-y-1.5 ${isCompact ? 'px-0 flex flex-col items-center' : 'px-2.5'}`}>
        {/* Liked Songs (always pinned top) */}
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'library', tab: 'liked' })}
          title={t.rail.likedSongs}
          className={`flex items-center rounded-xl transition-colors text-left ${
            isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
          } ${
            route.screen === 'library' && route.tab === 'liked'
              ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
              : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
          }`}
        >
          <div className="w-12 h-12 rounded-lg shrink-0 bg-gradient-to-br from-brand-500/80 to-purple-600/80 flex items-center justify-center text-white shadow-sm">
            <Heart size={20} fill="currentColor" />
          </div>
          {!isCompact && (
            <div className="min-w-0 flex-1">
              <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                {t.rail.likedSongs}
              </p>
              <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                {t.rail.tracksCount.replace('{count}', String(likedCount))}
              </p>
            </div>
          )}
        </button>

        {/* Your Episodes (pinned below Liked Songs when user follows shows or has episodes, §3.1) */}
        {(podcastSubsCount > 0 || podcastEpisodesCount > 0 || filter === 'podcasts') && (
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'library', tab: 'podcasts' })}
            title={t.podcasts.yourEpisodes}
            className={`flex items-center rounded-xl transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            } ${
              route.screen === 'library' && route.tab === 'podcasts'
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <div className="w-12 h-12 rounded-lg shrink-0 bg-emerald-600/25 border border-emerald-500/35 flex items-center justify-center text-emerald-300">
              <Mic2 size={20} />
            </div>
            {!isCompact && (
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {t.podcasts.yourEpisodes}
                </p>
                <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {t.podcasts.episodesCount.replace('{count}', String(podcastEpisodesCount))}
                </p>
              </div>
            )}
          </button>
        )}

        {/* Offline shortcut when filter === 'offline' or count > 0 */}
        {(offlineCount > 0 || filter === 'offline') && (
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'library', tab: 'offline' })}
            title={t.rail.filterOffline}
            className={`flex items-center rounded-xl transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            } ${
              route.screen === 'library' && route.tab === 'offline'
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <div className="w-12 h-12 rounded-lg shrink-0 bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center text-emerald-300">
              <WifiOff size={20} aria-hidden="true" />
            </div>
            {!isCompact && (
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {t.rail.filterOffline}
                </p>
                <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {t.rail.tracksCount.replace('{count}', String(offlineCount))}
                </p>
              </div>
            )}
          </button>
        )}

        {/* User Pins (up to 4) */}
        {pinnedItems.map((pin) => (
          <button
            key={pin.pin_key}
            type="button"
            onClick={() =>
              onNavigate({
                screen: pin.kind === 'album' ? 'album' : pin.kind === 'artist' ? 'artist' : 'playlist',
                scope: 'device',
                id: pin.entity_id,
              })
            }
            title={pin.title}
            className={`flex items-center rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            }`}
          >
            <div className="w-12 h-12 rounded-lg shrink-0 bg-[var(--tl-surface-elevated,#1e293b)] flex items-center justify-center text-[var(--music-accent-strong)]">
              <Pin size={18} />
            </div>
            {!isCompact && (
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {pin.title}
                </p>
                {pin.subtitle && (
                  <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {pin.subtitle}
                  </p>
                )}
              </div>
            )}
          </button>
        ))}

        {/* Playlist Folders */}
        {playlistFolders.map((folder) => (
          <button
            key={folder.folder_id}
            type="button"
            onClick={() => onNavigate({ screen: 'library', tab: 'playlists', folder: folder.folder_id })}
            title={folder.name}
            className={`flex items-center rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            }`}
          >
            <div className="w-12 h-12 rounded-lg shrink-0 bg-[var(--tl-surface-elevated,#1e293b)] flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)]">
              <Folder size={19} />
            </div>
            {!isCompact && (
              <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                {folder.name}
              </p>
            )}
          </button>
        ))}

        {/* User Playlists */}
        {filteredPodcastShows.map((show) => (
          <button
            key={show.podcast_id}
            type="button"
            onClick={() => onNavigate({ screen: 'podcast', provider: show.provider, id: show.podcast_id })}
            title={show.title}
            className={`flex items-center rounded-xl transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            } ${
              route.screen === 'podcast' && route.id === show.podcast_id
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <div className="w-12 h-12 rounded-lg shrink-0 bg-[var(--tl-surface-elevated,#1e293b)] flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)]">
              <Mic2 size={19} aria-hidden="true" />
            </div>
            {!isCompact && (
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {show.title}
                </p>
                {show.publisher && (
                  <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {show.publisher}
                  </p>
                )}
              </div>
            )}
          </button>
        ))}

        {filteredPlaylists.map((pl) => {
          const plCoverDisplay = resolvePlaylistCoverDisplay(pl, {
            recordings,
            releases,
            offlineIndex,
            savedAlbums,
            listeningHistory,
          });
          return (
            <button
              key={pl.playlist_id}
              type="button"
              onClick={() => onNavigate({ screen: 'playlist', scope: 'device', id: pl.playlist_id })}
              title={pl.name}
              className={`flex items-center rounded-xl transition-colors text-left ${
                isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
              } ${
                route.screen === 'playlist' && route.id === pl.playlist_id
                  ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                  : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
              }`}
            >
              {plCoverDisplay.covers.length > 0 ? (
                <MusicCoverMosaic
                  covers={plCoverDisplay.covers}
                  primaryCoverCount={plCoverDisplay.primaryCoverCount}
                  alt={pl.name}
                  sizeClass="w-12 h-12"
                  roundedClass="rounded-lg"
                  iconSize={18}
                />
              ) : (
                <div className="w-12 h-12 rounded-lg shrink-0 bg-[var(--tl-surface-elevated,#1e293b)] flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)]">
                  <ListMusic size={19} />
                </div>
              )}
              {!isCompact && (
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {pl.name}
                  </p>
                  <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {t.rail.tracksCount.replace('{count}', String(pl.entries.length))}
                  </p>
                </div>
              )}
            </button>
          );
        })}

        {/* Local Releases */}
        {filteredReleases.map((rel) => {
          const relCovers = orderEditionCoverUrls(exactEditionCoverCandidates(editionRefFromReleaseId(rel.release_id), {
            releases,
            savedAlbums,
            offlineIndex,
          }), allowCoverNetwork);
          return (
          <button
            key={rel.release_id}
            type="button"
            onClick={() => onNavigate({ screen: 'album', scope: 'device', id: rel.release_id })}
            title={`${rel.album_title} · ${rel.album_artist}`}
            className={`flex items-center rounded-xl transition-colors text-left ${
              isCompact ? 'w-14 h-14 p-0 justify-center shrink-0' : 'w-full gap-3 p-2'
            } ${
              route.screen === 'album' && route.id === rel.release_id
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <RailEditionCover id={rel.release_id} title={rel.album_title} covers={relCovers} />
            {!isCompact && (
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-snug text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {rel.album_title}
                </p>
                <p className="text-[13px] leading-snug text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {rel.album_artist}
                </p>
              </div>
            )}
          </button>
          );
        })}
      </div>

      {/* Footer: Import & Preferences */}
      <div
        className={`${isCompact ? 'px-0 py-2.5 justify-center' : 'px-2.5 py-2.5 justify-between'} border-t border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center gap-1.5 shrink-0`}
        style={{ paddingBottom: 'max(0.625rem, calc(var(--music-dock-height, 0px) - 5px))' }}
      >
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'imports' })}
          title={t.nav.imports}
          className={`${isCompact ? 'w-11 h-11 px-0' : 'flex-1 min-h-[40px] px-2.5'} rounded-xl flex items-center justify-center gap-2 text-[13px] font-medium text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors`}
        >
          <Link2 size={isCompact ? 18 : 16} />
          {!isCompact && <span>{t.nav.imports}</span>}
        </button>
        {!isCompact && (
          <button
            type="button"
            onClick={() => onNavigate({ screen: 'preferences' })}
            aria-label={t.nav.preferences}
            title={t.nav.preferences}
            className="w-10 h-10 rounded-lg flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
          >
            <Settings size={17} />
          </button>
        )}
      </div>
    </aside>
  );
};
