/**
 * Music Explore & Mood screen (`screen=explore` | `screen=mood`) — Plan 3 §5.2 & §10.5.4.
 *
 * - Mode `'explore'`: 4 entry tiles (New Releases, Charts, Moods & Genres, Podcasts),
 *   remote/local shelves, `MusicMoodStripGrid` (4px colored left accent bar) and
 *   `MusicCategoryCardGrid` (colored cards with tilted square cover `rotate(22deg)`).
 * - Mode `'mood'`: H1 + Back button + paginated playlists grid for the chosen mood slug.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Disc3, Flame, Mic2, Palette } from 'lucide-react';
import type { Item, Playlist, Shelf } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogExplore, getCatalogMood, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { getCoverUrl } from '../../../../services/musicApi';
import {
  CANONICAL_MOOD_CATALOG,
  MusicCategoryCardGrid,
  MusicMoodStripGrid,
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
  onLanAuthRequired?: () => void;
}

export const MusicExplore: React.FC<MusicExploreProps> = ({
  mode,
  provider = 'youtube_music',
  moodId,
  isOfflineShell = false,
  onNavigate,
  onBack,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;

  const releases = useMusicStore((s) => s.releases);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const [shelves, setShelves] = useState<Shelf[]>([]);
  const [moodPlaylists, setMoodPlaylists] = useState<Playlist[]>([]);
  const [loading, setLoading] = useState(false);
  const [partial, setPartial] = useState(false);

  const sampleCovers = useMemo(
    () =>
      Object.values(releases)
        .filter((r) => r.cover_art?.cover_id)
        .map((r) => getCoverUrl(r.cover_art!.cover_id)),
    [releases],
  );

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

  // Mode: Mood Detail (`screen=mood`)
  if (mode === 'mood') {
    const moodMeta = CANONICAL_MOOD_CATALOG.find((m) => m.slug === moodId);
    const moodTitle = moodMeta
      ? language === 'pt-BR'
        ? moodMeta.labelPt
        : moodMeta.labelEn
      : moodId || t.screens.exploreTitle;

    return (
      <div className="space-y-5">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label={t.back}
            className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)]"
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
    if (item.ref.kind === 'album') {
      onNavigate({ screen: 'album', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'artist') {
      onNavigate({ screen: 'artist', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'playlist') {
      onNavigate({ screen: 'playlist', provider: item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'mood') {
      onNavigate({ screen: 'mood', provider: item.ref.provider, id: item.ref.id });
    }
  };

  return (
    <div className="space-y-6 pb-4">
      <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
        {t.screens.exploreTitle}
      </h1>

      {/* 4 Entry Tiles (New Releases, Charts, Moods & Genres, Podcasts) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {(
          [
            ['releases', dt.exploreTiles.newReleases, Disc3, () => onNavigate({ screen: 'collection', provider, id: 'local_releases' })],
            ['charts', dt.exploreTiles.charts, Flame, () => onNavigate({ screen: 'collection', provider, id: 'local_tracks' })],
            ['moods', dt.exploreTiles.moodsGenres, Palette, () => onNavigate({ screen: 'mood', provider, id: 'focus' })],
            ['podcasts', dt.exploreTiles.podcasts, Mic2, () => onNavigate({ screen: 'library', tab: 'podcasts' })],
          ] as const
        ).map(([id, label, Icon, action]) => (
          <button
            key={id}
            type="button"
            onClick={action}
            className="h-[84px] rounded-2xl p-3.5 flex flex-col justify-between text-left bg-[var(--tl-surface-elevated,rgba(30,41,59,0.72))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] border border-[var(--tl-border,rgba(148,163,184,0.16))] transition-colors"
          >
            <Icon size={20} className="text-[var(--music-accent-strong)]" />
            <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {label}
            </span>
          </button>
        ))}
      </div>

      {/* Shelves from Explore */}
      {shelves.map((shelf) => (
        <MusicShelf
          key={shelf.id}
          id={shelf.id}
          title={shelf.title}
          eyebrow={shelf.eyebrow}
          items={shelf.items}
          hasMore={shelf.has_more}
          showAllLabel={t.showAll}
          playLabel={dt.menu.playNow}
          onShowAll={(shelfId) => onNavigate({ screen: 'collection', provider, id: shelfId })}
          onOpenItem={handleOpenItem}
        />
      ))}

      {/* Moods & Genres 4px Accent Bar Strip (YT Music Explore pattern) */}
      <section className="space-y-3">
        <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
          {dt.exploreTiles.moodsGenres}
        </h2>
        <MusicMoodStripGrid
          locale={language}
          onSelect={(slug) => onNavigate({ screen: 'mood', provider, id: slug })}
        />
      </section>

      {/* Colored Category Cards with Tilted Square Cover (`rotate(22deg)`) */}
      <section className="space-y-3">
        <h2 className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">
          {dt.browseGenres}
        </h2>
        <MusicCategoryCardGrid
          locale={language}
          sampleCovers={sampleCovers}
          onSelect={(slug) => onNavigate({ screen: 'mood', provider, id: slug })}
        />
      </section>
    </div>
  );
};
