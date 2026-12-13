import { MusicActionButton, MusicDownloadButton, MusicPlayButton } from '../parts/MusicActionButton';
/**
 * Podcast show detail screen (`screen=podcast`) — Plan 3 §5.7 & Plan 2 §8 P1.
 *
 * - Square show artwork, publisher, category/language, safe expandable description
 * - Follow + Bell (opt-in notifications), Continue Episode CTA, Newest/Oldest sort
 * - Paginated episodes list with local progress, 95% auto-played reversible badge,
 *   and on-demand offline download to IDB v3.
 * - Full offline fallback using IDB v3 stores (`podcast_shows`, `podcast_episodes`, `podcast_progress`).
 */

import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpDown,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Mic2,
  Plus,
  Trash2,
  WifiOff,
} from 'lucide-react';
import type { MusicRouteState, PodcastEpisodeRecord, PodcastShowRecord } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import {
  MusicCatalogApiError,
  fetchEpisodeOfflineBlob,
  getCatalogPodcast,
} from '../../../../services/musicCatalogApi';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicPodcastProps {
  route: MusicRouteState;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState, opts?: { replace?: boolean }) => void;
  onLanAuthRequired?: () => void;
}

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDate(iso: string | null, locale: 'pt-BR' | 'en-US'): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

export const MusicPodcast: React.FC<MusicPodcastProps> = ({
  route,
  isOfflineShell = false,
  onNavigate,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.podcasts;

  const podcastId = route.id || '';
  const provider = route.provider || 'podcast_rss';

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const podcastShows = useMusicStore((s) => s.podcastShows);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const podcastSubscriptions = useMusicStore((s) => s.podcastSubscriptions);
  const podcastProgress = useMusicStore((s) => s.podcastProgress);

  const upsertPodcastShowLocal = useMusicStore((s) => s.upsertPodcastShowLocal);
  const upsertPodcastEpisodesLocal = useMusicStore((s) => s.upsertPodcastEpisodesLocal);
  const togglePodcastSubscription = useMusicStore((s) => s.togglePodcastSubscription);
  const togglePodcastNotify = useMusicStore((s) => s.togglePodcastNotify);
  const markEpisodePlayed = useMusicStore((s) => s.markEpisodePlayed);
  const commitOfflineEpisode = useMusicStore((s) => s.commitOfflineEpisode);
  const removeOfflineEpisode = useMusicStore((s) => s.removeOfflineEpisode);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [descExpanded, setDescExpanded] = useState(false);
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [failedDownloadIds, setFailedDownloadIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setLoadingMore(false);
    setLoading(false);
    if (!podcastId || offlineOnly) return;
    let active = true;
    const ctrl = new AbortController();
    setLoading(true);
    setErrorMsg(null);

    void (async () => {
      const seen = new Set<string>();
      const ids = new Set<string>();
      let cursor: string | null = null;
      do {
        const res = await getCatalogPodcast(provider, podcastId, { locale: language, limit: 25, cursor, signal: ctrl.signal });
        if (!active) return;
        const p = res.data.show;
        if (p.ref.provider !== provider || p.ref.id !== podcastId || res.partial ||
            res.data.episodes.items.some(ep => ep.ref.provider !== provider || ep.podcast.id !== podcastId || ep.podcast.provider !== provider || !ep.ref.id)) {
          throw new Error('podcast_page_invalid');
        }
        const showRec: PodcastShowRecord = {
          podcast_id: p.ref.id,
          provider: p.ref.provider,
          title: p.title,
          publisher: p.publisher,
          description: p.description,
          category: p.category,
          language: p.language,
          art: p.art,
          updated_at: Date.now(),
        };
        const epRecs: PodcastEpisodeRecord[] = res.data.episodes.items.map((ep) => ({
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
        }));
        if (!cursor) await upsertPodcastShowLocal(showRec);
        if (!active) return;
        const fresh = epRecs.filter(ep => {
          if (ids.has(ep.episode_id)) return false;
          ids.add(ep.episode_id);
          return true;
        });
        await upsertPodcastEpisodesLocal(fresh);
        if (!active) return;
        setLoading(false);
        cursor = res.data.episodes.next_cursor;
        if (cursor && (seen.has(cursor) || !fresh.length)) throw new Error('podcast_cursor_stalled');
        if (cursor) seen.add(cursor);
        setLoadingMore(Boolean(cursor));
      } while (cursor && active);
    })()
      .catch((err) => {
        if (!active || (err instanceof DOMException && err.name === 'AbortError')) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        setErrorMsg(t.states.errorDesc);
      })
      .finally(() => {
        if (active) { setLoading(false); setLoadingMore(false); }
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [podcastId, provider, language, offlineOnly, reload]);

  const show = podcastShows[podcastId] || null;
  const sub = podcastSubscriptions[podcastId] || null;

  const episodes = useMemo(() => {
    const list = Object.values(podcastEpisodes).filter((ep) => ep.podcast_id === podcastId && ep.provider === provider);
    list.sort((a, b) => {
      const da = a.published_at || '';
      const db = b.published_at || '';
      return sortOrder === 'newest' ? db.localeCompare(da) : da.localeCompare(db);
    });
    return list;
  }, [podcastEpisodes, podcastId, provider, sortOrder]);

  const continueEpisode = useMemo(() => {
    const inProgress = episodes
      .filter((ep) => {
        const p = podcastProgress[ep.episode_id];
        return p && !p.played && p.position_ms > 0;
      })
      .sort((a, b) => (podcastProgress[b.episode_id]?.updated_at || 0) - (podcastProgress[a.episode_id]?.updated_at || 0));
    if (inProgress.length > 0) return inProgress[0];
    return episodes.find((ep) => !podcastProgress[ep.episode_id]?.played) || episodes[0] || null;
  }, [episodes, podcastProgress]);


  const handleSaveOffline = async (ep: PodcastEpisodeRecord) => {
    if (downloadingIds[ep.episode_id]) return;
    setDownloadingIds((prev) => ({ ...prev, [ep.episode_id]: true }));
    setFailedDownloadIds((prev) => {
      if (!prev[ep.episode_id]) return prev;
      const next = { ...prev };
      delete next[ep.episode_id];
      return next;
    });
    try {
      const { blob, mimeType, byteSize } = await fetchEpisodeOfflineBlob(ep.provider, ep.episode_id);
      await commitOfflineEpisode(ep, {
        blob_key: `podcast_ep:${ep.episode_id}`,
        blob,
        mime_type: mimeType,
        byte_size: byteSize,
        sha256: `ep_${ep.episode_id}_${byteSize}`,
      });
    } catch (err) {
      setFailedDownloadIds((prev) => ({ ...prev, [ep.episode_id]: true }));
      if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
        onLanAuthRequired?.();
      }
    } finally {
      setDownloadingIds((prev) => {
        const next = { ...prev };
        delete next[ep.episode_id];
        return next;
      });
    }
  };

  if (loading && !show) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!show) {
    return (
      <MusicScreenState
        variant="error"
        title={t.states.errorTitle}
        description={errorMsg || t.states.errorDesc}
        actionLabel={offlineOnly ? t.back : t.retry}
        onAction={() => offlineOnly ? onNavigate({ screen: 'library', tab: 'podcasts' }) : setReload(n => n + 1)}
      />
    );
  }

  const showArtSrc = show.art?.path || null;

  return (
    <div className="space-y-6 pb-8">
      {/* Podcast Hero (Square Artwork 1:1) */}
      <section
        data-music-wave-host="podcast-hero"
        className="relative rounded-2xl p-5 sm:p-6 bg-gradient-to-b from-[var(--tl-surface-elevated,rgba(30,41,59,0.85))] to-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex flex-col sm:flex-row gap-5 items-center sm:items-end"
      >
        <div className="relative z-10 w-44 h-44 sm:w-52 sm:h-52 rounded-xl overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] flex items-center justify-center shadow-card-elevated">
          <MusicSafeImage
            src={showArtSrc}
            alt={show.title}
            className="w-full h-full object-cover"
            fallback={(
              <Mic2 size={56} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            )}
          />
        </div>

        <div className="relative z-10 flex-1 min-w-0 text-center sm:text-left space-y-2">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--music-accent-strong)]">
            {show.category || t.discovery.kindLabels.podcast}
          </p>
          <h1 className="text-2xl sm:text-4xl font-extrabold tracking-tight text-[var(--tl-text-primary,#f1f5f9)] leading-tight">
            {show.title}
          </h1>
          {show.publisher && (
            <p className="text-sm font-semibold text-[var(--tl-text-secondary,#94a3b8)]">
              {show.publisher}
              {show.language ? ` · ${show.language}` : ''}
            </p>
          )}

          <div className="pt-2 flex flex-wrap items-center justify-center sm:justify-start gap-2.5">
            {continueEpisode && (
              <span className="music-slot-wrap">
                <MusicPlayButton
                  onClick={() =>
                    onNavigate({
                      screen: 'episode',
                      provider: continueEpisode.provider,
                      id: continueEpisode.episode_id,
                    })
                  }
                  aria-label={
                    podcastProgress[continueEpisode.episode_id]?.position_ms
                      ? pt.continueEpisode
                      : pt.latestEpisode
                  }
                  label={
                    podcastProgress[continueEpisode.episode_id]?.position_ms
                      ? pt.continueEpisode
                      : pt.latestEpisode
                  }
                  className="h-11 text-sm font-bold"
                  shellClassName="px-5"
                  iconSize={16}
                />
              </span>
            )}

            <span className="music-slot-wrap">
              <MusicActionButton
                onClick={() => void togglePodcastSubscription(show.podcast_id, show.provider)}
                aria-pressed={Boolean(sub)}
                sound="follow"
                icon={<Plus size={16} />}
                activeIcon={<Check size={16} />}
                iconSize={16}
                label={sub ? pt.following : pt.follow}
                className="h-11 text-sm font-semibold"
                shellClassName={sub
                  ? 'px-4 bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
                  : 'px-4 border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]'}
              />
            </span>

            <span className="music-slot-wrap">
              <MusicActionButton
                onClick={() => void togglePodcastNotify(show.podcast_id)}
                aria-pressed={Boolean(sub?.notify_new_episodes)}
                aria-label={sub?.notify_new_episodes ? pt.notifyOn : pt.notifyOff}
                title={sub?.notify_new_episodes ? pt.notifyOn : pt.notifyOff}
                sound="bell"
                icon={<BellOff size={18} />}
                activeIcon={<Bell size={18} />}
                className="w-11 h-11"
                shellClassName={sub?.notify_new_episodes
                  ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-amber-300'
                  : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-secondary,#94a3b8)]'}
              />
            </span>
          </div>
        </div>
      </section>

      {/* Safe Expandable Show Description */}
      {show.description && (
        <section className="rounded-xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2">
          <h2 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pt.aboutShowTitle}</h2>
          <p
            className={`text-sm text-[var(--tl-text-secondary,#94a3b8)] leading-relaxed ${
              descExpanded ? '' : 'line-clamp-3'
            }`}
          >
            {show.description}
          </p>
          {show.description.length > 220 && (
            <button
              type="button"
              onClick={() => setDescExpanded((v) => !v)}
              className="text-xs font-bold text-[var(--music-accent-strong)] hover:underline"
            >
              {descExpanded ? pt.showLess : pt.showMore}
            </button>
          )}
        </section>
      )}

      {/* Episode List Toolbar */}
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-[var(--tl-text-primary,#f1f5f9)]">
          {pt.episodesCount.replace('{count}', String(episodes.length))}
        </h2>
        <button
          type="button"
          onClick={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
          className="min-h-[40px] px-3 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
        >
          <ArrowUpDown size={14} />
          {sortOrder === 'newest' ? pt.sortNewest : pt.sortOldest}
        </button>
      </div>

      {/* Episodes List */}
      {episodes.length === 0 ? (
        <MusicScreenState variant="empty" title={pt.emptyEpisodes} />
      ) : (
        <div className="space-y-2.5">
          {episodes.map((ep) => {
            const prog = podcastProgress[ep.episode_id];
            const isPlayed = Boolean(prog?.played);
            const hasOffline = Boolean(ep.offline_blob_key);
            const isDownloading = Boolean(downloadingIds[ep.episode_id]);
            const pct =
              prog && ep.duration_ms && ep.duration_ms > 0
                ? Math.min(100, Math.round((prog.position_ms / ep.duration_ms) * 100))
                : 0;

            return (
              <div
                key={ep.episode_id}
                style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 144px' }}
                className="rounded-xl p-3.5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))] transition-colors space-y-2.5"
              >
                <div className="flex items-start gap-3">
                  <MusicSafeImage
                    src={ep.art?.path ?? showArtSrc}
                    alt=""
                    className="w-11 h-11 shrink-0 rounded-lg object-cover"
                    fallback={<Mic2 aria-hidden="true" className="w-11 h-11 p-2 shrink-0 text-[var(--tl-text-secondary)]" />}
                  />
                  <button
                    type="button"
                    onClick={() =>
                      onNavigate({
                        screen: 'episode',
                        provider: ep.provider,
                        id: ep.episode_id,
                      })
                    }
                    className="flex-1 min-w-0 text-left space-y-1"
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                        {ep.title}
                      </span>
                      {ep.explicit === true && (
                        <span className="inline-flex items-center justify-center w-4 h-4 rounded text-[10px] font-bold bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)]">
                          E
                        </span>
                      )}
                      {isPlayed && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-300">
                          <CheckCircle2 size={12} />
                          {pt.playedBadge}
                        </span>
                      )}
                      {hasOffline && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-300">
                          <WifiOff size={11} />
                          {pt.savedOffline}
                        </span>
                      )}
                    </div>

                    {ep.description && (
                      <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] line-clamp-2">
                        {ep.description}
                      </p>
                    )}

                    <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
                      {ep.published_at && <span>{formatDate(ep.published_at, language)}</span>}
                      {ep.published_at && ep.duration_ms ? <span>·</span> : null}
                      {ep.duration_ms ? <span>{formatDuration(ep.duration_ms)}</span> : null}
                      {prog && !isPlayed && prog.position_ms > 0 ? (
                        <>
                          <span>·</span>
                          <span className="text-[var(--music-accent-strong)]">
                            {pt.resumeAt.replace('{time}', formatDuration(prog.position_ms))}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        void markEpisodePlayed(ep.episode_id, ep.podcast_id, !isPlayed, ep.duration_ms)
                      }
                      aria-label={isPlayed ? pt.markUnplayed : pt.markPlayed}
                      title={isPlayed ? pt.markUnplayed : pt.markPlayed}
                      className={`min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center border transition-colors ${
                        isPlayed
                          ? 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10'
                          : 'border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                      }`}
                    >
                      <CheckCircle2 size={16} />
                    </button>

                    {(hasOffline || (!offlineOnly && ep.can_save_offline)) && (
                      <span className="music-slot-wrap">
                        <MusicDownloadButton
                          state={isDownloading ? 'downloading' : hasOffline ? 'complete' : failedDownloadIds[ep.episode_id] ? 'error' : 'idle'}
                          iconSize={16}
                          disabled={isDownloading || hasOffline}
                          aria-label={
                            hasOffline
                              ? (language === 'pt-BR' ? 'Salvo offline' : 'Saved offline')
                              : failedDownloadIds[ep.episode_id]
                                ? (language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry')
                                : pt.saveOffline
                          }
                          title={
                            hasOffline
                              ? (language === 'pt-BR' ? 'Salvo offline' : 'Saved offline')
                              : failedDownloadIds[ep.episode_id]
                                ? (language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry')
                                : pt.saveOffline
                          }
                          onClick={() => { if (!hasOffline) void handleSaveOffline(ep); }}
                          className="w-10 h-10 disabled:opacity-75"
                        />
                      </span>
                    )}
                    {hasOffline && (
                      <button
                        type="button"
                        onClick={() => void removeOfflineEpisode(ep.episode_id)}
                        aria-label={pt.removeOffline}
                        title={pt.removeOffline}
                        className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center border border-rose-500/30 text-rose-400 hover:bg-rose-500/10"
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                </div>

                {pct > 0 && !isPlayed && (
                  <div className="h-1 rounded-full bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] overflow-hidden">
                    <div
                      className="h-full bg-[var(--tl-accent,#38bdf8)] rounded-full"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {loadingMore && <p role="status" className="text-center text-xs text-[var(--tl-text-secondary)]">{t.loading}</p>}
      {errorMsg && !offlineOnly && (
        <div className="flex justify-center pt-2">
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => setReload(n => n + 1)}
            className="min-h-[44px] px-5 rounded-full text-sm font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
          >
            {t.retry}
          </button>
        </div>
      )}
    </div>
  );
};
