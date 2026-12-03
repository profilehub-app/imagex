/**
 * Music Explore & Mood screen (`screen=explore` | `screen=mood`) — Plan 3 §5.2 & §10.5.4.
 *
 * - Mode `'explore'` (`youtube_music`): 4 entry tiles (New Releases -> live world releases,
 *   Charts -> live global/BR trending, Moods & Genres -> smooth scroll to 24 genres,
 *   Podcasts -> live Podcast Discovery), remote shelves, optional `MusicMoodStripGrid`,
 *   and 24-category `MusicCategoryCardGrid`.
 * - Mode `'explore'` (`podcast_rss`): Live Podcast Discovery shelves (*Podcasts em alta*,
 *   *Tecnologia & Cultura*, *Notícias & Negócios*) + quick link to subscribed library / Add RSS.
 * - Mode `'mood'`: H1 + Back button + playlists grid for any of the 24 moods & genres.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Disc3, Flame, Mic2, Palette, Plus } from 'lucide-react';
import { isSong, type Item, type Playlist, type Shelf, type Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogExplore, getCatalogMood, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import {
  ALL_MOOD_GENRE_CATALOG,
  MusicCategoryCardGrid,
} from '../parts/MusicCategoryCardGrid';
import { MusicShelf } from '../parts/MusicShelf';
import { MusicEntityCard } from '../parts/MusicEntityCard';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicExploreProps {
  mode: 'explore' | 'mood';
  provider?: string;
  moodId?: string;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong?: (song: Song, queue?: Song[]) => void;
  onLanAuthRequired?: () => void;
}

export const MusicExplore: React.FC<MusicExploreProps> = ({
  mode,
  provider = 'youtube_music',
  moodId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onPlaySong,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [moodPlaylists, setMoodPlaylists] = useState<Playlist[]>([]);
  const [loading, setLoading] = useState(false);
  const [partial, setPartial] = useState(false);

  const moodsSectionRef = useRef<HTMLElement | null>(null);
  const isPodcastDiscovery = mode === 'explore' && provider === 'podcast_rss';

  useEffect(() => {
    if (offlineOnly) return;
    const ctrl = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        if (mode === 'mood' && moodId) {
          const res = await getCatalogMood(provider, moodId, {
            locale: language,
            market: language === 'pt-BR' ? 'BR' : 'US',
            signal: ctrl.signal,
          });
          setMoodPlaylists(res.data.items || []);
          setPartial(Boolean(res.partial));
        } else {
          const res = await getCatalogExplore(provider, {
            locale: language,
            market: language === 'pt-BR' ? 'BR' : 'US',
            signal: ctrl.signal,
          });
          setShelves((res.data.items || []).filter((s) => s.id !== 'canonical_moods'));
          setPartial(Boolean(res.partial));
        }
      } catch (err) {
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setPartial(true);
      } finally {
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [mode, provider, moodId, language, offlineOnly, onLanAuthRequired]);

  if (offlineOnly) {
    return (
      <MusicScreenState
        variant="offline"
        title={t.states.offlineTitle}
        description={t.states.offlineDesc}
        actionLabel={t.states.goToLibrary}
        onAction={() => onNavigate({ screen: 'library', tab: 'offline' })}
      />
    );
  }

  // Mode: Mood / Genre Detail (`screen=mood`)
  if (mode === 'mood') {
    const moodMeta = ALL_MOOD_GENRE_CATALOG.find((m) => m.slug === moodId);
    const moodTitle = moodMeta
      ? language === 'pt-BR'
        ? moodMeta.labelPt
        : moodMeta.labelEn
      : moodId || t.screens.exploreTitle;

    return (
      <div className="space-y-5 music-screen-enter">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label={t.back}
            className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] transition-colors"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {dt.exploreTiles.moodsGenres}
            </p>
            <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
              {moodTitle}
            </h1>
          </div>
        </div>

        {loading ? (
          <MusicScreenState variant="loading" title={t.loading} />
        ) : moodPlaylists.length > 0 ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {moodPlaylists.map((pl) => (
              <MusicEntityCard
                key={`${pl.ref.provider}:${pl.ref.id}`}
                item={pl}
                kindLabel={dt.kindLabels.playlist}
                playLabel={dt.menu.playNow}
                onOpen={() =>
                  onNavigate({ screen: 'playlist', provider: pl.ref.provider, id: pl.ref.id })
                }
              />
            ))}
          </div>
        ) : (
          <MusicScreenState
            variant="empty"
            title={moodTitle}
            description={partial ? dt.partialNotice : t.states.emptyDesc}
            actionLabel={t.nav.search}
            onAction={() => onNavigate({ screen: 'search', q: moodTitle })}
          />
        )}
      </div>
    );
  }

  const handleOpenItem = (item: Item) => {
    if (isSong(item)) {
      onPlaySong?.(item);
    } else if (item.ref.kind === 'album') {
      onNavigate({ screen: 'album', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'artist') {
      onNavigate({ screen: 'artist', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'playlist') {
      onNavigate({ screen: 'playlist', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'mood') {
      onNavigate({ screen: 'mood', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'podcast') {
      onNavigate({ screen: 'podcast', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'episode') {
      onNavigate({ screen: 'episode', provider: item.ref.provider, id: item.ref.id });
    }
  };

  // Mode: Podcast Discovery (`screen=explore&p=podcast_rss`)
  if (isPodcastDiscovery) {
    return (
      <div className="space-y-6 pb-4 music-screen-enter">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              aria-label={t.back}
              className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] transition-colors"
            >
              <ArrowLeft size={18} />
            </button>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                {t.screens.exploreTitle}
              </p>
              <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
                {dt.exploreTiles.podcasts}
              </h1>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onNavigate({ screen: 'library', tab: 'podcasts' })}
            className="min-h-[40px] px-4 rounded-full text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] inline-flex items-center gap-1.5 transition-colors"
          >
            <Plus size={14} />
            {t.podcasts.addByRss}
          </button>
        </div>

        {loading && shelves.length === 0 ? (
          <MusicScreenState variant="loading" title={t.loading} />
        ) : shelves.length > 0 ? (
          shelves.map((shelf) => (
            <MusicShelf
              key={shelf.id}
              id={shelf.id}
              title={shelf.title}
              eyebrow={shelf.eyebrow}
              items={shelf.items}
              hasMore={shelf.has_more}
              showAllLabel={t.showAll}
              playLabel={dt.menu.playNow}
              kindLabelFor={(item) => dt.kindLabels[item.ref.kind] || dt.kindLabels.podcast}
              onOpenItem={handleOpenItem}
            />
          ))
        ) : (
          <MusicScreenState
            variant="empty"
            title={dt.exploreTiles.podcasts}
            description={t.states.emptyDesc}
            actionLabel={t.podcasts.addByRss}
            onAction={() => onNavigate({ screen: 'library', tab: 'podcasts' })}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-4 music-screen-enter">
      <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
        {t.screens.exploreTitle}
      </h1>

      {/* 4 Entry Tiles: Real New Releases, Real Charts, 24 Moods & Genres, Live Podcast Discovery */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {(
          [
            [
              'releases',
              dt.exploreTiles.newReleases,
              Disc3,
              () => onNavigate({ screen: 'collection', provider, id: 'new_releases' }),
            ],
            [
              'charts',
              dt.exploreTiles.charts,
              Flame,
              () => onNavigate({ screen: 'collection', provider, id: 'charts' }),
            ],
            [
              'moods',
              dt.exploreTiles.moodsGenres,
              Palette,
              () => {
                if (moodsSectionRef.current) {
                  moodsSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
                } else {
                  onNavigate({ screen: 'mood', provider, id: 'pop' });
                }
              },
            ],
            [
              'podcasts',
              dt.exploreTiles.podcasts,
              Mic2,
              () => onNavigate({ screen: 'explore', provider: 'podcast_rss' }),
            ],
          ] as const
        ).map(([id, label, Icon, action]) => (
          <button
            key={id}
            type="button"
            onClick={action}
            className="music-card-lift h-[88px] rounded-2xl p-3.5 flex flex-col justify-between text-left bg-[var(--tl-surface-elevated,rgba(30,41,59,0.72))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] border border-[var(--tl-border,rgba(148,163,184,0.16))] hover:border-[var(--tl-accent-border,rgba(56,189,248,0.35))] transition-[transform,background-color,border-color] duration-200"
          >
            <Icon size={21} className="text-[var(--music-accent-strong)]" />
            <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {label}
            </span>
          </button>
        ))}
      </div>

      {/* Live Remote Shelves from Explore (New Releases, Trending, Featured Playlists) */}
      {loading && shelves.length === 0 ? (
        <MusicScreenState variant="loading" title={t.loading} />
      ) : (
        shelves.map((shelf) => (
          <MusicShelf
            key={shelf.id}
            id={shelf.id}
            title={shelf.title}
            eyebrow={shelf.eyebrow}
            items={shelf.items}
            hasMore={shelf.has_more}
            showAllLabel={t.showAll}
            playLabel={dt.menu.playNow}
            kindLabelFor={(item) => dt.kindLabels[item.ref.kind] || ''}
            onShowAll={(shelfId) => onNavigate({ screen: 'collection', provider, id: shelfId })}
            onOpenItem={handleOpenItem}
            onPlayItem={(item) => {
              if (isSong(item)) {
                const shelfSongs = shelf.items.filter(isSong);
                onPlaySong?.(item, shelfSongs.length ? shelfSongs : [item]);
              } else {
                handleOpenItem(item);
              }
            }}
          />
        ))
      )}

      {/* 24 Moods & Genres — Colored Editorial Category Cards with Unique Per-Genre Visuals */}
      <section ref={moodsSectionRef} id="music-moods-genres-section" className="space-y-3 scroll-mt-4">
        <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
          {dt.exploreTiles.moodsGenres}
        </h2>
        <MusicCategoryCardGrid
          locale={language}
          onSelect={(slug) => onNavigate({ screen: 'mood', provider, id: slug })}
        />
      </section>
    </div>
  );
};
