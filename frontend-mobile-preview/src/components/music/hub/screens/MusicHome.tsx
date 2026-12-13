import { pickArtworkFromCandidates, resolveReleaseCoverCandidates } from '../../../../services/musicCoverArt';
/**
 * Music Home screen (`screen=home`) — Plan 3 §5.1.
 *
 * - Context chips (All · Music · Podcasts + top canonical moods)
 * - Cold-start discardable "Get started in 10 seconds" card (12 genre chips + Import + Local Folder)
 * - Quick Access Shortcuts 4x2 / 2x4 / 1x6 with atmospheric hover-tint glow
 * - Quick Picks 3x4 (desktop) / 85vw snap carousel (mobile)
 * - Composed local-first + remote editorial shelves
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, FolderPlus, Link2, Radio, Sparkles, WifiOff, X } from 'lucide-react';
import { isAlbum, isSong, refKey, type Item, type Shelf, type Song } from '../../../../types/musicCatalog';
import type { ListeningEventRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { composeMusicHome, localSongFromRecording, selectMusicRediscovery, type HomeShortcutCard } from '../../../../services/musicHome';
import {
  getCatalogExplore,
  getCatalogHome,
  getCatalogRadio,
  MusicCatalogApiError,
  searchCatalogAggregated,
} from '../../../../services/musicCatalogApi';
import { getOfflineSongIds } from '../../../../services/musicActions';
import { extractDominantColors } from '../../../../services/colorExtractor';
import { loadRecentListeningEvents } from '../../../../services/musicListeningEvents';
import { rankMusicRecommendations, type R1Candidate } from '../../../../services/musicRecommendations';
import { MusicQuickAccessGrid } from '../parts/MusicQuickAccessGrid';
import { MusicQuickPicksGrid } from '../parts/MusicQuickPicksGrid';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicRecommendationShelf } from '../parts/MusicRecommendationShelf';
import { MusicEditorialPickCard } from '../parts/MusicEditorialPickCard';
import { MusicPlayButton } from '../parts/MusicActionButton';
import { CANONICAL_MOOD_CATALOG } from '../parts/MusicCategoryCardGrid';
import { MusicScreenState } from '../parts/MusicScreenState';
import {
  getChartRankForItem,
  getUnavailableLabelForChartItem,
  isRedundantTrendingShelf,
} from '../parts/MusicTrendingChartsControls';

export interface MusicHomeProps {
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onOpenSong: (song: Song) => void;
  onOpenHomeCollection: (shelf: Shelf) => void;
  onOpenSongMenu: (song: Song) => void;
  onLanAuthRequired?: () => void;
}

export const MusicHome: React.FC<MusicHomeProps> = ({
  isOfflineShell = false,
  onNavigate,
  onPlaySong,
  onOpenSong,
  onOpenHomeCollection,
  onOpenSongMenu,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const playlists = useMusicStore((s) => s.playlists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const entityAliases = useMusicStore((s) => s.entityAliases);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const pinnedItems = useMusicStore((s) => s.pinnedItems);
  const recommendationFeedback = useMusicStore((s) => s.recommendationFeedback);
  const setRecommendationFeedback = useMusicStore((s) => s.setRecommendationFeedback);
  const presavedReleases = useMusicStore((s) => s.presavedReleases);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const chartsMarket = useMusicPreferencesStore((s) => s.chartsMarket || 'BR');
  const explicitFilter = useMusicPreferencesStore((s) => s.explicitFilter);
  const onboardingGenres = useMusicPreferencesStore((s) => s.onboardingGenres);
  const onboardingDismissed = useMusicPreferencesStore((s) => s.onboardingDismissed);
  const setOnboardingGenres = useMusicPreferencesStore((s) => s.setOnboardingGenres);
  const dismissOnboarding = useMusicPreferencesStore((s) => s.dismissOnboarding);

  const [contextChip, setContextChip] = useState<'all' | 'music' | 'podcasts'>('all');
  const [remoteShelves, setRemoteShelves] = useState<Shelf[]>([]);
  const [podcastShelves, setPodcastShelves] = useState<Shelf[]>([]);
  const [personalizedSongs, setPersonalizedSongs] = useState<R1Candidate[]>([]);
  const [partialRemote, setPartialRemote] = useState(false);
  const [homeRetry, setHomeRetry] = useState(0);
  const [homeLoading, setHomeLoading] = useState(false);
  const [hoverTintHex, setHoverTintHex] = useState<string | null>(null);
  const [selectedColdGenres, setSelectedColdGenres] = useState<string[]>(onboardingGenres);
  const [listeningEvents, setListeningEvents] = useState<ListeningEventRecord[]>([]);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void loadRecentListeningEvents().then((events) => {
        if (revision === request) setListeningEvents(events);
      });
    };
    refresh();
    window.addEventListener('imagex:music-listening-event', refresh);
    return () => {
      revision += 1;
      window.removeEventListener('imagex:music-listening-event', refresh);
    };
  }, []);

  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const offlineOnly = isOfflineShell || offlineModeManual;

  useEffect(() => {
    if (offlineOnly || safeModeLocked) {
      setRemoteShelves([]);
      setPodcastShelves([]);
      setPersonalizedSongs([]);
      setPartialRemote(false);
      return;
    }
    const ctrl = new AbortController();
    setHomeLoading(true);
    void (async () => {
      try {
        const res = await getCatalogHome('youtube_music', {
          locale: language,
          market: chartsMarket,
          signal: ctrl.signal,
          bypassCache: homeRetry > 0,
        });
        if (ctrl.signal.aborted) return;
        setRemoteShelves(res.data.items || []);
        setPartialRemote(res.issues.some((issue) => issue.section === 'editorial_remote' && issue.retryable));
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof MusicCatalogApiError && err.isSafeModeBlocked) {
          return;
        }
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setPartialRemote(true);
      } finally {
        if (!ctrl.signal.aborted) setHomeLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [homeRetry, language, chartsMarket, offlineOnly, safeModeLocked, onLanAuthRequired]);

  // Live Podcast Discovery shelves when user picks the Podcasts chip on Home
  useEffect(() => {
    if (offlineOnly || safeModeLocked || contextChip !== 'podcasts' || podcastShelves.length > 0) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await getCatalogExplore('podcast_rss', {
          locale: language,
          market: language === 'pt-BR' ? 'BR' : 'US',
          signal: ctrl.signal,
        });
        setPodcastShelves(res.data.items || []);
      } catch {
        // Ignore transient podcast discovery failures
      }
    })();
    return () => ctrl.abort();
  }, [contextChip, language, offlineOnly, safeModeLocked, podcastShelves.length]);

  const { ytSeedId, seedTitle, seedArtist } = useMemo(() => {
    const recentLike = Object.values(likedTracks).reduce<(typeof likedTracks)[string] | undefined>(
      (latest, like) => !latest || like.liked_at > latest.liked_at ? like : latest,
      undefined,
    );
    const recentSong = listeningHistory.find((entry) => entry.kind === 'song');
    const likedSource = recentLike && recordings[recentLike.recording_id]?.source_ref;
    const historyId = recentSong?.ref?.provider === 'youtube_music' ? recentSong.ref.id : '';
    const likedId = likedSource?.provider === 'youtube' ? likedSource.external_id ?? '' : '';
    const ytSeedId = [likedId, historyId].find((id) => /^[A-Za-z0-9_-]{11}$/.test(id)) ?? '';
    return {
      ytSeedId,
      seedTitle: (ytSeedId && ytSeedId === likedId ? recentLike?.snapshot_title : recentSong?.title) ?? '',
      seedArtist: recentLike?.snapshot_artist || recentSong?.artist_display || '',
    };
  }, [likedTracks, recordings, listeningHistory]);
  const seedGenres = onboardingGenres.slice(0, 2).join(' ');

  useEffect(() => {
    if (offlineOnly || safeModeLocked) {
      setPersonalizedSongs([]);
      return;
    }
    const ctrl = new AbortController();
    void (async () => {
      try {
        const collected: R1Candidate[] = [];
        const addSongs = (songs: Song[], seedLabel?: string) => {
          songs.forEach((song, index) => collected.push({
            id: song.ref.id,
            refKey: refKey(song.ref),
            kind: 'song',
            song,
            artistNames: song.artists.map((artist) => artist.name),
            genres: [],
            releaseId: song.album ? refKey(song.album) : null,
            explicit: song.explicit,
            ...(seedLabel ? {
              seedLabel,
              seedProximityRank: index,
              seedProximityTotal: songs.length,
            } : {
              editorialRankIndex: index,
              editorialTotal: songs.length,
              fromCatalogSearch: true,
            }),
          }));
        };
        if (ytSeedId) {
          const radio = await getCatalogRadio('youtube_music', ytSeedId, {
            locale: language,
            market: language === 'pt-BR' ? 'BR' : 'US',
            signal: ctrl.signal,
          }).catch(() => null);
          if (radio?.data?.items?.length) {
            addSongs(radio.data.items.filter((song) => isSong(song) && song.ref.id !== ytSeedId), seedTitle || undefined);
          }
        }
        if (collected.length < 12) {
          const queries = [...new Set([seedArtist, seedGenres].filter(Boolean))];
          const results = await Promise.all(queries.map(async (q) => {
            const sr = await searchCatalogAggregated(q, 'songs', {
              locale: language,
              market: language === 'pt-BR' ? 'BR' : 'US',
              signal: ctrl.signal,
            }).catch(() => null);
            return (sr?.data?.items || []).filter(isSong).slice(0, 10);
          }));
          for (const songs of results) addSongs(songs);
        }
        if (!ctrl.signal.aborted) setPersonalizedSongs(collected);
      } catch {
        // Keep local + remote home fallback
      }
    })();
    return () => ctrl.abort();
  }, [ytSeedId, seedTitle, seedArtist, seedGenres, language, offlineOnly, safeModeLocked]);

  const composed = useMemo(
    () =>
      composeMusicHome({
        locale: language,
        listeningHistory,
        recordings,
        releases,
        likedTracks,
        playlists,
        offlineIndex,
        savedAlbums: Object.values(savedAlbums),
        pinnedItems,
        remoteShelves: offlineOnly
          ? []
          : remoteShelves.map((shelf) => {
              if (shelf.id !== 'local_releases') return shelf;
              return {
                ...shelf,
                items: shelf.items.map((item) => {
                  if (item.art?.path) return item;
                  const rel = releases[item.ref.id];
                  const savedRec =
                    savedAlbums[`${item.ref.provider}:${item.ref.id}`] ||
                    savedAlbums[`device:${item.ref.id}`];
                  const cands: Array<string | null | undefined> = [];
                  if (rel) {
                    cands.push(
                      ...resolveReleaseCoverCandidates(rel, {
                        savedAlbums,
                        recordings,
                        offlineIndex,
                        listeningHistory,
                      }),
                    );
                  }
                  if (savedRec?.cover_blob_key) cands.push(`idb-cover:${savedRec.cover_blob_key}`);
                  if (savedRec?.art?.path) cands.push(savedRec.art.path);
                  const fallbackArt = pickArtworkFromCandidates(cands.filter((c): c is string => Boolean(c)), rel?.cover_art ?? undefined);
                  return fallbackArt ? { ...item, art: fallbackArt } : item;
                }),
              };
            }),
      }),
    [
      language,
      listeningHistory,
      recordings,
      releases,
      likedTracks,
      playlists,
      offlineIndex,
      savedAlbums,
      pinnedItems,
      remoteShelves,
      offlineOnly,
    ],
  );

  const offlineIds = useMemo(() => getOfflineSongIds(offlineIndex, recordings, entityAliases), [offlineIndex, recordings, entityAliases]);

  const quickPickSongs = useMemo<Song[]>(() => {
    const out: Song[] = [];
    const seenIds = new Set<string>();
    const seenTitleArtist = new Set<string>();
    const pushIfNew = (item: Song) => {
      if (offlineOnly && !offlineIds.has(item.ref.id)) return;
      const key = `${item.title.toLowerCase().replace(/\s*\([^)]*\)\s*/g, '').trim()}::${(item.artists[0]?.name || '').toLowerCase().trim()}`;
      if (seenIds.has(item.ref.id) || seenTitleArtist.has(key)) return;
      seenIds.add(item.ref.id);
      seenTitleArtist.add(key);
      out.push(item);
    };

    // Online: lead with diverse live personalized & trending songs (with real covers!), then blend local picks
    if (!offlineOnly) {
      for (const { song } of personalizedSongs) {
        if (song.art?.path) pushIfNew(song);
        if (out.length >= 6) break;
      }
      for (const shelf of remoteShelves) {
        if (shelf.id.startsWith('local_')) continue;
        for (const item of shelf.items) {
          if (isSong(item) && item.art?.path) pushIfNew(item);
          if (out.length >= 10) break;
        }
        if (out.length >= 10) break;
      }
    }

    for (const shelf of composed.shelves) {
      for (const item of shelf.items) {
        if (!isSong(item)) continue;
        pushIfNew(item);
        if (out.length >= 12) return out;
      }
    }
    return out;
  }, [composed.shelves, personalizedSongs, remoteShelves, offlineOnly, offlineIds]);

  const explicitSongRefs = useMemo(() => {
    const refs = new Set<string>();
    if (explicitFilter !== 'hide_strict') return refs;
    for (const { song } of personalizedSongs) {
      if (song.explicit === true) refs.add(refKey(song.ref));
    }
    for (const shelf of remoteShelves) {
      for (const item of shelf.items) {
        if (isSong(item) && item.explicit === true) refs.add(refKey(item.ref));
      }
    }
    return refs;
  }, [explicitFilter, personalizedSongs, remoteShelves]);

  const rediscoverySongs = useMemo(() => selectMusicRediscovery({
    listeningHistory, likedTracks, recordings, releases, offlineIndex,
  }, {
    feedback: recommendationFeedback, offlineOnly, excludedRefs: explicitSongRefs,
  }), [listeningHistory, likedTracks, recordings, releases, offlineIndex, recommendationFeedback, offlineOnly, explicitSongRefs]);

  const r1Recommendations = useMemo(() => {
    const candidates: R1Candidate[] = [];
    const seenRefs = new Set<string>();
    const listenedIds = new Set<string>();
    for (const entry of listeningHistory) {
      if (entry.kind !== 'song') continue;
      listenedIds.add(entry.entity_key);
      if (entry.recording_id) listenedIds.add(entry.recording_id);
      if (entry.ref) listenedIds.add(refKey(entry.ref));
    }
    for (const like of Object.values(likedTracks)) listenedIds.add(like.recording_id);

    const releasesByRecording = new Map<string, (typeof releases)[string]>();
    for (const release of Object.values(releases)) {
      for (const track of release.tracks) {
        if (!releasesByRecording.has(track.recording_id)) releasesByRecording.set(track.recording_id, release);
      }
    }

    const rankedFeedback = { ...recommendationFeedback };
    const alternateRefs = new Map<string, string>();
    for (const recording of Object.values(recordings)) {
      const source = recording.source_ref;
      if (source?.provider === 'youtube' && source.external_id) {
        alternateRefs.set(refKey({ provider: 'youtube_music', kind: 'song', id: source.external_id }), recording.recording_id);
      }
    }
    for (const alias of Object.values(entityAliases)) alternateRefs.set(alias.ref_key, alias.local_id);

    const addCandidate = (candidate: R1Candidate) => {
      const { song } = candidate;
      const localId = song.ref.provider === 'device' ? song.ref.id : alternateRefs.get(candidate.refKey);
      const identity = localId ? refKey({ provider: 'device', kind: 'song', id: localId }) : candidate.refKey;
      const feedback = [candidate.refKey, candidate.id, identity, localId ?? candidate.id]
        .map((key) => recommendationFeedback[key])
        .filter((entry) => entry !== undefined)
        .sort((a, b) => b.updated_at - a.updated_at)[0];
      if (feedback) rankedFeedback[candidate.refKey] = feedback;
      if (localId && listenedIds.has(localId)) listenedIds.add(candidate.refKey);
      if (seenRefs.has(identity) || explicitSongRefs.has(candidate.refKey) || !song.available || !song.can_stream) return;
      seenRefs.add(identity);
      candidates.push(candidate);
    };

    if (!offlineOnly) {
      // The Home and radio feed supply actual editorial candidates. Search results
      // are used as candidates without treating the search terms as track metadata.
      for (const candidate of personalizedSongs) addCandidate(candidate);
      for (const shelf of remoteShelves) {
        const songs = shelf.items.filter(isSong);
        songs.forEach((song, index) => addCandidate({
          id: song.ref.id,
          refKey: refKey(song.ref),
          kind: 'song',
          song,
          artistNames: song.artists.map((artist) => artist.name),
          genres: [],
          releaseId: song.album ? refKey(song.album) : null,
          explicit: song.explicit,
          editorialRankIndex: index,
          editorialTotal: songs.length,
        }));
      }
    }

    for (const recording of Object.values(recordings)) {
      const offline = offlineIndex[recording.recording_id];
      if (offlineOnly && !offline) continue;
      const release = (offline?.release_id ? releases[offline.release_id] : undefined)
        ?? releasesByRecording.get(recording.recording_id);
      const song = localSongFromRecording(recording, release, offline, { savedAlbums, listeningHistory });
      if (!offline && !recording.track_id && song.ref.provider === 'device') continue;
      addCandidate({
        id: song.ref.id,
        refKey: refKey(song.ref),
        kind: 'song',
        song,
        artistNames: recording.track_artists,
        genres: [],
        releaseId: song.album ? refKey(song.album) : null,
        explicit: song.explicit,
        fromLibrary: true,
      });
    }

    return rankMusicRecommendations(candidates, {
      events: listeningEvents,
      listenedEntityIds: listenedIds,
      feedback: rankedFeedback,
      explicitFilter,
      onboardingGenres,
      limit: 12,
    });
  }, [
    recordings, releases, likedTracks, offlineIndex, savedAlbums, entityAliases, offlineOnly, personalizedSongs,
    remoteShelves, listeningEvents, listeningHistory, recommendationFeedback, explicitFilter, explicitSongRefs, onboardingGenres,
  ]);

  const stationSongs = useMemo(() => r1Recommendations.map(({ candidate }) => candidate.song), [r1Recommendations]);
  const recommendationHasSeed = Boolean(seedArtist || seedGenres || listeningEvents.length);
  const recommendationsTitle = recommendationHasSeed ? t.recommendations.madeForYouTitle : t.recommendations.discoveryTitle;
  const stationTitle = recommendationHasSeed ? t.recommendations.personalStationTitle : t.recommendations.discoveryStationTitle;

  const handleHoverCover = useCallback((coverUrl: string | null) => {
    if (!coverUrl) {
      setHoverTintHex(null);
      return;
    }
    void extractDominantColors(coverUrl)
      .then((colors) => {
        setHoverTintHex(colors && colors.length > 0 ? colors[0] : null);
      })
      .catch(() => setHoverTintHex(null));
  }, []);

  const handleOpenItem = useCallback(
    (item: Item) => {
      const isDevice = item.ref.provider === 'device';
      if (isSong(item)) {
        onOpenSong(item);
      } else if (item.ref.kind === 'album') {
        onNavigate({
          screen: 'album',
          scope: isDevice ? 'device' : 'remote',
          provider: isDevice ? undefined : item.ref.provider,
          id: item.ref.id,
        });
      } else if (item.ref.kind === 'artist') {
        onNavigate({
          screen: 'artist',
          scope: isDevice ? 'device' : 'remote',
          provider: isDevice ? undefined : item.ref.provider,
          id: item.ref.id,
        });
      } else if (item.ref.kind === 'playlist') {
        onNavigate({
          screen: 'playlist',
          scope: isDevice ? 'device' : 'remote',
          provider: isDevice ? undefined : item.ref.provider,
          id: item.ref.id,
        });
      } else if (item.ref.kind === 'mood') {
        onNavigate({
          screen: 'mood',
          provider: item.ref.provider,
          id: item.ref.id,
        });
      } else if (item.ref.kind === 'podcast') {
        onNavigate({ screen: 'podcast', provider: item.ref.provider, id: item.ref.id });
      } else if (item.ref.kind === 'episode') {
        onNavigate({ screen: 'episode', provider: item.ref.provider, id: item.ref.id });
      }
    },
    [onNavigate, onOpenSong],
  );

  const handleOpenShortcut = useCallback(
    (card: HomeShortcutCard) => {
      if (card.kind === 'liked') {
        onNavigate({ screen: 'library', tab: 'liked' });
      } else if (card.kind === 'playlist') {
        onNavigate({ screen: 'playlist', scope: card.scope, provider: card.provider, id: card.entityId });
      } else if (card.kind === 'album') {
        onNavigate({ screen: 'album', scope: card.scope, provider: card.provider, id: card.entityId });
      } else {
        onNavigate({ screen: 'library', tab: 'offline' });
      }
    },
    [onNavigate],
  );

  const visibleShelves = useMemo(() => {
    if (contextChip === 'all') return composed.shelves;
    const shelves = contextChip === 'podcasts' ? [...composed.shelves, ...podcastShelves] : composed.shelves;
    return shelves.map((shelf) => ({
      ...shelf,
      items: shelf.items.filter(({ ref }) =>
        (ref.kind === 'podcast' || ref.kind === 'episode') === (contextChip === 'podcasts')),
    })).filter(({ items }) => items.length > 0);
  }, [composed.shelves, podcastShelves, contextChip]);

  const kindLabelFor = (item: Item): string => {
    if (isAlbum(item)) {
      return dt.kindLabels[item.release_type] || dt.kindLabels.album;
    }
    return dt.kindLabels[item.ref.kind] || '';
  };

  return (
    <div className="music-screen-enter relative space-y-6 pb-4">
      {/* Hover-tint atmospheric wash (GPU-only opacity transition) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -inset-x-6 -top-6 h-52 transition-opacity duration-300 ease-out rounded-t-2xl"
        style={{
          opacity: hoverTintHex ? 0.24 : 0,
          background: hoverTintHex
            ? `radial-gradient(ellipse at top left, ${hoverTintHex} 0%, transparent 72%)`
            : 'none',
        }}
      />

      {/* Context Chips Strip */}
      <div className="relative z-10 flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
        {(
          [
            ['all', dt.chipAll],
            ['music', dt.chipMusic],
            ['podcasts', dt.chipPodcasts],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setContextChip(id)}
            aria-pressed={contextChip === id}
            className={`music-tier1 h-9 min-h-[36px] px-3.5 rounded-full inline-flex items-center justify-center text-xs font-semibold leading-tight whitespace-nowrap border transition-colors ${
              contextChip === id
                ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] border-transparent'
                : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-primary,#f1f5f9)] border-[var(--tl-border,rgba(148,163,184,0.16))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))]'
            }`}
          >
            {label}
          </button>
        ))}

        {CANONICAL_MOOD_CATALOG.slice(0, 5).map((mood) => (
          <button
            key={mood.slug}
            type="button"
            onClick={() => onNavigate({ screen: 'mood', provider: 'youtube_music', id: mood.slug })}
            className="music-tier1 h-9 min-h-[36px] px-3.5 rounded-full inline-flex items-center justify-center text-xs font-medium leading-tight whitespace-nowrap bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-secondary,#cbd5e1)] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:text-[var(--tl-text-primary,#f1f5f9)] transition-colors"
          >
            {language === 'pt-BR' ? mood.labelPt : mood.labelEn}
          </button>
        ))}
      </div>

      {/* Offline / Partial notice */}
      {offlineOnly && (
        <div className="relative z-10 flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs bg-amber-500/[0.12] border border-amber-400/25 text-amber-200">
          <WifiOff size={14} className="shrink-0" />
          <span>{t.states.offlineDesc}</span>
        </div>
      )}

      {!offlineOnly && contextChip !== 'podcasts' && partialRemote && (
        <div role="status" className="relative z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/25 bg-amber-500/[0.12] px-3.5 py-2 text-xs text-amber-200">
          <span>{dt.partialNotice}</span>
          <button
            type="button"
            disabled={homeLoading}
            onClick={() => setHomeRetry((attempt) => attempt + 1)}
            className="music-tier1 h-9 inline-flex items-center justify-center rounded-full border border-amber-400/30 px-3 font-semibold leading-tight disabled:opacity-50"
          >
            {homeLoading ? t.loading : t.retry}
          </button>
        </div>
      )}

      {/* Cold-Start "Get started in 10 seconds" Card (§5.1) */}
      {composed.isColdStart && !onboardingDismissed && (
        <section className="relative z-10 rounded-2xl p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.8))] border border-[var(--tl-accent-border,rgba(56,189,248,0.3))] space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--music-accent-strong)]">
                <Sparkles size={13} />
                {t.screens.homeColdStartTitle}
              </div>
              <p className="text-sm text-[var(--tl-text-secondary,#cbd5e1)]">
                {t.screens.homeColdStartDesc}
              </p>
            </div>
            <button
              type="button"
              onClick={dismissOnboarding}
              aria-label={dt.coldStartDismiss}
              className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <X size={16} />
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {CANONICAL_MOOD_CATALOG.map((mood) => {
              const selected = selectedColdGenres.includes(mood.slug);
              return (
                <button
                  key={mood.slug}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    setSelectedColdGenres((prev) =>
                      prev.includes(mood.slug)
                        ? prev.filter((s) => s !== mood.slug)
                        : [...prev, mood.slug],
                    )
                  }
                  className={`min-h-[36px] px-3 rounded-full text-xs font-semibold border transition-colors ${
                    selected
                      ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] border-transparent'
                      : 'bg-[var(--tl-surface,#111827)] text-[var(--tl-text-primary,#f1f5f9)] border-[var(--tl-border,rgba(148,163,184,0.2))]'
                  }`}
                >
                  {language === 'pt-BR' ? mood.labelPt : mood.labelEn}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setOnboardingGenres(selectedColdGenres);
                dismissOnboarding();
              }}
              className="min-h-[40px] px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]"
            >
              {dt.coldStartDone}
            </button>
            <button
              type="button"
              onClick={() => onNavigate({ screen: 'imports' })}
              className="min-h-[40px] px-4 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
            >
              <Link2 size={14} />
              {dt.coldStartImportLink}
            </button>
            <button
              type="button"
              onClick={() => onNavigate({ screen: 'preferences' })}
              className="hidden md:inline-flex min-h-[40px] px-4 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] items-center gap-1.5"
            >
              <FolderPlus size={14} />
              {dt.coldStartLocalFolder}
            </button>
          </div>
        </section>
      )}

      {/* Quick Access Shortcuts Grid 4x2 / 2x4 / 1x6 */}
      <div className="relative z-10">
        <MusicQuickAccessGrid
          shortcuts={composed.shortcuts}
          playLabel={dt.menu.playNow}
          onOpen={handleOpenShortcut}
          onPlay={handleOpenShortcut}
          onHoverCover={handleHoverCover}
        />
      </div>

      {/* Quick Picks 3x4 / 85vw mobile */}
      {quickPickSongs.length > 0 && contextChip !== 'podcasts' && (
        <div className="relative z-10">
          <MusicQuickPicksGrid
            title={dt.quickPicks}
            eyebrow={dt.quickPicksEyebrow}
            songs={quickPickSongs}
            playAllLabel={dt.playAll}
            moreLabel={t.moreOptions}
            offlineIds={offlineIds}
            onPlaySong={(song, all) => onPlaySong(song, all)}
            onPlayAll={(all) => {
              if (all[0]) onPlaySong(all[0], all);
            }}
            onOpenMenu={onOpenSongMenu}
          />
        </div>
      )}

      {/* Personal Station Banner (R1 — Plan 3 §3.4 & §5.1) */}
      {stationSongs.length > 0 && contextChip !== 'podcasts' && (
        <section className="relative z-10 rounded-2xl p-4 sm:p-5 bg-gradient-to-r from-[var(--tl-accent-soft,rgba(56,189,248,0.18))] via-[var(--tl-surface-elevated,rgba(30,41,59,0.75))] to-[var(--tl-surface,#111827)] border border-[var(--tl-accent-border,rgba(56,189,248,0.35))] flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[var(--music-accent-strong)]">
              <Radio size={12} />
              {t.recommendations.stationBadge}
            </span>
            <h2 className="text-lg font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {stationTitle}
            </h2>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] line-clamp-2">
              {recommendationHasSeed ? t.recommendations.personalStationSubtitle : t.recommendations.personalStationFromCatalog}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenHomeCollection({
              id: 'local_home_station',
              title: stationTitle,
              items: stationSongs,
            })}
            aria-label={stationTitle}
            className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)]"
          />
          <MusicPlayButton
            onClick={() => {
              if (stationSongs[0]) onPlaySong(stationSongs[0], stationSongs);
            }}
            aria-label={t.recommendations.personalStationCta}
            className="z-10 w-12 h-12 shrink-0"
          />
        </section>
      )}

      {/* Made For You (Explainable R1 Recommendation Shelf) */}
      {r1Recommendations.length > 0 && contextChip !== 'podcasts' && (
        <div className="relative z-10">
          <MusicRecommendationShelf
            title={recommendationsTitle}
            eyebrow={t.recommendations.madeForYouEyebrow}
            items={r1Recommendations}
            labels={{
              showLess: t.recommendations.showLess,
              hide: t.recommendations.hide,
              play: dt.menu.playNow,
              showAll: t.showAll,
              reasons: t.recommendations.reasons,
            }}
            onOpenSong={onOpenSong}
            onShowAll={() => onOpenHomeCollection({ id: 'local_home_recommendations', title: recommendationsTitle, items: stationSongs })}
            onPlaySong={onPlaySong}
            onFeedback={(entityKey, action) => void setRecommendationFeedback(entityKey, action)}
          />
        </div>
      )}

      {/* Throwback / Rediscover 3:4 Editorial Pick Cards */}
      {rediscoverySongs.length >= 4 && contextChip !== 'podcasts' && (
        <section className="relative z-10 space-y-3">
          <h2 className="text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {t.recommendations.throwbackTitle}
          </h2>
          <div data-preserve-vertical-wheel="true" className="flex gap-3 overflow-x-auto pb-2 snap-x snap-mandatory no-scrollbar">
            {rediscoverySongs.map((song) => (
              <MusicEditorialPickCard
                key={refKey(song.ref)}
                badge={t.recommendations.throwbackBadge}
                title={song.title}
                subtitle={song.artists.map((artist) => artist.name).join(', ')}
                song={song}
                playLabel={dt.menu.playNow}
                onOpen={() => onOpenSong(song)}
                onPlay={() => onPlaySong(song, rediscoverySongs)}
              />
            ))}
          </div>
        </section>
      )}

      {/* Conditional Pre-save Shelf (only visible when user has active pre-saves, Phase 11 / U7) */}
      {Object.keys(presavedReleases).length > 0 && contextChip !== 'podcasts' && (
        <section className="relative z-10 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
              <CalendarClock size={18} className="text-[var(--music-accent-strong)]" />
              {t.presave.homeShelfTitle}
            </h2>
            <button
              type="button"
              onClick={() => onNavigate({ screen: 'presave' })}
              className="text-xs font-semibold text-[var(--music-accent-strong)] hover:underline"
            >
              {t.showAll}
            </button>
          </div>
          <div data-preserve-vertical-wheel="true" className="flex gap-3 overflow-x-auto pb-1 no-scrollbar">
            {Object.values(presavedReleases).slice(0, 6).map((rel) => (
              <button
                key={rel.release_key}
                type="button"
                onClick={() => onNavigate({ screen: 'presave' })}
                className="min-w-[220px] p-3 rounded-xl bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] hover:border-[var(--tl-accent,#38bdf8)] text-left shrink-0"
              >
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{rel.title}</p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">{rel.artist_display}</p>
                <p className="text-[11px] font-mono text-[var(--music-accent-strong)] mt-1">{rel.release_date}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Composed Shelves */}
      <div className="relative z-10 space-y-6">
        {visibleShelves.map((shelf) => {
          const hasChartRanks = shelf.items.some(
            (item) => isSong(item) && typeof item.chart_rank === 'number' && item.chart_rank > 0,
          );
          const isTrendingShelf = isRedundantTrendingShelf(shelf) || hasChartRanks;
          return (
            <MusicShelf
              key={shelf.id}
              id={shelf.id}
              title={shelf.title}
              eyebrow={shelf.eyebrow}
              items={shelf.items}
              hasMore={shelf.has_more || isTrendingShelf}
              showAllLabel={t.showAll}
              playLabel={dt.menu.playNow}
              radioBadgeLabel={dt.kindLabels.radio}
              showRank={isTrendingShelf}
              rankFor={isTrendingShelf ? getChartRankForItem : undefined}
              unavailableLabelFor={(item) => getUnavailableLabelForChartItem(item, dt.trending)}
              offlineIds={offlineIds}
              kindLabelFor={kindLabelFor}
              onShowAll={(shelfId) => {
                if (isTrendingShelf) {
                  onNavigate({
                    screen: 'collection',
                    provider: 'youtube_music',
                    scope: 'remote',
                    id: 'charts',
                  });
                  return;
                }
                const isBackendShelf = shelf.id === 'local_releases' || !shelf.id.startsWith('local_');
                onNavigate({
                  screen: 'collection',
                  provider: isBackendShelf ? 'youtube_music' : undefined,
                  scope: isBackendShelf ? 'remote' : 'device',
                  id: shelfId,
                });
              }}
              onOpenItem={handleOpenItem}
              onPlayItem={(item) => {
                if (isSong(item)) {
                  if (!item.available) return;
                  const playableSongs = shelf.items.filter(
                    (it): it is Song => isSong(it) && it.available,
                  );
                  onPlaySong(item, playableSongs.length > 0 ? playableSongs : [item]);
                } else {
                  handleOpenItem(item);
                }
              }}
            />
          );
        })}

        {visibleShelves.length === 0 && !composed.isColdStart && (
          <MusicScreenState
            variant="empty"
            title={t.states.emptyTitle}
            description={t.states.emptyDesc}
            actionLabel={t.nav.explore}
            onAction={() => onNavigate({ screen: 'explore' })}
          />
        )}
      </div>
    </div>
  );
};
