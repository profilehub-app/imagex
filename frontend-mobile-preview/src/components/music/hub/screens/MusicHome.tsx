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
import type { ListeningEventRecord, MusicPlaylistEntryV2, MusicRouteState } from '../../../../types/musicHub';
import type { MusicPlaylistEntry } from '../../../../types/musicLab';
import { useAppStore } from '../../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../../hooks/useMusicRegionProfile';
import { useBrowserOnline } from '../../../../hooks/useBrowserOnline';
import { translations } from '../../../../i18n/translations';
import { composeMusicHome, selectMusicRediscovery, type HomeShortcutCard } from '../../../../services/musicHome';
import {
  getCatalogExplore,
  getCatalogHome,
  getCatalogRadio,
  MusicCatalogApiError,
  readCatalogHomeSnapshot,
  searchCatalogAggregated,
} from '../../../../services/musicCatalogApi';
import { getOfflineSongIds } from '../../../../services/musicActions';
import { extractDominantColors } from '../../../../services/colorExtractor';
import { loadRecentListeningEvents } from '../../../../services/musicListeningEvents';
import {
  buildTasteAffinity,
  normalizeRecommendationTrackKey,
  rankMusicRecommendations,
} from '../../../../services/musicRecommendations';
import {
  buildTasteProfileV2,
  composeDynamicMixes,
  composeTodaysHitsShelf,
  extractTimeOfDayContext,
  inferGenresFromText,
  isPlayableAudioSong,
  pickAntiBubbleExplorationGenre,
  type R2Candidate,
} from '../../../../services/musicRecommendationEngineV2';
import { localDateKey, rotateShelfItemsDaily } from '../../../../services/musicMarket';
import { useMusicRegionProfile } from '../../../../hooks/useMusicRegionProfile';
import { prefetchSessionCoverUrls } from '../../../../services/musicCoverBlobCache';
import {
  isHomePersonalizedFresh,
  isHomeRemoteFresh,
  readHomeSessionCache,
  writeHomePersonalizedCache,
  writeHomePodcastCache,
  writeHomeRemoteCache,
} from '../../../../services/musicHomeSessionCache';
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
  isActive?: boolean;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onOpenSong: (song: Song) => void;
  onOpenHomeCollection: (shelf: Shelf) => void;
  onOpenSongMenu: (song: Song) => void;
  onLanAuthRequired?: () => void;
}

export const MusicHome: React.FC<MusicHomeProps> = ({
  isActive = true,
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
  const regionProfile = useMusicRegionProfile(language, dt.trending.markets);
  const resolvedMarket = regionProfile.market;
  const dateKey = localDateKey();
  const timeContext = extractTimeOfDayContext();
  const explicitFilter = useMusicPreferencesStore((s) => s.explicitFilter);
  const onboardingGenres = useMusicPreferencesStore((s) => s.onboardingGenres);
  const onboardingDismissed = useMusicPreferencesStore((s) => s.onboardingDismissed);
  const setOnboardingGenres = useMusicPreferencesStore((s) => s.setOnboardingGenres);
  const dismissOnboarding = useMusicPreferencesStore((s) => s.dismissOnboarding);

  const initialSessionSnap = readHomeSessionCache(language, resolvedMarket);
  const [contextChip, setContextChip] = useState<'all' | 'music' | 'podcasts'>('all');
  const [remoteShelves, setRemoteShelves] = useState<Shelf[]>(() => initialSessionSnap?.remoteShelves ?? []);
  const [podcastShelves, setPodcastShelves] = useState<Shelf[]>(() => initialSessionSnap?.podcastShelves ?? []);
  const [personalizedSongs, setPersonalizedSongs] = useState<R2Candidate[]>(
    () => initialSessionSnap?.personalizedSongs ?? [],
  );
  const [partialRemote, setPartialRemote] = useState(() => initialSessionSnap?.partialRemote ?? false);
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
    const onPullRefresh = (e: Event) => {
      setHomeRetry((n) => n + 1);
      const done = (e as CustomEvent<{ done?: () => void }>).detail?.done;
      if (typeof done === 'function') window.setTimeout(done, 450);
    };
    window.addEventListener('imagex:music-pull-refresh', onPullRefresh);
    return () => {
      revision += 1;
      window.removeEventListener('imagex:music-listening-event', refresh);
      window.removeEventListener('imagex:music-pull-refresh', onPullRefresh);
    };
  }, []);

  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const isBrowserOnline = useBrowserOnline();
  const offlineOnly = isOfflineShell || offlineModeManual || !isBrowserOnline;

  const prefetchShelfCovers = useCallback((shelves: readonly Shelf[]) => {
    const urls: Array<string | null | undefined> = [];
    for (const shelf of shelves.slice(0, 4)) {
      for (const item of shelf.items.slice(0, 10)) {
        if (item.art?.path) urls.push(item.art.path);
      }
    }
    prefetchSessionCoverUrls(urls, 6);
  }, []);

  useEffect(() => {
    if (offlineOnly || safeModeLocked) {
      setRemoteShelves([]);
      setPodcastShelves([]);
      setPersonalizedSongs([]);
      setPartialRemote(false);
      return;
    }
    const cached = readHomeSessionCache(language, resolvedMarket);
    if (cached && cached.remoteShelves.length > 0) {
      setRemoteShelves(cached.remoteShelves);
      setPartialRemote(cached.partialRemote);
      if (cached.podcastShelves.length > 0) setPodcastShelves(cached.podcastShelves);
      if (cached.personalizedSongs.length > 0) setPersonalizedSongs(cached.personalizedSongs);
      if (homeRetry === 0 && isHomeRemoteFresh(cached)) {
        return;
      }
    }
    if (!isActive && homeRetry === 0) return;

    const ctrl = new AbortController();
    setHomeLoading(true);
    void (async () => {
      if (!cached?.remoteShelves.length && homeRetry === 0) {
        const idbSnap = await readCatalogHomeSnapshot('youtube_music', {
          locale: language,
          market: resolvedMarket,
        }).catch(() => null);
        if (!ctrl.signal.aborted && idbSnap?.data?.items?.length) {
          setRemoteShelves(idbSnap.data.items);
          prefetchShelfCovers(idbSnap.data.items);
        }
      }
      try {
        const res = await getCatalogHome('youtube_music', {
          locale: language,
          market: resolvedMarket,
          signal: ctrl.signal,
          bypassCache: homeRetry > 0,
        });
        if (ctrl.signal.aborted) return;
        const items = res.data.items || [];
        const isPartial = res.issues.some((issue) => issue.section === 'editorial_remote' && issue.retryable);
        setPartialRemote(isPartial);
        if (isPartial && res.freshness === 'stale' && items.length === 0) {
          return;
        }
        if (isPartial) {
          setRemoteShelves((prev) => (prev.length > 0 && items.length < prev.length ? prev : items));
          if (items.length > 0) prefetchShelfCovers(items);
          return;
        }
        setRemoteShelves(items);
        writeHomeRemoteCache(language, resolvedMarket, items, isPartial);
        prefetchShelfCovers(items);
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
  }, [
    homeRetry,
    isActive,
    language,
    resolvedMarket,
    offlineOnly,
    safeModeLocked,
    onLanAuthRequired,
    prefetchShelfCovers,
  ]);

  // Live Podcast Discovery shelves when user picks the Podcasts chip on Home
  useEffect(() => {
    if (offlineOnly || safeModeLocked || contextChip !== 'podcasts' || podcastShelves.length > 0) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await getCatalogExplore('podcast_rss', {
          locale: language,
          market: resolvedMarket,
          signal: ctrl.signal,
        });
        const items = res.data.items || [];
        setPodcastShelves(items);
        writeHomePodcastCache(language, resolvedMarket, items);
      } catch {
        // Ignore transient podcast discovery failures
      }
    })();
    return () => ctrl.abort();
  }, [contextChip, language, resolvedMarket, offlineOnly, safeModeLocked, podcastShelves.length]);

  const { knownTrackIds, knownTrackFingerprints } = useMemo(() => {
    const ids = new Set<string>();
    const fingerprints = new Set<string>();
    const addFingerprint = (title?: string | null, artist?: string | null) => {
      const fp = normalizeRecommendationTrackKey(title || '', artist || '');
      if (fp) fingerprints.add(fp);
    };

    for (const entry of listeningHistory) {
      if (entry.kind !== 'song') continue;
      if (entry.entity_key) ids.add(entry.entity_key);
      if (entry.recording_id) ids.add(entry.recording_id);
      if (entry.ref) {
        ids.add(entry.ref.id);
        ids.add(refKey(entry.ref));
      }
      addFingerprint(entry.title, entry.artist_display.split(',')[0]);
    }
    for (const like of Object.values(likedTracks)) {
      ids.add(like.recording_id);
      const rec = recordings[like.recording_id];
      if (rec) {
        addFingerprint(rec.title, rec.track_artists[0]);
      }
      addFingerprint(like.snapshot_title, like.snapshot_artist);
    }
    for (const rec of Object.values(recordings)) {
      ids.add(rec.recording_id);
      const extId = rec.source_ref?.external_id;
      if (extId) {
        ids.add(extId);
        ids.add(refKey({ provider: 'youtube_music', kind: 'song', id: extId }));
      }
      addFingerprint(rec.title, rec.track_artists[0]);
    }
    for (const off of Object.values(offlineIndex)) {
      ids.add(off.recording_id);
      if (off.audio_source?.id) {
        ids.add(off.audio_source.id);
        ids.add(refKey({ provider: off.audio_source.provider, kind: 'song', id: off.audio_source.id }));
      }
    }
    for (const pl of playlists) {
      for (const rawEntry of pl.entries) {
        const entry = rawEntry as MusicPlaylistEntry & Partial<MusicPlaylistEntryV2>;
        if (entry.recording_id) ids.add(entry.recording_id);
        if (entry.ref) {
          ids.add(entry.ref.id);
          ids.add(refKey(entry.ref));
        }
        addFingerprint(entry.snapshot_title, entry.snapshot_artist);
      }
    }
    for (const alias of Object.values(entityAliases)) {
      if (ids.has(alias.local_id) || ids.has(alias.ref_key)) {
        ids.add(alias.local_id);
        ids.add(alias.ref_key);
      }
    }
    return { knownTrackIds: ids, knownTrackFingerprints: fingerprints };
  }, [listeningHistory, likedTracks, recordings, offlineIndex, playlists, entityAliases]);

  const { discoverySeeds, seedTitle, seedArtist, topArtists } = useMemo(() => {
    const seeds: Array<{ id: string; title: string; artist: string }> = [];
    const seenSeedIds = new Set<string>();
    const seenArtists = new Set<string>();
    const pushSeed = (id: string, title: string, artist: string) => {
      if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seenSeedIds.has(id)) return;
      const normArt = artist.trim().toLowerCase();
      if (normArt && seenArtists.has(normArt) && seeds.length > 0) return;
      seenSeedIds.add(id);
      if (normArt) seenArtists.add(normArt);
      seeds.push({ id, title, artist });
    };

    const sortedLikes = Object.values(likedTracks).sort((a, b) => b.liked_at - a.liked_at);
    for (const like of sortedLikes) {
      const rec = recordings[like.recording_id];
      const src = rec?.source_ref;
      if (src?.provider === 'youtube' && src.external_id) {
        pushSeed(
          src.external_id,
          like.snapshot_title || rec?.title || '',
          like.snapshot_artist || rec?.track_artists[0] || '',
        );
      }
      if (seeds.length >= 2) break;
    }

    for (const entry of listeningHistory) {
      if (entry.kind !== 'song') continue;
      if (entry.ref?.provider === 'youtube_music') {
        pushSeed(entry.ref.id, entry.title, entry.artist_display);
      }
      if (seeds.length >= 3) break;
    }

    const aff = buildTasteAffinity(listeningEvents, Date.now(), onboardingGenres);
    const rankedArtists = Array.from(aff.artistAffinity.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k]) => aff.topArtistDisplay.get(k) || k)
      .filter(Boolean);

    const primary = seeds[0];
    return {
      discoverySeeds: seeds,
      seedTitle: primary?.title ?? '',
      seedArtist: primary?.artist || rankedArtists[0] || '',
      topArtists: rankedArtists,
    };
  }, [likedTracks, recordings, listeningHistory, listeningEvents, onboardingGenres]);
  const tasteProfileV2 = useMemo(
    () => buildTasteProfileV2(listeningEvents, Date.now(), onboardingGenres),
    [listeningEvents, onboardingGenres],
  );
  const exploreGenre = useMemo(
    () => pickAntiBubbleExplorationGenre(tasteProfileV2, language, dateKey, regionProfile.culturalHints),
    [tasteProfileV2, language, dateKey, regionProfile.culturalHints],
  );
  const seedGenres = onboardingGenres.slice(0, 2).join(' ');
  const regionalQueryHint = useMemo(() => {
    if (regionProfile.subRegionMode === 'off' || regionProfile.culturalHints.length === 0) return '';
    return regionProfile.culturalHints[dateKey.charCodeAt(dateKey.length - 1) % regionProfile.culturalHints.length] || '';
  }, [regionProfile.subRegionMode, regionProfile.culturalHints, dateKey]);
  const personalizedKey = useMemo(
    () =>
      [
        language,
        resolvedMarket,
        regionProfile.subRegionId || '',
        dateKey,
        timeContext.bucket,
        exploreGenre.slug,
        ...discoverySeeds.map((s) => s.id),
        seedArtist,
        ...topArtists.slice(0, 2),
        seedGenres,
      ].join('|'),
    [
      language,
      resolvedMarket,
      regionProfile.subRegionId,
      dateKey,
      timeContext.bucket,
      exploreGenre.slug,
      discoverySeeds,
      seedArtist,
      topArtists,
      seedGenres,
    ],
  );

  useEffect(() => {
    if (offlineOnly || safeModeLocked) {
      setPersonalizedSongs([]);
      return;
    }
    const cached = readHomeSessionCache(language, resolvedMarket);
    if (isHomePersonalizedFresh(cached, personalizedKey)) {
      if (cached && cached.personalizedSongs.length > 0) {
        setPersonalizedSongs(cached.personalizedSongs);
      }
      return;
    }
    if (!isActive) return;

    const ctrl = new AbortController();
    void (async () => {
      try {
        const collected: R2Candidate[] = [];
        const seenCollected = new Set<string>();
        const isAlreadyKnown = (song: Song): boolean => {
          const rk = refKey(song.ref);
          const fp = normalizeRecommendationTrackKey(song.title, song.artists[0]?.name || '');
          return (
            knownTrackIds.has(song.ref.id) ||
            knownTrackIds.has(rk) ||
            (Boolean(fp) && knownTrackFingerprints.has(fp))
          );
        };
        const addSongs = (
          songs: Song[],
          opts: {
            seedLabel?: string;
            sourceBucket: R2Candidate['sourceBucket'];
            genres?: string[];
            marketHint?: string | null;
          },
        ) => {
          songs.forEach((song, index) => {
            // Audio-first gate: never feed unavailable music-video entries into Home recommendations.
            if (!isPlayableAudioSong(song)) return;
            const rk = refKey(song.ref);
            if (seenCollected.has(rk) || isAlreadyKnown(song)) return;
            seenCollected.add(rk);
            collected.push({
              id: song.ref.id,
              refKey: rk,
              kind: 'song',
              song,
              artistNames: song.artists.map((artist) => artist.name),
              genres: opts.genres ?? inferGenresFromText(song.title),
              releaseId: song.album ? refKey(song.album) : null,
              explicit: song.explicit,
              sourceBucket: opts.sourceBucket,
              marketHint: opts.marketHint ?? null,
              ...(opts.seedLabel
                ? {
                    seedLabel: opts.seedLabel,
                    seedProximityRank: index,
                    seedProximityTotal: songs.length,
                  }
                : {
                    editorialRankIndex: index,
                    editorialTotal: songs.length,
                    fromCatalogSearch: opts.sourceBucket === 'genre_explore' || opts.sourceBucket === 'regional_scene',
                  }),
            });
          });
        };

        // Rotate up to 2 radio seeds daily so the feed never locks onto the same seed song.
        const rotatedSeeds = rotateShelfItemsDaily(discoverySeeds, `seeds:${resolvedMarket}`, dateKey).slice(0, 2);
        const auxTasks: Array<Promise<void>> = [];

        if (rotatedSeeds.length > 0) {
          auxTasks.push(
            Promise.all(
              rotatedSeeds.map((seed) =>
                getCatalogRadio('youtube_music', seed.id, {
                  locale: language,
                  market: resolvedMarket,
                  signal: ctrl.signal,
                })
                  .then((radio) => ({ seed, items: radio?.data?.items || [] }))
                  .catch(() => null),
              ),
            ).then((radioResults) => {
              for (const entry of radioResults) {
                if (!entry) continue;
                const filtered = entry.items.filter(
                  (song) => isSong(song) && isPlayableAudioSong(song) && song.ref.id !== entry.seed.id,
                );
                addSongs(filtered, {
                  seedLabel: entry.seed.title || undefined,
                  sourceBucket: 'radio_seed',
                  genres: inferGenresFromText(entry.seed.title),
                });
              }
            }),
          );
        }

        // Bounded anti-bubble discovery fetch: 1 daily unexplored/adjacent global genre query.
        const bubbleQuery = language === 'pt-BR' ? exploreGenre.queryPt : exploreGenre.queryEn;
        auxTasks.push(
          searchCatalogAggregated(bubbleQuery, 'songs', {
            locale: language,
            market: resolvedMarket,
            signal: ctrl.signal,
          })
            .then((sr) => {
              const songs = (sr?.data?.items || []).filter((it): it is Song => isSong(it) && isPlayableAudioSong(it)).slice(0, 14);
              addSongs(songs, {
                sourceBucket: 'genre_explore',
                genres: [exploreGenre.slug],
              });
            })
            .catch(() => undefined),
        );

        // Optional soft regional scene fetch (never locks user taste; skipped when subRegionMode === 'off').
        if (regionalQueryHint) {
          auxTasks.push(
            searchCatalogAggregated(regionalQueryHint, 'songs', {
              locale: language,
              market: resolvedMarket,
              signal: ctrl.signal,
            })
              .then((sr) => {
                const songs = (sr?.data?.items || []).filter((it): it is Song => isSong(it) && isPlayableAudioSong(it)).slice(0, 12);
                addSongs(songs, {
                  sourceBucket: 'regional_scene',
                  genres: inferGenresFromText(regionalQueryHint),
                  marketHint: resolvedMarket,
                });
              })
              .catch(() => undefined),
          );
        }

        await Promise.all(auxTasks);

        if (collected.length < 15) {
          const fallbackQuery = [seedArtist, ...topArtists, seedGenres].find(Boolean) || bubbleQuery;
          const sr = await searchCatalogAggregated(fallbackQuery, 'songs', {
            locale: language,
            market: resolvedMarket,
            signal: ctrl.signal,
          }).catch(() => null);
          const songs = (sr?.data?.items || []).filter((it): it is Song => isSong(it) && isPlayableAudioSong(it)).slice(0, 12);
          addSongs(songs, {
            sourceBucket: 'editorial',
            genres: inferGenresFromText(fallbackQuery),
          });
        }

        if (!ctrl.signal.aborted) {
          setPersonalizedSongs(collected);
          writeHomePersonalizedCache(language, resolvedMarket, personalizedKey, collected);
          prefetchSessionCoverUrls(collected.slice(0, 12).map((c) => c.song.art?.path), 6);
        }
      } catch {
        // Keep local + remote home fallback
      }
    })();
    return () => ctrl.abort();
  }, [
    discoverySeeds,
    seedArtist,
    topArtists,
    seedGenres,
    exploreGenre,
    regionalQueryHint,
    dateKey,
    personalizedKey,
    language,
    resolvedMarket,
    isActive,
    offlineOnly,
    safeModeLocked,
    knownTrackIds,
    knownTrackFingerprints,
  ]);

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
              if (shelf.id === 'local_releases') {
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
              }
              const isRankedCharts =
                isRedundantTrendingShelf(shelf) ||
                shelf.items.some((item) => isSong(item) && typeof item.chart_rank === 'number' && item.chart_rank > 0);
              if (shelf.id.startsWith('local_') || isRankedCharts) return shelf;
              // Audio-first on Home: keep editorial/recommendation shelves free of unavailable video-only rows.
              const audioFirstItems = shelf.items.filter((item) => !isSong(item) || isPlayableAudioSong(item));
              return {
                ...shelf,
                items: rotateShelfItemsDaily(audioFirstItems, `${resolvedMarket}:${shelf.id}`),
              };
            }),
      }),
    [
      language,
      resolvedMarket,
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
      if (!isPlayableAudioSong(item)) return;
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

  const r2Pool = useMemo<R2Candidate[]>(() => {
    const out: R2Candidate[] = [];
    const seen = new Set<string>();
    const push = (cand: R2Candidate) => {
      if (!isPlayableAudioSong(cand.song) || seen.has(cand.refKey)) return;
      seen.add(cand.refKey);
      out.push(cand);
    };
    if (offlineOnly) {
      for (const shelf of composed.shelves) {
        for (const item of shelf.items) {
          if (!isSong(item) || !offlineIds.has(item.ref.id)) continue;
          push({
            id: item.ref.id,
            refKey: refKey(item.ref),
            kind: 'song',
            song: item,
            artistNames: item.artists.map((artist) => artist.name),
            genres: inferGenresFromText(item.title),
            releaseId: item.album ? refKey(item.album) : null,
            explicit: item.explicit,
            fromLibrary: true,
            sourceBucket: 'local_library',
          });
        }
      }
      return out;
    }
    for (const cand of personalizedSongs) push(cand);
    for (const shelf of remoteShelves) {
      const isChartShelf =
        isRedundantTrendingShelf(shelf) ||
        shelf.items.some((item) => isSong(item) && typeof item.chart_rank === 'number' && item.chart_rank > 0);
      const isReleaseShelf = /release|lançament|new/i.test(`${shelf.id} ${shelf.title}`);
      const shelfGenres = inferGenresFromText(shelf.title);
      const songs = shelf.items.filter((item): item is Song => isSong(item) && isPlayableAudioSong(item));
      songs.forEach((song, index) =>
        push({
          id: song.ref.id,
          refKey: refKey(song.ref),
          kind: 'song',
          song,
          artistNames: song.artists.map((artist) => artist.name),
          genres: shelfGenres.length > 0 ? shelfGenres : inferGenresFromText(song.title),
          releaseId: song.album ? refKey(song.album) : null,
          explicit: song.explicit,
          sourceBucket: isChartShelf ? 'charts_hits' : isReleaseShelf ? 'new_releases' : 'editorial',
          chartRank: typeof song.chart_rank === 'number' ? song.chart_rank : null,
          marketHint: isChartShelf ? resolvedMarket : null,
          editorialRankIndex: index,
          editorialTotal: songs.length,
        }),
      );
    }
    return out;
  }, [offlineOnly, composed.shelves, offlineIds, personalizedSongs, remoteShelves, resolvedMarket]);

  const recentHistoryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of listeningHistory.slice(0, 30)) {
      if (entry.recording_id) ids.add(entry.recording_id);
      if (entry.ref) {
        ids.add(entry.ref.id);
        ids.add(refKey(entry.ref));
      }
    }
    return ids;
  }, [listeningHistory]);

  const todaysHits = useMemo(() => {
    if (offlineOnly) return { songs: [] as Song[], scored: [], distinctGenres: 0, distinctArtists: 0 };
    return composeTodaysHitsShelf({
      candidates: r2Pool,
      profile: tasteProfileV2,
      region: regionProfile,
      feedback: recommendationFeedback,
      explicitFilter,
      recentHistoryIds,
      limit: 16,
      dateKey,
    });
  }, [offlineOnly, r2Pool, tasteProfileV2, regionProfile, recommendationFeedback, explicitFilter, recentHistoryIds, dateKey]);

  const dynamicMixes = useMemo(
    () =>
      composeDynamicMixes({
        locale: language,
        candidates: r2Pool,
        profile: tasteProfileV2,
        region: regionProfile,
        feedback: recommendationFeedback,
        explicitFilter,
        knownTrackIds: offlineOnly ? new Set<string>() : knownTrackIds,
        knownTrackFingerprints: offlineOnly ? new Set<string>() : knownTrackFingerprints,
        recentHistoryIds,
        offlineOnly,
        dateKey,
      }),
    [
      language,
      r2Pool,
      tasteProfileV2,
      regionProfile,
      recommendationFeedback,
      explicitFilter,
      offlineOnly,
      knownTrackIds,
      knownTrackFingerprints,
      recentHistoryIds,
      dateKey,
    ],
  );

  const r1Recommendations = useMemo(() => {
    if (offlineOnly) return [];
    const candidates: R2Candidate[] = [];
    const seenRefs = new Set<string>();
    const listenedIds = new Set<string>(knownTrackIds);
    const rankedFeedback = { ...recommendationFeedback };
    const alternateRefs = new Map<string, string>();
    for (const recording of Object.values(recordings)) {
      const source = recording.source_ref;
      if (source?.provider === 'youtube' && source.external_id) {
        alternateRefs.set(refKey({ provider: 'youtube_music', kind: 'song', id: source.external_id }), recording.recording_id);
      }
    }
    for (const alias of Object.values(entityAliases)) alternateRefs.set(alias.ref_key, alias.local_id);

    const addCandidate = (candidate: R2Candidate) => {
      const { song } = candidate;
      const localId = song.ref.provider === 'device' ? song.ref.id : alternateRefs.get(candidate.refKey);
      const identity = localId ? refKey({ provider: 'device', kind: 'song', id: localId }) : candidate.refKey;
      const feedback = [candidate.refKey, candidate.id, identity, localId ?? candidate.id]
        .map((key) => recommendationFeedback[key])
        .filter((entry) => entry !== undefined)
        .sort((a, b) => b.updated_at - a.updated_at)[0];
      if (feedback) rankedFeedback[candidate.refKey] = feedback;
      if (localId && listenedIds.has(localId)) listenedIds.add(candidate.refKey);
      if (seenRefs.has(identity) || explicitSongRefs.has(candidate.refKey) || !isPlayableAudioSong(song)) return;
      seenRefs.add(identity);
      candidates.push(candidate);
    };

    // Online "Made For You" strictly excludes already-known tracks AND unavailable music-video-only entries.
    for (const candidate of r2Pool) addCandidate(candidate);

    return rankMusicRecommendations(candidates, {
      events: listeningEvents,
      listenedEntityIds: listenedIds,
      knownTrackIds,
      knownTrackFingerprints,
      excludeKnownTracks: true,
      feedback: rankedFeedback,
      explicitFilter,
      onboardingGenres,
      limit: 12,
    });
  }, [
    recordings, entityAliases, offlineOnly, r2Pool, listeningEvents,
    recommendationFeedback, explicitFilter, explicitSongRefs, onboardingGenres,
    knownTrackIds, knownTrackFingerprints,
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

      {/* Context Chips Strip — !mt-0 removes phantom space-y-6 margin from aria-hidden glow div above; 12px canvas + 4px pt = 16px symmetric with Quick Access below */}
      <div className="relative z-10 !mt-0 pt-1 flex items-center gap-2 overflow-x-auto no-scrollbar">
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
      <div className="relative z-10 !mt-4">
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

      {/* Today's Hits (Audio-first, multi-genre, MMR-diversified) */}
      {todaysHits.songs.length >= 4 && contextChip !== 'podcasts' && (
        <div className="relative z-10">
          <MusicShelf
            id="local_home_todays_hits"
            title={t.recommendations.todaysHitsTitle}
            eyebrow={t.recommendations.todaysHitsEyebrow}
            items={todaysHits.songs}
            hasMore={todaysHits.songs.length > 8}
            showAllLabel={t.showAll}
            playLabel={dt.menu.playNow}
            radioBadgeLabel={dt.kindLabels.radio}
            offlineIds={offlineIds}
            kindLabelFor={kindLabelFor}
            prioritizeCovers
            onShowAll={() =>
              onOpenHomeCollection({
                id: 'local_home_todays_hits',
                title: t.recommendations.todaysHitsTitle,
                eyebrow: t.recommendations.todaysHitsEyebrow,
                items: todaysHits.songs,
              })
            }
            onOpenItem={handleOpenItem}
            onPlayItem={(item) => {
              if (isSong(item) && isPlayableAudioSong(item)) {
                onPlaySong(item, todaysHits.songs);
              }
            }}
          />
        </div>
      )}

      {/* Dynamic Rotating Mixes (R2 — anti-bubble, time-of-day, regional, offline) */}
      {dynamicMixes.length > 0 && contextChip !== 'podcasts' && (
        <div className="relative z-10 space-y-6">
          {dynamicMixes.map((mix) => (
            <MusicShelf
              key={mix.id}
              id={mix.id}
              title={mix.title}
              eyebrow={mix.eyebrow}
              items={mix.songs}
              hasMore={mix.songs.length > 6}
              showAllLabel={t.showAll}
              playLabel={dt.menu.playNow}
              radioBadgeLabel={dt.kindLabels.radio}
              videoBadgeLabel={t.player.musicVideoBadge}
              offlineIds={offlineIds}
              kindLabelFor={kindLabelFor}
              onShowAll={() =>
                onOpenHomeCollection({
                  id: mix.id,
                  title: mix.title,
                  eyebrow: mix.eyebrow,
                  items: mix.songs,
                })
              }
              onOpenItem={handleOpenItem}
              onPlayItem={(item) => {
                if (isSong(item) && isPlayableAudioSong(item)) {
                  onPlaySong(item, mix.songs);
                }
              }}
            />
          ))}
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
        {visibleShelves.map((shelf, shelfIdx) => {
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
              videoBadgeLabel={t.player.musicVideoBadge}
              showRank={isTrendingShelf}
              rankFor={isTrendingShelf ? getChartRankForItem : undefined}
              unavailableLabelFor={(item) => getUnavailableLabelForChartItem(item, dt.trending)}
              offlineIds={offlineIds}
              kindLabelFor={kindLabelFor}
              prioritizeCovers={shelfIdx < 2}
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
