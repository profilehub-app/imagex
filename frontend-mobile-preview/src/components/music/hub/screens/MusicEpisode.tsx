import { MusicDownloadButton, MusicPlayButton } from '../parts/MusicActionButton';
/**
 * Podcast Episode detail screen (`screen=episode`) — Plan 3 §5.7 & Plan 2 §8 P1.
 *
 * - Metadata, back-link to show, clickable chapters (start_ms -> seek), safe description
 * - Spoken-audio controls: -15s / +30s, speed presets [0.75..2.5x] + 0.05x fine step
 *   persisted per show via `useMusicPreferencesStore.setSpokenSpeed`
 * - Resumes from IDB checkpoint, saves checkpoint every 15s + on pause + on unmount,
 *   auto-marks played at >= 95% (reversible)
 * - Offline playback via IDB `audio_blobs` + on-demand download via `/episodes/{id}/offline`
 */

import { MusicSafeImage } from '../parts/MusicSafeImage';
import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Gauge,
  ListOrdered,
  Mic2,
  RotateCcw,
  RotateCw,
  Trash2,
  WifiOff,
} from 'lucide-react';
import type { MusicRouteState, PodcastEpisodeRecord } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPlayerStore, withFreshEntryId } from '../../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import {
  MusicCatalogApiError,
  fetchEpisodeOfflineBlob,
  getCatalogEpisode,
  getEpisodeStreamUrl,
} from '../../../../services/musicCatalogApi';
import { getAudioBlob } from '../../../../services/musicOfflineDb';
import { MusicScreenState } from '../parts/MusicScreenState';

export interface MusicEpisodeProps {
  route: MusicRouteState;
  isOfflineShell?: boolean;
  onNavigate: (next: MusicRouteState, opts?: { replace?: boolean }) => void;
  onLanAuthRequired?: () => void;
}

const SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5] as const;

function formatClock(ms: number | null): string {
  if (!ms || ms < 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const MusicEpisode: React.FC<MusicEpisodeProps> = ({
  route,
  isOfflineShell = false,
  onNavigate,
  onLanAuthRequired,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.podcasts;

  const episodeId = route.id || '';
  const provider = route.provider || 'podcast_rss';

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const setSpokenSpeed = useMusicPreferencesStore((s) => s.setSpokenSpeed);
  const offlineOnly = isOfflineShell || offlineModeManual;

  const podcastShows = useMusicStore((s) => s.podcastShows);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const podcastProgress = useMusicStore((s) => s.podcastProgress);

  const upsertPodcastEpisodesLocal = useMusicStore((s) => s.upsertPodcastEpisodesLocal);
  const updatePodcastProgress = useMusicStore((s) => s.updatePodcastProgress);
  const markEpisodePlayed = useMusicStore((s) => s.markEpisodePlayed);
  const commitOfflineEpisode = useMusicStore((s) => s.commitOfflineEpisode);
  const removeOfflineEpisode = useMusicStore((s) => s.removeOfflineEpisode);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [durationMs, setDurationMs] = useState<number | null>(null);
  const [audioSrc, setAudioSrc] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastCheckpointRef = useRef<number>(0);
  const objectUrlRef = useRef<string | null>(null);

  const episode = podcastEpisodes[episodeId] || null;
  const show = episode ? podcastShows[episode.podcast_id] || null : null;
  const prog = podcastProgress[episodeId] || null;
  const speedKey = episode ? episode.podcast_id : episodeId;
  const speed = spokenSpeedByEntity[speedKey] ?? 1;

  // Hydrate episode detail from backend when online
  useEffect(() => {
    if (!episodeId || offlineOnly) return;
    let active = true;
    const ctrl = new AbortController();
    setLoading(true);
    setErrorMsg(null);

    void getCatalogEpisode(provider, episodeId, { locale: language, signal: ctrl.signal })
      .then(async (res) => {
        if (!active) return;
        const ep = res.data;
        if (ep.ref.provider !== provider || ep.ref.id !== episodeId || ep.podcast.provider !== provider ||
            (episode && ep.podcast.id !== episode.podcast_id)) throw new Error('podcast_episode_mismatch');
        const rec: PodcastEpisodeRecord = {
          episode_id: ep.ref.id,
          podcast_id: ep.podcast.id,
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
        };
        await upsertPodcastEpisodesLocal([rec]);
      })
      .catch((err) => {
        if (!active || (err instanceof DOMException && err.name === 'AbortError')) return;
        if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
          onLanAuthRequired?.();
        }
        if (!podcastEpisodes[episodeId]) {
          setErrorMsg(t.states.errorDesc);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [episodeId, provider, language, offlineOnly]);

  // Resolve playback source: prefer offline IDB blob, else same-origin stream proxy
  useEffect(() => {
    let active = true;
    const revoke = () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
    revoke();

    if (!episode) {
      setAudioSrc(null);
      return revoke;
    }

    setDurationMs(episode.duration_ms ?? null);
    if (prog && prog.position_ms > 0) {
      setCurrentMs(prog.position_ms);
    }

    if (episode.offline_blob_key) {
      void getAudioBlob(episode.offline_blob_key).then((stored) => {
        if (!active) return;
        if (stored) {
          const url = URL.createObjectURL(stored.blob);
          objectUrlRef.current = url;
          setAudioSrc(url);
        } else if (!offlineOnly && episode.can_stream) {
          setAudioSrc(getEpisodeStreamUrl(episode.provider, episode.episode_id));
        } else {
          setAudioSrc(null);
        }
      });
    } else if (!offlineOnly && episode.can_stream) {
      setAudioSrc(getEpisodeStreamUrl(episode.provider, episode.episode_id));
    } else {
      setAudioSrc(null);
    }

    return () => {
      active = false;
      revoke();
    };
  }, [episode?.episode_id, episode?.offline_blob_key, episode?.can_stream, offlineOnly]);

  // Apply playback speed & preservesPitch
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.playbackRate = speed;
    if ('preservesPitch' in el) {
      (el as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
    }
  }, [speed, audioSrc]);

  // Save checkpoint on unmount
  useEffect(() => {
    return () => {
      const el = audioRef.current;
      if (el && episode && el.currentTime > 0) {
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : episode.duration_ms;
        void updatePodcastProgress(episode.episode_id, episode.podcast_id, Math.round(el.currentTime * 1000), dur);
      }
    };
  }, [episode?.episode_id]);

  const handleTogglePlay = async () => {
    if (!episode) return;
    const ps = useMusicPlayerStore.getState();
    const isThisInDock = ps.currentEntry?.kind === 'episode' && ps.currentEntry.ref?.id === episode.episode_id;
    if (isThisInDock) {
      const nextPlaying = ps.status !== 'playing';
      ps.setPlaying(nextPlaying);
      setPlaying(nextPlaying);
      return;
    }
    const el = audioRef.current;
    if (el && !el.paused) el.pause();
    ps.playEntries(
      [
        withFreshEntryId({
          kind: 'episode',
          ref: { provider: episode.provider, kind: 'episode', id: episode.episode_id },
          recording_id: null,
          release_id: episode.podcast_id,
          title: episode.title,
          version_tag: null,
          artist_display: show?.title || show?.publisher || 'Podcast',
          album_title: show?.title ?? null,
          art: episode.art ?? show?.art ?? null,
          duration_ms: episode.duration_ms,
          explicit: episode.explicit,
        }),
      ],
      0,
      {
        kind: 'podcast',
        scope: 'remote',
        id: episode.podcast_id,
        title: show?.title || episode.title,
      },
    );
    if (prog && !prog.played && prog.position_ms > 0) {
      ps.requestSeek(prog.position_ms / 1000);
    }
    setPlaying(true);
  };

  const handleSkip = (deltaSec: number) => {
    const el = audioRef.current;
    if (!el) return;
    const maxSec = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (durationMs || 0) / 1000;
    const nextSec = Math.max(0, maxSec > 0 ? Math.min(maxSec, el.currentTime + deltaSec) : el.currentTime + deltaSec);
    el.currentTime = nextSec;
    setCurrentMs(Math.round(nextSec * 1000));
  };

  const handleJumpToChapter = async (startMs: number) => {
    const el = audioRef.current;
    if (!el || !audioSrc) return;
    el.currentTime = startMs / 1000;
    setCurrentMs(startMs);
    if (el.paused) {
      try {
        await el.play();
        setPlaying(true);
      } catch {
        setPlaying(false);
      }
    }
  };

  const handleSaveOffline = async () => {
    if (!episode || downloading) return;
    setDownloading(true);
    setDownloadFailed(false);
    try {
      const { blob, mimeType, byteSize } = await fetchEpisodeOfflineBlob(episode.provider, episode.episode_id);
      await commitOfflineEpisode(episode, {
        blob_key: `podcast_ep:${episode.episode_id}`,
        blob,
        mime_type: mimeType,
        byte_size: byteSize,
        sha256: `ep_${episode.episode_id}_${byteSize}`,
      });
    } catch (err) {
      setDownloadFailed(true);
      if (err instanceof MusicCatalogApiError && err.requiresLanPairing) {
        onLanAuthRequired?.();
      }
    } finally {
      setDownloading(false);
    }
  };

  if (loading && !episode) {
    return <MusicScreenState variant="loading" title={t.loading} />;
  }

  if (!episode) {
    return (
      <MusicScreenState
        variant="error"
        title={t.states.errorTitle}
        description={errorMsg || t.states.errorDesc}
        actionLabel={t.back}
        onAction={() => onNavigate({ screen: 'library', tab: 'podcasts' })}
      />
    );
  }

  const artSrc = episode.art?.path || show?.art?.path || null;
  const isPlayed = Boolean(prog?.played);
  const hasOffline = Boolean(episode.offline_blob_key);
  const effectiveDuration = durationMs ?? episode.duration_ms ?? 0;

  return (
    <div className="space-y-6 pb-8 max-w-3xl mx-auto">
      {/* Back to Show Link */}
      <button
        type="button"
        onClick={() =>
          onNavigate({
            screen: 'podcast',
            provider: episode.provider,
            id: episode.podcast_id,
          })
        }
        className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--music-accent-strong)] hover:underline min-h-[40px]"
      >
        <ArrowLeft size={16} />
        {show?.title || pt.goToShow}
      </button>

      {/* Episode Header */}
      <section className="rounded-2xl p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.65))] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex flex-col sm:flex-row gap-5">
        <div className="w-36 h-36 sm:w-44 sm:h-44 rounded-xl overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] flex items-center justify-center mx-auto sm:mx-0">
          <MusicSafeImage
            src={artSrc}
            alt={episode.title}
            className="w-full h-full object-cover"
            fallback={(
              <Mic2 size={44} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            )}
          />
        </div>

        <div className="flex-1 min-w-0 space-y-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            {episode.explicit === true && (
              <span className="inline-flex items-center justify-center w-5 h-5 rounded text-[11px] font-bold bg-[var(--tl-surface-hover,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)]">
                E
              </span>
            )}
            {isPlayed && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-300">
                <CheckCircle2 size={13} />
                {pt.playedBadge}
              </span>
            )}
            {hasOffline && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-300">
                <WifiOff size={12} />
                {pt.savedOffline}
              </span>
            )}
          </div>

          <h1 className="text-xl sm:text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] leading-snug">
            {episode.title}
          </h1>

          <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
            {episode.published_at && (
              <span>{new Date(episode.published_at).toLocaleDateString(language)}</span>
            )}
            {effectiveDuration > 0 && (
              <>
                <span>·</span>
                <span>{formatClock(effectiveDuration)}</span>
              </>
            )}
          </div>

          {/* Secondary Actions */}
          <div className="pt-1 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void markEpisodePlayed(episode.episode_id, episode.podcast_id, !isPlayed, effectiveDuration || null)
              }
              className="min-h-[40px] px-3.5 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
            >
              <CheckCircle2 size={14} />
              {isPlayed ? pt.markUnplayed : pt.markPlayed}
            </button>

            {(hasOffline || (!offlineOnly && episode.can_save_offline)) && (
              <span className="music-slot-wrap">
                <MusicDownloadButton
                  state={downloading ? 'downloading' : hasOffline ? 'complete' : downloadFailed ? 'error' : 'idle'}
                  iconSize={15}
                  disabled={downloading || hasOffline}
                  label={
                    downloading
                      ? pt.downloadingOffline
                      : hasOffline
                        ? (language === 'pt-BR' ? 'Salvo offline' : 'Saved offline')
                        : downloadFailed
                          ? (language === 'pt-BR' ? 'Tentar novamente' : 'Retry')
                          : pt.saveOffline
                  }
                  aria-label={
                    hasOffline
                      ? (language === 'pt-BR' ? 'Salvo offline' : 'Saved offline')
                      : downloadFailed
                        ? (language === 'pt-BR' ? 'Falha ao baixar — tentar novamente' : 'Download failed — retry')
                        : pt.saveOffline
                  }
                  onClick={() => { if (!hasOffline) void handleSaveOffline(); }}
                  className="min-h-[40px] text-xs font-semibold disabled:opacity-75"
                  shellClassName="px-3.5"
                />
              </span>
            )}
            {hasOffline && (
              <button
                type="button"
                onClick={() => void removeOfflineEpisode(episode.episode_id)}
                className="min-h-[40px] px-3.5 rounded-full text-xs font-semibold border border-rose-500/30 text-rose-400 inline-flex items-center gap-1.5"
              >
                <Trash2 size={14} />
                {pt.removeOffline}
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Spoken Audio Transport (-15s / Play / +30s + Speed [0.75..2.5x] + 0.05x fine step) */}
      <section className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.18))] space-y-4">
        <audio
          ref={audioRef}
          src={audioSrc || undefined}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setDurationMs(Math.round(el.duration * 1000));
            }
            if (prog && !prog.played && prog.position_ms > 0) {
              el.currentTime = prog.position_ms / 1000;
            }
          }}
          onTimeUpdate={(e) => {
            const el = e.currentTarget;
            const posMs = Math.round(el.currentTime * 1000);
            setCurrentMs(posMs);
            const now = Date.now();
            if (now - lastCheckpointRef.current >= 15000) {
              lastCheckpointRef.current = now;
              const dur = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : episode.duration_ms;
              void updatePodcastProgress(episode.episode_id, episode.podcast_id, posMs, dur);
            }
          }}
          onPause={(e) => {
            setPlaying(false);
            const el = e.currentTarget;
            const posMs = Math.round(el.currentTime * 1000);
            const dur = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : episode.duration_ms;
            void updatePodcastProgress(episode.episode_id, episode.podcast_id, posMs, dur);
          }}
          onPlay={() => setPlaying(true)}
          onEnded={() => {
            setPlaying(false);
            void markEpisodePlayed(episode.episode_id, episode.podcast_id, true, effectiveDuration || null);
          }}
        />

        {/* Scrubber */}
        <div className="space-y-1.5">
          <input
            type="range"
            min={0}
            max={Math.max(1000, effectiveDuration)}
            value={Math.min(currentMs, Math.max(1000, effectiveDuration))}
            disabled={!audioSrc}
            onChange={(e) => {
              const ms = Number(e.target.value);
              setCurrentMs(ms);
              if (audioRef.current) audioRef.current.currentTime = ms / 1000;
            }}
            aria-label={episode.title}
            className="w-full accent-[var(--tl-accent,#38bdf8)] cursor-pointer"
          />
          <div className="flex justify-between text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)]">
            <span>{formatClock(currentMs)}</span>
            <span>{formatClock(effectiveDuration)}</span>
          </div>
        </div>

        {/* Main Spoken Controls */}
        <div
          data-music-wave-host="episode-transport"
          className="relative flex items-center justify-center gap-4"
        >
          <span className="music-slot-wrap relative z-10">
            <button
              type="button"
              disabled={!audioSrc}
              onClick={() => handleSkip(-15)}
              aria-label={pt.rewind15}
              className="music-tier1 min-w-[48px] min-h-[48px] px-3 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1 text-xs font-mono font-bold disabled:opacity-40"
            >
              <RotateCcw size={16} />
              15s
            </button>
          </span>

          <span className="music-slot-wrap relative z-10">
            <MusicPlayButton
              disabled={!audioSrc}
              onClick={() => void handleTogglePlay()}
              aria-label={playing ? 'Pause' : 'Play'}
              aria-pressed={playing}
              iconSize={24}
              className="w-14 h-14 disabled:opacity-40"
            />
          </span>

          <span className="music-slot-wrap relative z-10">
            <button
              type="button"
              disabled={!audioSrc}
              onClick={() => handleSkip(30)}
              aria-label={pt.forward30}
              className="music-tier1 min-w-[48px] min-h-[48px] px-3 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1 text-xs font-mono font-bold disabled:opacity-40"
            >
              30s
              <RotateCw size={16} />
            </button>
          </span>
        </div>

        {/* Speed Selector (Presets + 0.05x fine step) */}
        <div className="pt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.12))] flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
            <Gauge size={14} />
            {pt.speedLabel}: <span className="font-mono text-[var(--tl-text-primary,#f1f5f9)]">{speed.toFixed(2).replace(/\.00$/, '')}×</span>
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setSpokenSpeed(speedKey, Math.max(0.5, Number((speed - 0.05).toFixed(2))))}
              className="music-tier1 h-9 px-2 rounded-lg text-xs font-mono leading-tight inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
            >
              −0.05
            </button>
            <select
              aria-label={pt.speedLabel}
              value={speed}
              onChange={(event) => setSpokenSpeed(speedKey, Number(event.target.value))}
              className="h-9 px-2 rounded-lg text-xs font-mono font-semibold leading-tight bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              {!SPEED_PRESETS.some((preset) => preset === speed) && <option value={speed}>{speed}×</option>}
              {SPEED_PRESETS.map((preset) => <option key={preset} value={preset}>{preset}×</option>)}
            </select>
            <button
              type="button"
              onClick={() => setSpokenSpeed(speedKey, Math.min(3.0, Number((speed + 0.05).toFixed(2))))}
              className="music-tier1 h-9 px-2 rounded-lg text-xs font-mono leading-tight inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.2))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
            >
              +0.05
            </button>
          </div>
        </div>
      </section>

      {/* Clickable Chapters (only rendered when provided by publisher) */}
      {episode.chapters.length > 0 && (
        <section className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2.5">
          <h2 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
            <ListOrdered size={16} />
            {pt.chaptersTitle}
          </h2>
          <div className="space-y-1">
            {episode.chapters.map((ch, idx) => {
              const nextStart = episode.chapters[idx + 1]?.start_ms ?? Number.MAX_SAFE_INTEGER;
              const isActive = currentMs >= ch.start_ms && currentMs < nextStart;
              return (
                <button
                  key={`${ch.start_ms}-${idx}`}
                  type="button"
                  onClick={() => void handleJumpToChapter(ch.start_ms)}
                  className={`w-full min-h-[44px] px-3 py-2 rounded-xl flex items-center justify-between gap-3 text-left transition-colors ${
                    isActive
                      ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] text-[var(--music-accent-strong)]'
                      : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] text-[var(--tl-text-primary,#f1f5f9)]'
                  }`}
                >
                  <span className="text-sm font-medium truncate">{ch.title}</span>
                  <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                    {formatClock(ch.start_ms)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Safe Episode Description */}
      {episode.description && (
        <section className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.5))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2">
          <h2 className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pt.descriptionTitle}</h2>
          <p className="text-sm text-[var(--tl-text-secondary,#94a3b8)] leading-relaxed whitespace-pre-line">
            {episode.description}
          </p>
        </section>
      )}
    </div>
  );
};
