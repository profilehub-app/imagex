import { getLikedSongIds, getOfflineSongIds } from '../../../../services/musicActions';
/**
 * Unified Search screen (`screen=search`) — Plan 3 §3.4 & §5.3.
 *
 * - 3-stage mobile search (Discovery -> Typing -> Results) with auto-blur on scroll > 16px
 * - Empty state: Recent searches (IDB) + `MusicCategoryCardGrid` (tilted square covers)
 * - 7 filter chips + "Only in my library" toggle
 * - TopResultBanner (exact unambiguous match) + "Featuring [Artist]" shelf + Mixed List with Type column & inline +/-
 */

import { MusicActionButton, MusicLikeButton, MusicPlayButton } from '../parts/MusicActionButton';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Clock, MoreHorizontal, Plus, Trash2, X } from 'lucide-react';
import {
  isAlbum,
  isArtist,
  isEpisode,
  isPlaylist,
  isPodcast,
  isSong,
  type Filter,
  type Item,
  type SearchItem,
  type Song,
} from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { translations } from '../../../../i18n/translations';
import { MusicCatalogApiError, searchCatalogAggregated } from '../../../../services/musicCatalogApi';
import {
  findReleaseForRecording,
  pickArtworkFromCandidates,
  resolvePlaylistCoverCandidates,
  resolveRecordingCoverCandidates,
  resolveReleaseCoverCandidates,
} from '../../../../services/musicCoverArt';
import { findLyricsMatchSnippet } from '../../../../services/musicLyricsService';
import { MusicSearchBar } from '../MusicSearchBar';
import { MusicCategoryCardGrid } from '../parts/MusicCategoryCardGrid';
import { MusicCoverMosaic } from '../parts/MusicCoverMosaic';
import { MusicEntityCard } from '../parts/MusicEntityCard';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicTrackList, type TrackListRow } from '../parts/MusicTrackList';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicSearchProps {
  route: MusicRouteState;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState, opts?: { replace?: boolean }) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onToggleLikeSong: (song: Song) => void;
  onOpenSongMenu: (song: Song) => void;
  onOpenImportWithLink: (url: string) => void;
  onLanAuthRequired?: () => void;
}

const FILTER_ORDER: Filter[] = ['all', 'songs', 'playlists', 'albums', 'artists', 'podcasts', 'episodes'];

export const MusicSearch: React.FC<MusicSearchProps> = ({
  route,
  isOfflineShell = false,
  onNavigate,
  onPlaySong,
  onToggleLikeSong,
  onOpenSongMenu,
  onOpenImportWithLink,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const market = useEffectiveMusicMarket(language);
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const playlists = useMusicStore((s) => s.playlists);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const recentSearches = useMusicStore((s) => s.recentSearches);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const podcastShows = useMusicStore((s) => s.podcastShows);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const lyricsCache = useMusicStore((s) => s.lyricsCache);
  const currentRecordingId = useMusicStore((s) => s.currentRecordingId);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  const addRecentSearch = useMusicStore((s) => s.addRecentSearch);
  const removeRecentSearch = useMusicStore((s) => s.removeRecentSearch);
  const clearAllRecentSearches = useMusicStore((s) => s.clearAllRecentSearches);
  const toggleFollowArtist = useMusicStore((s) => s.toggleFollowArtist);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const density = useMusicPreferencesStore((s) => s.tracklistDensity);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const [localQuery, setLocalQuery] = useState(route.q || '');
  const [stage, setStage] = useState<'discovery' | 'typing' | 'results'>(
    route.q ? 'results' : 'discovery',
  );
  const [onlyLibrary, setOnlyLibrary] = useState(offlineOnly);
  const [results, setResults] = useState<SearchItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const activeFilter: Filter = (route.filter as Filter) || 'all';

  useEffect(() => {
    setLocalQuery(route.q || '');
    if (route.q) setStage('results');
  }, [route.q]);

  const likedIds = useMemo(() => getLikedSongIds(likedTracks, recordings, entityAliases), [likedTracks, recordings, entityAliases]);
  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, entityAliases), [offlineIndex, recordings, entityAliases]);
  const sampleCovers = useMemo(
    () =>
      Object.values(releases)
        .map((r) =>
          resolveReleaseCoverCandidates(r, {
            savedAlbums,
            recordings,
            offlineIndex,
            listeningHistory,
          })[0],
        )
        .filter((u): u is string => Boolean(u)),
    [releases, savedAlbums, recordings, offlineIndex, listeningHistory],
  );

  // Lyrics snippet map for local cached tracks matching query (`Letra: "…"`, Plan 3 §5.3)
  const lyricsSnippetBySongId = useMemo(() => {
    const q = (route.q || '').trim();
    const map: Record<string, string> = {};
    if (q.length < 3) return map;
    for (const [recId, lc] of Object.entries(lyricsCache)) {
      const snippet = findLyricsMatchSnippet(lc.plain_text, q);
      if (snippet) map[recId] = snippet;
    }
    return map;
  }, [route.q, lyricsCache]);

  // Instant local search across device recordings, releases, artists & playlists
  const localMatches = useMemo<SearchItem[]>(() => {
    const q = (route.q || '').trim().toLowerCase();
    if (!q) return [];
    const out: SearchItem[] = [];
    const seenArtists = new Set<string>();

    if (activeFilter === 'all' || activeFilter === 'songs') {
      for (const rec of Object.values(recordings)) {
        const hay = `${rec.title} ${rec.version_tag || ''} ${rec.track_artists.join(' ')}`.toLowerCase();
        if (hay.includes(q) || Boolean(lyricsSnippetBySongId[rec.recording_id])) {
          const off = offlineIndex[rec.recording_id];
          const rel = findReleaseForRecording(rec.recording_id, releases, off);
          out.push({
            ref: { provider: 'device', kind: 'song', id: rec.recording_id },
            title: rec.title,
            art: pickArtworkFromCandidates(
              resolveRecordingCoverCandidates(rec, {
                release: rel,
                offline: off,
                savedAlbums,
                listeningHistory,
              }),
              rel?.cover_art ?? undefined,
            ),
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
            can_save_offline: !off,
            can_export: Boolean(rec.track_id),
          });
        }
      }
    }

    if (activeFilter === 'all' || activeFilter === 'albums' || activeFilter === 'artists') {
      for (const rel of Object.values(releases)) {
        if (
          (activeFilter === 'all' || activeFilter === 'albums') &&
          (rel.album_title.toLowerCase().includes(q) || rel.album_artist.toLowerCase().includes(q))
        ) {
          out.push({
            ref: { provider: 'device', kind: 'album', id: rel.release_id },
            title: rel.album_title,
            art: pickArtworkFromCandidates(
              resolveReleaseCoverCandidates(rel, {
                savedAlbums,
                recordings,
                offlineIndex,
                listeningHistory,
              }),
              rel.cover_art ?? undefined,
            ),
            artists: [{ name: rel.album_artist, artist: null }],
            release_type: 'album',
            edition_label: rel.edition_label,
            year: rel.release_year,
            track_count: rel.total_tracks ?? rel.tracks.length,
            explicit: null,
          });
        }
        if (
          (activeFilter === 'all' || activeFilter === 'artists') &&
          rel.album_artist.toLowerCase().includes(q) &&
          !seenArtists.has(rel.album_artist.toLowerCase())
        ) {
          seenArtists.add(rel.album_artist.toLowerCase());
          out.push({
            ref: { provider: 'device', kind: 'artist', id: rel.album_artist },
            title: rel.album_artist,
            art: null,
          });
        }
      }
    }

    if (activeFilter === 'all' || activeFilter === 'playlists') {
      for (const pl of playlists) {
        if (pl.name.toLowerCase().includes(q)) {
          out.push({
            ref: { provider: 'device', kind: 'playlist', id: pl.playlist_id },
            title: pl.name,
            art: pickArtworkFromCandidates(
              resolvePlaylistCoverCandidates(pl, {
                recordings,
                releases,
                offlineIndex,
                savedAlbums,
                listeningHistory,
              }),
            ),
            owner_name: language === 'pt-BR' ? 'Você' : 'You',
            track_count: pl.entries.length,
          });
        }
      }
    }

    if (activeFilter === 'all' || activeFilter === 'podcasts') {
      for (const show of Object.values(podcastShows)) {
        const hay = `${show.title} ${show.publisher || ''} ${show.category || ''}`.toLowerCase();
        if (hay.includes(q)) {
          out.push({
            ref: { provider: show.provider, kind: 'podcast', id: show.podcast_id },
            title: show.title,
            art: show.art,
            publisher: show.publisher,
            description: show.description,
            category: show.category,
            language: show.language,
          });
        }
      }
    }

    if (activeFilter === 'all' || activeFilter === 'episodes') {
      for (const ep of Object.values(podcastEpisodes)) {
        const hay = `${ep.title} ${ep.description || ''}`.toLowerCase();
        if (hay.includes(q)) {
          out.push({
            ref: { provider: ep.provider, kind: 'episode', id: ep.episode_id },
            title: ep.title,
            art: ep.art,
            podcast: { provider: ep.provider, kind: 'podcast', id: ep.podcast_id },
            published_at: ep.published_at,
            duration_ms: ep.duration_ms,
            description: ep.description,
            explicit: ep.explicit,
            chapters: ep.chapters,
            can_stream: ep.can_stream,
            can_save_offline: ep.can_save_offline,
          });
        }
      }
    }

    return out;
  }, [route.q, activeFilter, recordings, releases, playlists, offlineIndex, savedAlbums, listeningHistory, podcastShows, podcastEpisodes, lyricsSnippetBySongId, language]);

  // Remote aggregated catalog search with 300ms debounce & AbortController
  useEffect(() => {
    const q = (route.q || '').trim();
    if (!q || onlyLibrary || offlineOnly) {
      setResults([]);
      setNextCursor(null);
      setLoading(false);
      setErrorMsg(null);
      return;
    }

    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await searchCatalogAggregated(q, activeFilter, {
          locale: language,
          market,
          limit: 20,
          signal: ctrl.signal,
        });
        setResults(res.data.items || []);
        setNextCursor(res.data.next_cursor);
        void addRecentSearch(q, activeFilter);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setErrorMsg(t.states.errorDesc);
      } finally {
        setLoading(false);
      }
    }, 300);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [route.q, activeFilter, onlyLibrary, offlineOnly, language, addRecentSearch, onLanAuthRequired, t.states.errorDesc]);

  // Auto-blur input on first vertical scroll > 16px in results (§3.4)
  useEffect(() => {
    const onScroll = () => {
      if (document.activeElement === inputRef.current) {
        inputRef.current?.blur();
      }
    };
    window.addEventListener('wheel', onScroll, { passive: true });
    window.addEventListener('touchmove', onScroll, { passive: true });
    return () => {
      window.removeEventListener('wheel', onScroll);
      window.removeEventListener('touchmove', onScroll);
    };
  }, []);

  const mergedResults = useMemo<SearchItem[]>(() => {
    if (onlyLibrary || offlineOnly) return localMatches;
    const seen = new Set<string>();
    const combined: SearchItem[] = [];
    for (const item of [...results, ...localMatches]) {
      const k = `${item.ref.kind}:${item.title.toLowerCase()}:${item.ref.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      combined.push(item);
    }
    return combined;
  }, [onlyLibrary, offlineOnly, localMatches, results]);

  // TopResultBanner only on exact unambiguous match (§5.3)
  const topResult = useMemo<SearchItem | null>(() => {
    const q = (route.q || '').trim().toLowerCase();
    if (!q || activeFilter !== 'all' || mergedResults.length === 0) return null;
    const exact = mergedResults.filter((item) => item.title.trim().toLowerCase() === q);
    return exact.length === 1 ? exact[0] : null;
  }, [route.q, activeFilter, mergedResults]);

  const featuringArtistShelf = useMemo<Item[]>(() => {
    if (!topResult || !isArtist(topResult)) return [];
    const nameLow = topResult.title.toLowerCase();
    return mergedResults.filter(
      (item) =>
        item !== topResult &&
        ((isAlbum(item) && item.artists.some((a) => a.name.toLowerCase().includes(nameLow))) ||
          (isPlaylist(item) && item.title.toLowerCase().includes(nameLow))),
    );
  }, [topResult, mergedResults]);

  const songRows = useMemo<TrackListRow[]>(() => {
    return mergedResults
      .filter(isSong)
      .map((song, idx) => ({
        entryId: `${song.ref.provider}:${song.ref.id}:${idx}`,
        position: idx + 1,
        song,
      }));
  }, [mergedResults]);

  const handleOpenItem = (item: Item) => {
    const isDev = item.ref.provider === 'device';
    if (isSong(item)) {
      onPlaySong(item);
    } else if (isAlbum(item)) {
      onNavigate({
        screen: 'album',
        scope: isDev ? 'device' : 'remote',
        provider: isDev ? undefined : item.ref.provider,
        id: item.ref.id,
      });
    } else if (isArtist(item)) {
      onNavigate({
        screen: 'artist',
        scope: isDev ? 'device' : 'remote',
        provider: isDev ? undefined : item.ref.provider,
        id: item.ref.id,
      });
    } else if (isPlaylist(item)) {
      onNavigate({
        screen: 'playlist',
        scope: isDev ? 'device' : 'remote',
        provider: isDev ? undefined : item.ref.provider,
        id: item.ref.id,
      });
    } else if (isPodcast(item)) {
      onNavigate({
        screen: 'podcast',
        provider: item.ref.provider,
        id: item.ref.id,
      });
    } else if (isEpisode(item)) {
      onNavigate({
        screen: 'episode',
        provider: item.ref.provider,
        id: item.ref.id,
      });
    }
  };

  const handleLoadMore = async () => {
    const q = (route.q || '').trim();
    if (!nextCursor || !q || loading) return;
    setLoading(true);
    try {
      const res = await searchCatalogAggregated(q, activeFilter, {
        locale: language,
        market,
        cursor: nextCursor,
      });
      setResults((prev) => [...prev, ...(res.data.items || [])]);
      setNextCursor(res.data.next_cursor);
    } catch {
      setNextCursor(null);
    } finally {
      setLoading(false);
    }
  };

  const hasQuery = Boolean((route.q || '').trim());

  return (
    <div className="space-y-5 pb-4">
      {/* Search Bar (Mobile-only 3-stage bar; Desktop uses unified Top Bar search) */}
      <div className="sm:hidden">
        <MusicSearchBar
        query={localQuery}
        stage={stage}
        locale={language}
        placeholder={t.topBar.searchPlaceholder}
        clearLabel={t.topBar.clearSearch}
        backLabel={t.back}
        suggestionsTitle={dt.instantSuggestions}
        linkDetectedTitle={dt.linkDetectedTitle}
        linkDetectedCta={dt.linkDetectedCta}
        inputRef={inputRef}
        onQueryChange={(q) => {
          setLocalQuery(q);
          onNavigate({ ...route, screen: 'search', q: q || undefined }, { replace: true });
        }}
        onStageChange={setStage}
        onSubmit={(q) => {
          void addRecentSearch(q, activeFilter);
          onNavigate({ screen: 'search', q, filter: activeFilter }, { replace: true });
        }}
        onOpenImportWithLink={onOpenImportWithLink}
        />
      </div>

      {/* Empty Search State (Zero remote requests): Recent Searches + Category Cards */}
      {!hasQuery && stage !== 'typing' && (
        <div className="space-y-6">
          {recentSearches.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                  {dt.recentSearches}
                </h2>
                <button
                  type="button"
                  onClick={() => void clearAllRecentSearches()}
                  className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1"
                >
                  <Trash2 size={13} />
                  {dt.clearHistory}
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {recentSearches.map((rs) => (
                  <div
                    key={rs.query_norm}
                    className="inline-flex items-center rounded-full bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] border border-[var(--tl-border,rgba(148,163,184,0.16))] pl-3 pr-1 py-1 gap-1.5"
                  >
                    <Clock size={13} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setLocalQuery(rs.query_raw);
                        setStage('results');
                        onNavigate({ screen: 'search', q: rs.query_raw, filter: rs.filter });
                      }}
                      className="text-xs font-medium text-[var(--tl-text-primary,#f1f5f9)]"
                    >
                      {rs.query_raw}
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeRecentSearch(rs.query_norm)}
                      aria-label={t.close}
                      className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-3">
            <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {dt.browseGenres}
            </h2>
            <MusicCategoryCardGrid
              locale={language}
              sampleCovers={sampleCovers}
              onSelect={(slug) => onNavigate({ screen: 'mood', provider: 'youtube_music', id: slug })}
            />
          </section>
        </div>
      )}

      {/* Results View */}
      {hasQuery && (
        <div className="space-y-5">
          {/* 7 Filter Chips + "Only in my library" toggle */}
          <div className="flex min-w-0 flex-col gap-2 lg:flex-row lg:items-center">
            <div className="min-w-0 flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
              {FILTER_ORDER.map((flt) => {
                const active = activeFilter === flt;
                return (
                  <button
                    key={flt}
                    type="button"
                    onClick={() => onNavigate({ ...route, screen: 'search', filter: flt }, { replace: true })}
                    className={`music-tier1 h-9 px-3.5 rounded-full text-xs font-semibold whitespace-nowrap border border-transparent inline-flex items-center justify-center leading-tight ${
                      active
                        ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                        : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-primary,#f1f5f9)] border-[var(--tl-border,rgba(148,163,184,0.16))]'
                    }`}
                  >
                    {dt.filters[flt]}
                  </button>
                );
              })}

            </div>
            <button
              type="button"
              aria-pressed={onlyLibrary}
              onClick={() => setOnlyLibrary((v) => !v)}
              className={`music-tier1 h-9 self-start shrink-0 inline-flex items-center justify-center leading-tight px-3.5 rounded-full text-xs font-semibold whitespace-nowrap border transition-colors ${
                onlyLibrary
                  ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border-[var(--tl-accent-border,rgba(56,189,248,0.45))]'
                  : 'bg-transparent text-[var(--tl-text-secondary,#94a3b8)] border-[var(--tl-border,rgba(148,163,184,0.2))]'
              }`}
            >
              {dt.onlyInMyLibrary}
            </button>
          </div>

          {loading && mergedResults.length === 0 ? (
            <MusicScreenState variant="loading" title={t.loading} />
          ) : mergedResults.length === 0 ? (
            <MusicScreenState
              variant={errorMsg ? 'error' : 'empty'}
              title={errorMsg ? t.states.errorTitle : dt.emptySearch.replace('{q}', route.q || '')}
              description={errorMsg || t.states.emptyDesc}
            />
          ) : (
            <div className="space-y-6">
              {/* TopResultBanner (§5.3) */}
              {topResult && (
                <section className="space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                    {dt.topResult}
                  </p>
                  <div
                    data-music-wave-host="search-top"
                    className="relative flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.82))] border border-[var(--tl-border,rgba(148,163,184,0.18))]"
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenItem(topResult)}
                      className="relative z-10 flex items-center gap-3.5 min-w-0 flex-1 text-left"
                    >
                      <MusicCoverMosaic
                        covers={topResult.art?.path ? [topResult.art.path] : []}
                        alt={topResult.title}
                        sizeClass="w-14 h-14"
                        roundedClass={isArtist(topResult) ? 'rounded-full' : 'rounded-xl'}
                        iconSize={22}
                      />
                      <div className="min-w-0">
                        <p className="text-base sm:text-lg font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                          {topResult.title}
                        </p>
                        <p className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)]">
                          {dt.kindLabels[topResult.ref.kind]}
                        </p>
                      </div>
                    </button>

                    <div className="relative z-10 flex items-center gap-2 shrink-0">
                      {isArtist(topResult) && (
                        <span className="music-slot-wrap">
                          <MusicActionButton
                            sound="follow"
                            icon={<Plus size={16} />}
                            activeIcon={<Check size={16} />}
                            iconSize={16}
                            aria-pressed={Boolean(savedArtists[`${topResult.ref.provider}:${topResult.ref.id}`])}
                            label={savedArtists[`${topResult.ref.provider}:${topResult.ref.id}`] ? dt.following : dt.follow}
                            onClick={() =>
                              void toggleFollowArtist({
                                artist_key: `${topResult.ref.provider}:${topResult.ref.id}`,
                                ref: topResult.ref,
                                name: topResult.title,
                                art: topResult.art,
                                notify_releases: false,
                                followed_at: Date.now(),
                              })
                            }
                            className="h-11 text-xs font-bold"
                            shellClassName={savedArtists[`${topResult.ref.provider}:${topResult.ref.id}`]
                              ? 'px-3 bg-[var(--tl-accent-soft)] text-[var(--music-accent-strong)]'
                              : 'px-3 border-[var(--tl-border-strong)]'}
                          />
                        </span>
                      )}
                      <span className="music-slot-wrap">
                        <MusicPlayButton
                          onClick={() => handleOpenItem(topResult)}
                          aria-label={dt.menu.playNow}
                          className="w-11 h-11"
                          iconSize={18}
                        />
                      </span>
                    </div>
                  </div>
                </section>
              )}

              {/* "Featuring [Artist]" Carousel */}
              {topResult && isArtist(topResult) && featuringArtistShelf.length > 0 && (
                <MusicShelf
                  id={`featuring-${topResult.ref.id}`}
                  title={dt.featuringArtist.replace('{artist}', topResult.title)}
                  items={featuringArtistShelf}
                  playLabel={dt.menu.playNow}
                  onOpenItem={handleOpenItem}
                />
              )}

              {/* Songs Filter -> Tracklist; All -> Mixed List with Type column; Others -> Responsive Grid */}
              {activeFilter === 'songs' ? (
                <MusicTrackList
                  rows={songRows}
                  density={density}
                  activeSongId={currentRecordingId}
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
                  }}
                  onPlayRow={(row, all) => onPlaySong(row.song, all.map((r) => r.song))}
                  onToggleLike={onToggleLikeSong}
                  onOpenMenu={onOpenSongMenu}
                />
              ) : activeFilter === 'all' ? (
                <div className="space-y-1">
                  {mergedResults.map((item) => {
                    const song = isSong(item);
                    const liked = song && likedIds.has(item.ref.id);
                    const kindText = isAlbum(item)
                      ? dt.kindLabels[item.release_type]
                      : dt.kindLabels[item.ref.kind];
                    const sub = song
                      ? item.artists.map((a) => a.name).join(', ')
                      : isAlbum(item)
                        ? item.artists.map((a) => a.name).join(', ')
                        : isPlaylist(item)
                          ? item.owner_name || ''
                          : '';
                    return (
                      <div
                        key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
                        data-music-wave-host="search-row"
                        className="relative flex items-center gap-3 p-2 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenItem(item)}
                          className="relative z-10 flex items-center gap-3 min-w-0 flex-1 text-left"
                        >
                          <MusicCoverMosaic
                            covers={item.art?.path ? [item.art.path] : []}
                            alt={item.title}
                            sizeClass="w-12 h-12"
                            roundedClass={isArtist(item) ? 'rounded-full' : 'rounded-lg'}
                            iconSize={18}
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                              {song && item.version_tag ? `${item.title} (${item.version_tag})` : item.title}
                            </p>
                            {sub && (
                              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                                {sub}
                              </p>
                            )}
                            {song && lyricsSnippetBySongId[item.ref.id] && (
                              <p className="text-[11px] italic text-[var(--music-accent-strong)] truncate">
                                {t.lyrics.searchMatchPrefix}: &ldquo;{lyricsSnippetBySongId[item.ref.id]}&rdquo;
                              </p>
                            )}
                          </div>
                        </button>

                        {/* Explicit Type Column (§5.3) */}
                        <span className="relative z-10 hidden sm:inline-block px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-secondary,#cbd5e1)] shrink-0">
                          {kindText}
                        </span>

                        {song && (
                          <div className="relative z-10 flex items-center gap-1 shrink-0">
                            <span className="music-slot-wrap">
                              <MusicLikeButton
                                onClick={() => onToggleLikeSong(item)}
                                aria-pressed={liked}
                                aria-label={liked ? dt.menu.unlike : dt.menu.like}
                                className="w-9 h-9"
                                iconSize={14}
                                shellClassName={liked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                              />
                            </span>
                            <span className="music-slot-wrap">
                              <button
                                type="button"
                                onClick={() => onOpenSongMenu(item)}
                                aria-label={t.moreOptions}
                                className="music-tier1 border border-transparent min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
                              >
                                <MoreHorizontal size={16} />
                              </button>
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                  {mergedResults.map((item) => (
                    <MusicEntityCard
                      key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
                      item={item}
                      kindLabel={isAlbum(item) ? dt.kindLabels[item.release_type] : dt.kindLabels[item.ref.kind]}
                      playLabel={dt.menu.playNow}
                      onOpen={handleOpenItem}
                    />
                  ))}
                </div>
              )}

              {nextCursor && !onlyLibrary && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    onClick={handleLoadMore}
                    disabled={loading}
                    className="min-h-[44px] px-6 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)]"
                  >
                    {loading ? t.loading : dt.loadMore}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
