/**
 * Collection expansion screen (`screen=collection`, "Show all" from any shelf).
 * Supports both remote `GET /{p}/collections/{id}` and local device shelves.
 * Dedicated `charts` mode uses `chartsMarket` (decoupled from language), SWR revalidation,
 * rank badges #1..#N, origin/updated metadata, stale fallback banner, and confirmed-only playback queue.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { isSong, type Item, type Shelf, type Song } from '../../../../types/musicCatalog';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import { getCatalogCollection, MusicCatalogApiError } from '../../../../services/musicCatalogApi';
import { composeMusicHome } from '../../../../services/musicHome';
import { MusicEntityCard } from '../parts/MusicEntityCard';
import { MusicScreenState } from '../parts/MusicScreenState';
import { detectDefaultMusicMarket, resolveEffectiveMusicMarket } from '../../../../services/musicMarket';
import {
  getChartRankForItem,
  getUnavailableLabelForChartItem,
  MusicChartsMetaLine,
  MusicChartsRegionSelect,
  MusicChartsStaleBanner,
  useTrendingCharts,
} from '../parts/MusicTrendingChartsControls';

export interface MusicCollectionProps {
  provider?: string;
  scope?: 'remote' | 'device';
  collectionId: string;
  isOfflineShell?: boolean;
  generatedShelf?: Shelf;
  generatedTitle?: string;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onPlaySong: (song: Song, queue?: Song[]) => void;
  onOpenSong?: (song: Song) => void;
  onLanAuthRequired?: () => void;
}

function humanizeCollectionId(collectionId: string, locale: 'pt-BR' | 'en-US'): string {
  const known: Record<string, [string, string]> = {
    new_releases: ['Novos lançamentos', 'New releases'],
    charts: ['Em alta', 'Trending'],
    local_releases: ['Álbuns na sua biblioteca', 'Albums in your library'],
    local_tracks: ['Em alta na sua biblioteca', 'Trending in your library'],
    local_playlists: ['Suas playlists', 'Your playlists'],
    canonical_moods: ['Momentos e gêneros', 'Moods & genres'],
  };
  if (known[collectionId]) {
    return locale === 'pt-BR' ? known[collectionId][0] : known[collectionId][1];
  }
  const stripped = collectionId
    .replace(/^ytm_/, '')
    .replace(/_[a-f0-9]{8}$/i, '')
    .replace(/_/g, ' ')
    .trim();
  if (!stripped) return collectionId;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export const MusicCollection: React.FC<MusicCollectionProps> = ({
  provider = 'youtube_music',
  scope = 'remote',
  collectionId,
  isOfflineShell = false,
  generatedShelf,
  generatedTitle,
  onNavigate,
  onBack,
  onPlaySong,
  onOpenSong = onPlaySong,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const dt = t.discovery;
  const tt = dt.trending;

  const rawChartsMarket = useMusicPreferencesStore((s) => s.chartsMarket);
  const chartsMarketMode = useMusicPreferencesStore((s) => s.chartsMarketMode);
  const localGeoHint = useMusicPreferencesStore((s) => s.localGeoHint);
  const setChartsMarket = useMusicPreferencesStore((s) => s.setChartsMarket);
  const detectedMarket = detectDefaultMusicMarket({ appLocale: language, localGeoHint });
  const chartsMarket = resolveEffectiveMusicMarket(chartsMarketMode, rawChartsMarket, { appLocale: language, localGeoHint });
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const offlineOnly = Boolean(isOfflineShell) || offlineModeManual;

  const isChartsCollection = scope === 'remote' && collectionId === 'charts' && !generatedTitle;

  const store = useMusicStore();
  const [items, setItems] = useState<Item[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [title, setTitle] = useState(() => humanizeCollectionId(collectionId, language));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trending = useTrendingCharts({
    provider,
    language,
    market: chartsMarket,
    enabled: isChartsCollection && !offlineOnly,
    limit: 20,
    onLanAuthRequired,
  });

  useEffect(() => {
    setTitle(humanizeCollectionId(collectionId, language));
    if (generatedTitle || isChartsCollection) return;

    if (scope === 'device') {
      const home = composeMusicHome({
        locale: language,
        listeningHistory: store.listeningHistory,
        recordings: store.recordings,
        releases: store.releases,
        likedTracks: store.likedTracks,
        playlists: store.playlists,
        offlineIndex: store.offlineIndex,
        savedAlbums: Object.values(store.savedAlbums),
        pinnedItems: store.pinnedItems,
        localShelfLimit: Number.POSITIVE_INFINITY,
      });
      const match = home.shelves.find((s) => s.id === collectionId);
      setItems(match?.items || []);
      setTitle(match?.title || humanizeCollectionId(collectionId, language));
      setNextCursor(null);
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await getCatalogCollection(provider, collectionId, {
          locale: language,
          market: chartsMarket,
          signal: ctrl.signal,
        });
        setItems(res.data.items || []);
        setNextCursor(res.data.next_cursor);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setError(t.states.errorDesc);
      } finally {
        if (!ctrl.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => ctrl.abort();
  }, [
    scope,
    provider,
    collectionId,
    generatedTitle,
    isChartsCollection,
    language,
    chartsMarket,
    store.listeningHistory,
    store.recordings,
    store.releases,
    store.likedTracks,
    store.playlists,
    store.offlineIndex,
    store.savedAlbums,
    store.pinnedItems,
    onLanAuthRequired,
    t.states.errorDesc,
  ]);

  const loadMore = async () => {
    if (!nextCursor || loading || isChartsCollection) return;
    setLoading(true);
    try {
      const res = await getCatalogCollection(provider, collectionId, {
        locale: language,
        market: chartsMarket,
        cursor: nextCursor,
      });
      setItems((prev) => [...prev, ...(res.data.items || [])]);
      setNextCursor(res.data.next_cursor);
    } catch {
      setNextCursor(null);
    } finally {
      setLoading(false);
    }
  };

  const displayedItems = generatedTitle
    ? generatedShelf?.items ?? []
    : isChartsCollection
      ? trending.items
      : items;

  const playableSongs = useMemo(
    () => displayedItems.filter((it): it is Song => isSong(it) && it.available),
    [displayedItems],
  );

  const handleOpen = (item: Item) => {
    const isDev = item.ref.provider === 'device';
    if (isSong(item)) {
      if (!item.available) return;
      if (isChartsCollection) {
        onPlaySong(item, playableSongs.length ? playableSongs : [item]);
      } else {
        onOpenSong(item);
      }
    } else if (item.ref.kind === 'album') {
      onNavigate({ screen: 'album', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'artist') {
      onNavigate({ screen: 'artist', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'playlist') {
      onNavigate({ screen: 'playlist', scope: isDev ? 'device' : 'remote', provider: isDev ? undefined : item.ref.provider, id: item.ref.id });
    } else if (item.ref.kind === 'podcast') {
      onNavigate({ screen: 'podcast', provider: item.ref.provider, id: item.ref.id });
    }
  };

  if (isChartsCollection && offlineOnly) {
    return (
      <div className="space-y-5 pb-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label={t.back}
            className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            <ArrowLeft size={18} />
          </button>
          <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
            {tt.title}
          </h1>
        </div>
        <MusicScreenState
          variant="offline"
          title={t.states.offlineTitle}
          description={t.states.offlineDesc}
          actionLabel={t.states.goToLibrary}
          onAction={() => onNavigate({ screen: 'library', tab: 'offline' })}
        />
      </div>
    );
  }

  const isLoading = isChartsCollection ? trending.loading : loading;
  const hasError = isChartsCollection ? trending.error : Boolean(error);

  return (
    <div className="space-y-5 pb-4">
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={onBack}
              aria-label={t.back}
              className="min-w-[44px] min-h-[44px] shrink-0 rounded-full flex items-center justify-center bg-[var(--tl-surface-elevated,#1e293b)] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] transition-colors"
            >
              <ArrowLeft size={18} />
            </button>
            <h1 className="text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {generatedShelf?.title ?? generatedTitle ?? (isChartsCollection ? tt.title : title)}
            </h1>
          </div>

          {isChartsCollection && (
            <MusicChartsRegionSelect
              market={chartsMarket}
              marketMode={chartsMarketMode}
              detectedMarket={detectedMarket}
              locale={language}
              onChange={setChartsMarket}
              strings={tt}
            />
          )}
        </div>

        {isChartsCollection && (
          <MusicChartsMetaLine
            chartMeta={trending.chartMeta}
            fetchedAt={trending.fetchedAt}
            refreshing={trending.refreshing}
            locale={language}
            strings={tt}
            onRefresh={trending.refreshNow}
          />
        )}

        {isChartsCollection && trending.isStale && displayedItems.length > 0 && (
          <MusicChartsStaleBanner
            strings={tt}
            refreshing={trending.refreshing}
            onRetry={trending.refreshNow}
          />
        )}
      </div>

      {isLoading && displayedItems.length === 0 ? (
        <MusicScreenState variant="loading" title={t.loading} />
      ) : hasError && displayedItems.length === 0 ? (
        isChartsCollection ? (
          <MusicScreenState
            variant="error"
            title={tt.unavailableTitle}
            description={tt.unavailableDesc}
            actionLabel={tt.retry}
            onAction={trending.refreshNow}
          />
        ) : (
          <MusicScreenState variant="error" title={t.states.errorTitle} description={error || t.states.errorDesc} />
        )
      ) : displayedItems.length === 0 ? (
        isChartsCollection ? (
          <MusicScreenState
            variant="error"
            title={tt.unavailableTitle}
            description={tt.unavailableDesc}
            actionLabel={tt.retry}
            onAction={trending.refreshNow}
          />
        ) : (
          <MusicScreenState variant="empty" title={t.states.emptyTitle} description={t.states.emptyDesc} />
        )
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
            {displayedItems.map((item, idx) => (
              <MusicEntityCard
                key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
                item={item}
                rank={isChartsCollection ? getChartRankForItem(item, idx) : undefined}
                unavailableLabel={getUnavailableLabelForChartItem(item, tt)}
                videoBadgeLabel={t.player.musicVideoBadge}
                playLabel={dt.menu.playNow}
                onOpen={handleOpen}
                onPlay={(it) => {
                  if (isSong(it)) {
                    if (!it.available) return;
                    onPlaySong(it, playableSongs.length ? playableSongs : [it]);
                  } else {
                    handleOpen(it);
                  }
                }}
              />
            ))}
          </div>

          {!generatedTitle && !isChartsCollection && nextCursor && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={loadMore}
                disabled={loading}
                className="min-h-[44px] px-6 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
              >
                {loading ? t.loading : dt.loadMore}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
