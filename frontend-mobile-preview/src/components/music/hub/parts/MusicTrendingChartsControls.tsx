/**
 * Shared Trending / Charts SWR state hook and UI controls (region selector,
 * origin/timestamp metadata, stale cache banner, unavailable-audio labels,
 * and shelf deduplication).
 * Reused across `MusicExplore` and `MusicCollection` (`collectionId === 'charts'`).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, Globe, RefreshCw } from 'lucide-react';
import {
  isSong,
  type ChartMeta,
  type Item,
  type Shelf,
} from '../../../../types/musicCatalog';
import {
  getCatalogCollection,
  MusicCatalogApiError,
  readCatalogCollectionSnapshot,
} from '../../../../services/musicCatalogApi';
import { isMusicCatalogCacheSafeModeLocked } from '../../../../services/musicCatalogCache';
import {
  SUPPORTED_MUSIC_MARKETS,
  formatMusicMarketLabel,
  listSortedMusicMarkets,
} from '../../../../services/musicMarket';

export const CHARTS_TTL_MS = 15 * 60 * 1000; // 15 minutes
const CHARTS_VISIBILITY_POLL_MS = 60 * 1000; // 60 seconds

export const SUPPORTED_CHARTS_MARKETS = SUPPORTED_MUSIC_MARKETS;

export type SupportedChartsMarket = (typeof SUPPORTED_CHARTS_MARKETS)[number];

export interface TrendingStrings {
  title: string;
  regionLabel: string;
  regionAuto?: string;
  updatedAt: string;
  refreshing: string;
  staleBanner: string;
  unavailableTitle: string;
  unavailableDesc: string;
  retry: string;
  refresh: string;
  audioUnavailableBadge: string;
  videoOnlyLabel: string;
  unconfirmedAudioLabel: string;
  markets: Readonly<Record<string, string>>;
}

export function getChartRankForItem(item: Item, index: number): number {
  if (isSong(item) && typeof item.chart_rank === 'number' && Number.isFinite(item.chart_rank) && item.chart_rank > 0) {
    return Math.trunc(item.chart_rank);
  }
  return index + 1;
}

export function getUnavailableLabelForChartItem(
  item: Item,
  strings: TrendingStrings,
): string | null {
  if (!isSong(item) || item.available) return null;
  const reason = (item.unavailable_reason || '').trim().toLowerCase();
  if (reason === 'album_audio_unavailable_only_music_video' || reason.includes('video')) {
    return strings.videoOnlyLabel;
  }
  if (
    reason.includes('unconfirmed') ||
    reason.includes('uncertain') ||
    reason.includes('mismatch')
  ) {
    return strings.unconfirmedAudioLabel;
  }
  return strings.audioUnavailableBadge;
}

export function isRedundantTrendingShelf(shelf: Shelf): boolean {
  const id = (shelf.id || '').trim().toLowerCase();
  if (id === 'charts' || id.startsWith('ytm_em_alta_') || id.startsWith('ytm_trending_')) {
    return true;
  }
  const normalizedTitle = (shelf.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return (
    normalizedTitle === 'em alta' ||
    normalizedTitle === 'trending' ||
    normalizedTitle === 'trending songs' ||
    normalizedTitle === 'musicas em alta'
  );
}

export function formatChartUpdatedAt(
  fetchedAt: string | null,
  locale: 'pt-BR' | 'en-US',
): string | null {
  if (!fetchedAt) return null;
  const ts = Date.parse(fetchedAt);
  if (!Number.isFinite(ts)) return null;
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  try {
    if (sameDay) {
      return new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    }
    return new Intl.DateTimeFormat(locale, {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toTimeString().slice(0, 5);
  }
}

export interface UseTrendingChartsOptions {
  provider: string;
  language: 'pt-BR' | 'en-US';
  market: string;
  enabled: boolean;
  limit?: number;
  onLanAuthRequired?: () => void;
}

export interface UseTrendingChartsResult {
  items: Item[];
  chartMeta: ChartMeta | null;
  fetchedAt: string | null;
  isStale: boolean;
  loading: boolean;
  refreshing: boolean;
  error: boolean;
  refreshNow: () => void;
}

export function useTrendingCharts({
  provider,
  language,
  market,
  enabled,
  limit = 20,
  onLanAuthRequired,
}: UseTrendingChartsOptions): UseTrendingChartsResult {
  const [items, setItems] = useState<Item[]>([]);
  const [chartMeta, setChartMeta] = useState<ChartMeta | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);

  const fetchedAtMsRef = useRef<number | null>(null);
  const itemsCountRef = useRef(0);
  const inflightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const onLanAuthRef = useRef(onLanAuthRequired);
  onLanAuthRef.current = onLanAuthRequired;

  const executeFetch = useCallback(
    async (forceRefresh: boolean) => {
      if (!enabled) return;
      if (
        isMusicCatalogCacheSafeModeLocked() ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        setLoading(false);
        setRefreshing(false);
        if (itemsCountRef.current > 0) {
          setIsStale(true);
          setError(false);
        } else {
          setError(true);
        }
        return;
      }
      if (!forceRefresh && inflightRef.current) return;

      if (forceRefresh && abortRef.current) {
        abortRef.current.abort();
      }

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const mySeq = ++seqRef.current;
      inflightRef.current = true;
      setRefreshing(true);
      if (itemsCountRef.current === 0) {
        setLoading(true);
      }

      try {
        const res = await getCatalogCollection(provider, 'charts', {
          locale: language,
          market,
          limit,
          refresh: forceRefresh,
          signal: ctrl.signal,
        });

        if (mySeq !== seqRef.current || ctrl.signal.aborted) return;

        const nextItems = res.data?.items || [];
        if (nextItems.length > 0) {
          setItems(nextItems);
          itemsCountRef.current = nextItems.length;
          setChartMeta(res.data.chart_meta ?? null);
          setFetchedAt(res.fetched_at || null);
          const parsedTs = res.fetched_at ? Date.parse(res.fetched_at) : NaN;
          fetchedAtMsRef.current = Number.isFinite(parsedTs) ? parsedTs : Date.now();
          setIsStale(res.freshness === 'stale' || Boolean(res.partial));
          setError(false);
        } else if (itemsCountRef.current > 0) {
          setIsStale(true);
          setError(false);
        } else {
          setItems([]);
          itemsCountRef.current = 0;
          setChartMeta(res.data?.chart_meta ?? null);
          setError(true);
        }
      } catch (err) {
        if (mySeq !== seqRef.current || ctrl.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRef.current?.();
        }
        if (itemsCountRef.current > 0) {
          setIsStale(true);
          setError(false);
        } else {
          setError(true);
        }
      } finally {
        if (mySeq === seqRef.current) {
          inflightRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [enabled, provider, language, market, limit],
  );

  // Hydrate immediately from persistent snapshot on mount or market/locale change,
  // then revalidate in background only when missing or expired (>= 15 min).
  useEffect(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const mySeq = ++seqRef.current;
    inflightRef.current = false;

    setItems([]);
    itemsCountRef.current = 0;
    setChartMeta(null);
    setFetchedAt(null);
    fetchedAtMsRef.current = null;
    setIsStale(false);
    setError(false);

    if (!enabled) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    setLoading(true);
    let cancelled = false;

    void (async () => {
      const snap = await readCatalogCollectionSnapshot(provider, 'charts', {
        locale: language,
        market,
        limit,
      });

      if (cancelled || mySeq !== seqRef.current) return;

      let hasValidSnap = false;
      let ageMs = Number.POSITIVE_INFINITY;

      if (snap && Array.isArray(snap.data?.items) && snap.data.items.length > 0) {
        hasValidSnap = true;
        setItems(snap.data.items);
        itemsCountRef.current = snap.data.items.length;
        setChartMeta(snap.data.chart_meta ?? null);
        setFetchedAt(snap.fetched_at || null);
        const parsedTs = snap.fetched_at ? Date.parse(snap.fetched_at) : NaN;
        fetchedAtMsRef.current = Number.isFinite(parsedTs) ? parsedTs : null;
        ageMs = Number.isFinite(parsedTs) ? Date.now() - parsedTs : Number.POSITIVE_INFINITY;
        setIsStale(snap.freshness === 'stale' || Boolean(snap.partial));
        setLoading(false);
      }

      if (!hasValidSnap) {
        void executeFetch(false);
      } else if (ageMs >= CHARTS_TTL_MS || snap?.freshness === 'stale') {
        void executeFetch(true);
      } else {
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      seqRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      inflightRef.current = false;
    };
  }, [enabled, provider, language, market, limit, executeFetch]);

  // Lightweight SWR revalidation while screen stays open & visible (visibilitychange, focus, 60s check)
  useEffect(() => {
    if (!enabled) return;

    const maybeRevalidateIfExpired = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (isMusicCatalogCacheSafeModeLocked()) return;
      if (inflightRef.current) return;
      const lastMs = fetchedAtMsRef.current;
      if (lastMs !== null && Date.now() - lastMs < CHARTS_TTL_MS) return;
      void executeFetch(lastMs !== null);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        maybeRevalidateIfExpired();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', maybeRevalidateIfExpired);
    }
    const timer =
      typeof window !== 'undefined'
        ? window.setInterval(maybeRevalidateIfExpired, CHARTS_VISIBILITY_POLL_MS)
        : null;

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', maybeRevalidateIfExpired);
        if (timer !== null) window.clearInterval(timer);
      }
    };
  }, [enabled, executeFetch]);

  const refreshNow = useCallback(() => {
    void executeFetch(true);
  }, [executeFetch]);

  return {
    items,
    chartMeta,
    fetchedAt,
    isStale,
    loading,
    refreshing,
    error,
    refreshNow,
  };
}

export interface MusicChartsRegionSelectProps {
  market: string;
  marketMode?: 'auto' | 'manual';
  detectedMarket?: string;
  locale?: 'pt-BR' | 'en-US';
  onChange: (market: string) => void;
  strings: TrendingStrings;
}

export const MusicChartsRegionSelect: React.FC<MusicChartsRegionSelectProps> = ({
  market,
  marketMode = 'manual',
  detectedMarket,
  locale = 'pt-BR',
  onChange,
  strings,
}) => {
  const options = listSortedMusicMarkets(locale, strings.markets, market);
  const activeAutoRegion = detectedMarket || market;
  const selectValue = marketMode === 'auto' && strings.regionAuto ? 'AUTO' : market;
  const labelFor = (code: string) => formatMusicMarketLabel(code, locale, strings.markets);
  const autoLabel = strings.regionAuto
    ? strings.regionAuto.replace('{region}', labelFor(activeAutoRegion))
    : null;

  return (
    <label className="relative inline-flex items-center">
      <span className="sr-only">{strings.regionLabel}</span>
      <Globe
        size={14}
        aria-hidden="true"
        className="pointer-events-none absolute left-3 text-[var(--tl-text-secondary,#94a3b8)]"
      />
      <select
        aria-label={strings.regionLabel}
        value={selectValue}
        onChange={(e) => onChange(e.target.value)}
        className="music-tier1 h-9 pl-8 pr-8 rounded-full text-xs font-semibold appearance-none cursor-pointer bg-[var(--tl-surface-elevated,rgba(30,41,59,0.75))] text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tl-accent,#38bdf8)] transition-colors"
      >
        {autoLabel && (
          <option
            value="AUTO"
            className="bg-[var(--tl-surface,#0f172a)] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            {autoLabel}
          </option>
        )}
        {options.map((code) => (
          <option
            key={code}
            value={code}
            className="bg-[var(--tl-surface,#0f172a)] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            {labelFor(code)}
          </option>
        ))}
      </select>
      <ChevronDown
        size={14}
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 text-[var(--tl-text-secondary,#94a3b8)]"
      />
    </label>
  );
};

export interface MusicChartsMetaLineProps {
  chartMeta: ChartMeta | null;
  fetchedAt: string | null;
  refreshing: boolean;
  locale: 'pt-BR' | 'en-US';
  strings: TrendingStrings;
  onRefresh: () => void;
}

export const MusicChartsMetaLine: React.FC<MusicChartsMetaLineProps> = ({
  chartMeta,
  fetchedAt,
  refreshing,
  locale,
  strings,
  onRefresh,
}) => {
  const formattedTime = formatChartUpdatedAt(fetchedAt, locale);
  const originParts = [
    chartMeta?.source_label?.trim(),
    chartMeta?.chart_title?.trim(),
  ].filter((part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx);

  const originText = originParts.join(' · ');
  const timeText = refreshing
    ? strings.refreshing
    : formattedTime
      ? strings.updatedAt.replace('{time}', formattedTime)
      : null;

  if (!originText && !timeText) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
      {originText && <span className="font-medium truncate max-w-full">{originText}</span>}
      {originText && timeText && <span aria-hidden="true">·</span>}
      {timeText && <span className="tabular-nums">{timeText}</span>}
      <button
        type="button"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={strings.refresh}
        title={strings.refresh}
        className="inline-flex items-center justify-center w-6 h-6 rounded-full text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] disabled:opacity-50 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--tl-accent,#38bdf8)]"
      >
        <RefreshCw size={12} aria-hidden="true" className={refreshing ? 'animate-spin' : undefined} />
      </button>
    </div>
  );
};

export interface MusicChartsStaleBannerProps {
  strings: TrendingStrings;
  refreshing: boolean;
  onRetry: () => void;
}

export const MusicChartsStaleBanner: React.FC<MusicChartsStaleBannerProps> = ({
  strings,
  refreshing,
  onRetry,
}) => (
  <div
    role="status"
    className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs bg-amber-500/10 border border-amber-500/30 text-[var(--tl-text-primary,#f1f5f9)]"
  >
    <div className="flex items-center gap-2 min-w-0">
      <AlertTriangle size={14} aria-hidden="true" className="shrink-0 text-amber-400" />
      <span className="font-medium leading-snug">{strings.staleBanner}</span>
    </div>
    <button
      type="button"
      onClick={onRetry}
      disabled={refreshing}
      className="min-h-[32px] px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.85))] text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.18))] disabled:opacity-50 transition-colors cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tl-accent,#38bdf8)]"
    >
      <RefreshCw size={12} aria-hidden="true" className={refreshing ? 'animate-spin' : undefined} />
      {strings.retry}
    </button>
  </div>
);
