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
import { CalendarClock, FolderPlus, Link2, Play, Radio, Sparkles, WifiOff, X } from 'lucide-react';
import { isAlbum, isSong, refKey, type Item, type Shelf, type Song } from '../../../../types/musicCatalog';
import type { ListeningEventRecord, MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { composeMusicHome, type HomeShortcutCard } from '../../../../services/musicHome';
import { getCatalogHome, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { getCoverUrl } from '../../../../services/musicApi';
import { extractDominantColors } from '../../../../services/colorExtractor';
import { loadRecentListeningEvents } from '../../../../services/musicListeningEvents';
import { rankMusicRecommendations, type R1Candidate } from '../../../../services/musicRecommendations';
import { MusicQuickAccessGrid } from '../parts/MusicQuickAccessGrid';
import { MusicQuickPicksGrid } from '../parts/MusicQuickPicksGrid';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicRecommendationShelf } from '../parts/MusicRecommendationShelf';
import { MusicEditorialPickCard } from '../parts/MusicEditorialPickCard';
import { CANONICAL_MOOD_CATALOG } from '../parts/MusicCategoryCardGrid';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicHomeProps {
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onOpenSongMenu: (song: Song) => void;
  onLanAuthRequired?: () => void;
}

export const MusicHome: React.FC<MusicHomeProps> = ({
  isOfflineShell = false,
  onNavigate,
  onPlaySong,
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
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const pinnedItems = useMusicStore((s) => s.pinnedItems);
  const recommendationFeedback = useMusicStore((s) => s.recommendationFeedback);
  const setRecommendationFeedback = useMusicStore((s) => s.setRecommendationFeedback);
  const presavedReleases = useMusicStore((s) => s.presavedReleases);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const explicitFilter = useMusicPreferencesStore((s) => s.explicitFilter);
  const onboardingGenres = useMusicPreferencesStore((s) => s.onboardingGenres);
  const onboardingDismissed = useMusicPreferencesStore((s) => s.onboardingDismissed);
  const setOnboardingGenres = useMusicPreferencesStore((s) => s.setOnboardingGenres);
  const dismissOnboarding = useMusicPreferencesStore((s) => s.dismissOnboarding);

  const [contextChip, setContextChip] = useState<'all' | 'music' | 'podcasts'>('all');
  const [remoteShelves, setRemoteShelves] = useState<Shelf[]>([]);
  const [partialRemote, setPartialRemote] = useState(false);
  const [hoverTintHex, setHoverTintHex] = useState<string | null>(null);
  const [selectedColdGenres, setSelectedColdGenres] = useState<string[]>(onboardingGenres);
  const [listeningEvents, setListeningEvents] = useState<ListeningEventRecord[]>([]);

  useEffect(() => {
    void loadRecentListeningEvents().then(setListeningEvents).catch(() => undefined);
  }, [listeningHistory.length]);

  const offlineOnly = isOfflineShell || offlineModeManual;

  useEffect(() => {
    if (offlineOnly) {
      setRemoteShelves([]);
      return;
    }
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await getCatalogHome('youtube_music', {
          locale: language,
          market: language === 'pt-BR' ? 'BR' : 'US',
          signal: ctrl.signal,
        });
        setRemoteShelves(res.data.items || []);
        setPartialRemote(Boolean(res.partial));
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setPartialRemote(true);
      }
    })();
    return () => ctrl.abort();
  }, [language, offlineOnly, onLanAuthRequired]);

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
        remoteShelves: offlineOnly ? [] : remoteShelves,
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

  const offlineIds = useMemo(() => new Set(Object.keys(offlineIndex)), [offlineIndex]);

  const quickPickSongs = useMemo<Song[]>(() => {
    const out: Song[] = [];
    const seen = new Set<string>();
    for (const shelf of composed.shelves) {
      for (const item of shelf.items) {
        if (isSong(item) && !seen.has(item.ref.id)) {
          seen.add(item.ref.id);
          out.push(item);
        }
        if (out.length >= 12) return out;
      }
    }
    return out;
  }, [composed.shelves]);

  // R1 Local Explainable Recommendations (Phase 8 / F4 — strictly music, zero podcasts/episodes)
  const r1Recommendations = useMemo(() => {
    const candidates: R1Candidate[] = [];
    const listenedIds = new Set(listeningHistory.map((h) => h.entity_key));

    // Local device recordings (always playable offline!)
    const localRecs = Object.values(recordings);
    localRecs.forEach((rec, idx) => {
      if (offlineOnly && !offlineIndex[rec.recording_id]) return;
      const off = offlineIndex[rec.recording_id];
      const rel = off?.release_id ? releases[off.release_id] : undefined;
      const song: Song = {
        ref: { provider: 'device', kind: 'song', id: rec.recording_id },
        title: rec.title,
        art: rel?.cover_art
          ? {
              path: getCoverUrl(rel.cover_art.cover_id),
              role: 'cover',
              width: rel.cover_art.width,
              height: rel.cover_art.height,
            }
          : null,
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
      };
      candidates.push({
        id: rec.recording_id,
        refKey: refKey(song.ref),
        kind: 'song',
        song,
        artistNames: rec.track_artists,
        genres: [],
        releaseId: rel?.release_id ?? null,
        explicit: null,
        editorialRankIndex: idx,
        editorialTotal: Math.max(1, localRecs.length),
      });
    });

    // Remote editorial song candidates when online
    if (!offlineOnly) {
      remoteShelves.forEach((shelf) => {
        const songItems = shelf.items.filter(isSong);
        songItems.forEach((song, idx) => {
          candidates.push({
            id: song.ref.id,
            refKey: refKey(song.ref),
            kind: 'song',
            song,
            artistNames: song.artists.map((a) => a.name),
            genres: [],
            releaseId: song.album?.id ?? null,
            explicit: song.explicit,
            editorialRankIndex: idx,
            editorialTotal: Math.max(1, songItems.length),
            seedLabel: shelf.title,
          });
        });
      });
    }

    return rankMusicRecommendations(candidates, {
      events: listeningEvents,
      listenedEntityIds: listenedIds,
      feedback: recommendationFeedback,
      explicitFilter,
      onboardingGenres,
      limit: 12,
    });
  }, [
    recordings,
    releases,
    offlineIndex,
    offlineOnly,
    remoteShelves,
    listeningEvents,
    listeningHistory,
    recommendationFeedback,
    explicitFilter,
    onboardingGenres,
  ]);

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
        onPlaySong(item);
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
    [onNavigate, onPlaySong],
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
    if (contextChip === 'podcasts') {
      return composed.shelves.filter((s) =>
        s.items.some((i) => i.ref.kind === 'podcast' || i.ref.kind === 'episode'),
      );
    }
    if (contextChip === 'music') {
      return composed.shelves.filter((s) =>
        s.items.some((i) => i.ref.kind !== 'podcast' && i.ref.kind !== 'episode'),
      );
    }
    return composed.shelves;
  }, [composed.shelves, contextChip]);

  const kindLabelFor = (item: Item): string => {
    if (isAlbum(item)) {
      return dt.kindLabels[item.release_type] || dt.kindLabels.album;
    }
    return dt.kindLabels[item.ref.kind] || '';
  };

  return (
    <div className="relative space-y-6 pb-4">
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
            className={`min-h-[36px] px-3.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors ${
              contextChip === id
                ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                : 'bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border,rgba(148,163,184,0.16))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))]'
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
            className="min-h-[36px] px-3.5 rounded-full text-xs font-medium whitespace-nowrap bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] text-[var(--tl-text-secondary,#cbd5e1)] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:text-[var(--tl-text-primary,#f1f5f9)] transition-colors"
          >
            {language === 'pt-BR' ? mood.labelPt : mood.labelEn}
          </button>
        ))}
      </div>

      {/* Offline / Partial notice */}
      {offlineOnly && (
        <div className="relative z-10 flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs bg-amber-500/12 border border-amber-400/25 text-amber-200">
          <WifiOff size={14} className="shrink-0" />
          <span>{t.states.offlineDesc}</span>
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
      {r1Recommendations.length > 0 && contextChip !== 'podcasts' && (
        <section className="relative z-10 rounded-2xl p-4 sm:p-5 bg-gradient-to-r from-[var(--tl-accent-soft,rgba(56,189,248,0.18))] via-[var(--tl-surface-elevated,rgba(30,41,59,0.75))] to-[var(--tl-surface,#111827)] border border-[var(--tl-accent-border,rgba(56,189,248,0.35))] flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[var(--music-accent-strong)]">
              <Radio size={12} />
              {t.recommendations.stationBadge}
            </span>
            <h2 className="text-lg font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {t.recommendations.personalStationTitle}
            </h2>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] line-clamp-2">
              {t.recommendations.personalStationSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              const queue = r1Recommendations.map((r) => r.candidate.song);
              if (queue[0]) onPlaySong(queue[0], queue);
            }}
            aria-label={t.recommendations.personalStationCta}
            className="w-12 h-12 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] flex items-center justify-center shrink-0 shadow-glow-brand cute-press"
          >
            <Play size={20} fill="currentColor" className="translate-x-[1px]" />
          </button>
        </section>
      )}

      {/* Made For You (Explainable R1 Recommendation Shelf) */}
      {r1Recommendations.length > 0 && contextChip !== 'podcasts' && (
        <div className="relative z-10">
          <MusicRecommendationShelf
            title={t.recommendations.madeForYouTitle}
            eyebrow={t.recommendations.madeForYouEyebrow}
            items={r1Recommendations}
            labels={{
              showLess: t.recommendations.showLess,
              hide: t.recommendations.hide,
              play: dt.menu.playNow,
              reasons: t.recommendations.reasons,
            }}
            onPlaySong={(song, queue) => onPlaySong(song, queue)}
            onFeedback={(entityKey, action) => void setRecommendationFeedback(entityKey, action)}
          />
        </div>
      )}

      {/* Throwback / Rediscover 3:4 Editorial Pick Cards */}
      {r1Recommendations.length >= 2 && contextChip !== 'podcasts' && (
        <section className="relative z-10 space-y-3">
          <h2 className="text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {t.recommendations.throwbackTitle}
          </h2>
          <div className="flex gap-3 overflow-x-auto pb-2 snap-x snap-mandatory no-scrollbar">
            {r1Recommendations.slice(0, 6).map((item) => (
              <MusicEditorialPickCard
                key={`pick:${item.candidate.refKey}`}
                badge={t.recommendations.mixBadge}
                title={item.candidate.song.title}
                subtitle={item.candidate.artistNames.join(', ')}
                coverUrl={item.candidate.song.art?.path}
                playLabel={dt.menu.playNow}
                onPlay={() =>
                  onPlaySong(
                    item.candidate.song,
                    r1Recommendations.map((r) => r.candidate.song),
                  )
                }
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
          <div className="flex gap-3 overflow-x-auto pb-1 no-scrollbar">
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
        {visibleShelves.map((shelf) => (
          <MusicShelf
            key={shelf.id}
            id={shelf.id}
            title={shelf.title}
            eyebrow={shelf.eyebrow}
            items={shelf.items}
            hasMore={shelf.has_more}
            showAllLabel={t.showAll}
            playLabel={dt.menu.playNow}
            radioBadgeLabel={dt.kindLabels.radio}
            offlineIds={offlineIds}
            kindLabelFor={kindLabelFor}
            onShowAll={(shelfId) =>
              onNavigate({
                screen: 'collection',
                provider: shelf.id.startsWith('local_') ? undefined : 'youtube_music',
                scope: shelf.id.startsWith('local_') ? 'device' : 'remote',
                id: shelfId,
              })
            }
            onOpenItem={handleOpenItem}
            onPlayItem={(item) => {
              if (isSong(item)) onPlaySong(item);
              else handleOpenItem(item);
            }}
          />
        ))}

        {visibleShelves.length === 0 && !composed.isColdStart && (
          <MusicScreenState
            variant="empty"
            title={t.states.emptyTitle}
            description={partialRemote ? dt.partialNotice : t.states.emptyDesc}
            actionLabel={t.nav.explore}
            onAction={() => onNavigate({ screen: 'explore' })}
          />
        )}
      </div>
    </div>
  );
};
