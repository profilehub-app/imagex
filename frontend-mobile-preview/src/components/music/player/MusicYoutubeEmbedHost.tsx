/**
 * Persistent single-instance Official YouTube IFrame Player Host (Etapa 2).
 *
 * Mounted once at the global app shell alongside MusicNowPlaying & MusicPlayerBar.
 * NEVER uses React Portal reparenting (which reloads iframes across browsers):
 * - When MusicNowPlaying is open and its placeholder slot (`[data-music-yt-stage-slot="true"]`)
 *   is measurable, positions itself over that slot via `position: fixed`.
 * - When MusicNowPlaying is closed, docks cleanly above MusicPlayerBar as a visible
 *   floating player with viewport strictly >= 200×200px (YouTube ToS compliant).
 *
 * Activates ONLY when `youtubeEmbedFallback` is set after verified
 * `HTTP 503 + X-ImageX-Stream-Error: stream_bot_check`.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, Maximize2, X } from 'lucide-react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { translations } from '../../../i18n/translations';
import { loadYouTubeIframeApi, type YTPlayerInstance } from '../../../services/youtubeIframeApiLoader';
import { publishPlaybackTime } from './MusicAudioEngine';

interface StageRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const MIN_TOS_PX = 200;

export const MusicYoutubeEmbedHost: React.FC = () => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const pt = (translations[language]?.musicHub || translations['pt-BR'].musicHub).player;

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const generation = useMusicPlayerStore((s) => s.generation);
  const status = useMusicPlayerStore((s) => s.status);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const seekRequestSec = useMusicPlayerStore((s) => s.seekRequestSec);
  const seekRequestNonce = useMusicPlayerStore((s) => s.seekRequestNonce);
  const nowPlayingOpen = useMusicPlayerStore((s) => s.nowPlayingOpen);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const youtubeEmbedFallback = useMusicPlayerStore((s) => s.youtubeEmbedFallback);

  const setStatus = useMusicPlayerStore((s) => s.setStatus);
  const setPlaybackMeta = useMusicPlayerStore((s) => s.setPlaybackMeta);
  const clearSeekRequest = useMusicPlayerStore((s) => s.clearSeekRequest);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const clearYouTubeEmbedFallback = useMusicPlayerStore((s) => s.clearYouTubeEmbedFallback);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const safeModeLocked = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, false));

  const isActive = Boolean(
    youtubeEmbedFallback &&
      youtubeEmbedFallback.reason === 'stream_bot_check' &&
      currentEntry &&
      currentEntry.entry_id === youtubeEmbedFallback.entryId &&
      !safeModeLocked &&
      !offlineModeManual &&
      connectMode !== 'remote_controlling',
  );
  const activeVideoId = isActive ? youtubeEmbedFallback!.videoId : null;
  const activeEntryId = isActive ? youtubeEmbedFallback!.entryId : null;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  const playerReadyRef = useRef(false);
  const activeGenRef = useRef(generation);
  activeGenRef.current = generation;
  const isApplyingStoreCommandRef = useRef(false);
  const progressTimerRef = useRef<number | null>(null);

  const [embedErrorCode, setEmbedErrorCode] = useState<number | 'load_failed' | null>(null);
  const [tapToPlayHint, setTapToPlayHint] = useState(false);
  const [stageRect, setStageRect] = useState<StageRect | null>(null);

  // Measure the MusicNowPlaying stage placeholder slot when Now Playing is open.
  useEffect(() => {
    if (!isActive || !nowPlayingOpen) {
      setStageRect(null);
      return;
    }

    let rafId = 0;
    let ro: ResizeObserver | null = null;
    let observedEl: HTMLElement | null = null;

    const measure = () => {
      const slot = document.querySelector<HTMLElement>('[data-music-yt-stage-slot="true"]');
      if (!slot) {
        setStageRect(null);
        return;
      }
      if (slot !== observedEl) {
        ro?.disconnect();
        observedEl = slot;
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(() => measure());
          ro.observe(slot);
        }
      }
      const rect = slot.getBoundingClientRect();
      if (rect.width >= MIN_TOS_PX && rect.height >= MIN_TOS_PX) {
        setStageRect({
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      } else {
        setStageRect(null);
      }
    };

    const scheduleMeasure = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(measure);
    };

    scheduleMeasure();
    const settleTimer = window.setTimeout(measure, 120);
    const settleTimer2 = window.setTimeout(measure, 360);
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('scroll', scheduleMeasure, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      window.clearTimeout(settleTimer2);
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', scheduleMeasure, true);
      ro?.disconnect();
    };
  }, [isActive, nowPlayingOpen]);

  // Mount & manage the single YT.Player instance for the active fallback track.
  useEffect(() => {
    if (!isActive || !activeVideoId || !activeEntryId) {
      return;
    }

    let cancelled = false;
    let tapHintTimer: number | null = null;
    const snapGen = generation;
    const snapEntryId = activeEntryId;
    setEmbedErrorCode(null);
    setTapToPlayHint(false);
    playerReadyRef.current = false;

    const clearProgressTimer = () => {
      if (progressTimerRef.current !== null) {
        window.clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };

    const startProgressTimer = (player: YTPlayerInstance) => {
      clearProgressTimer();
      progressTimerRef.current = window.setInterval(() => {
        if (cancelled || activeGenRef.current !== snapGen) {
          clearProgressTimer();
          return;
        }
        try {
          const cur = player.getCurrentTime();
          const dur = player.getDuration();
          if (Number.isFinite(cur) && cur >= 0) {
            publishPlaybackTime(cur);
          }
          if (Number.isFinite(dur) && dur > 0) {
            setPlaybackMeta({ durationSec: dur, seekable: true });
          }
        } catch {
          // Player may be tearing down
        }
      }, 300);
    };

    void loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || activeGenRef.current !== snapGen) return;
        const mountHost = containerRef.current;
        if (!mountHost) return;

        // Clean container before instantiating YT.Player
        mountHost.innerHTML = '';
        const targetDiv = document.createElement('div');
        targetDiv.style.width = '100%';
        targetDiv.style.height = '100%';
        mountHost.appendChild(targetDiv);

        const origin =
          typeof window !== 'undefined' &&
          (window.location.protocol === 'http:' || window.location.protocol === 'https:')
            ? window.location.origin
            : undefined;

        const player = new YT.Player(targetDiv, {
          width: '100%',
          height: '100%',
          videoId: activeVideoId,
          playerVars: {
            enablejsapi: 1,
            playsinline: 1,
            controls: 1,
            rel: 0,
            modestbranding: 1,
            ...(origin ? { origin } : {}),
          },
          events: {
            onReady: (ev) => {
              if (cancelled || activeGenRef.current !== snapGen) return;
              playerReadyRef.current = true;
              try {
                const iframe = ev.target.getIframe();
                if (iframe) {
                  iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
                  iframe.setAttribute(
                    'allow',
                    'autoplay; encrypted-media; picture-in-picture; fullscreen',
                  );
                }
              } catch {
                // Ignore attribute errors
              }

              const ps = useMusicPlayerStore.getState();
              try {
                ev.target.setVolume(Math.round(ps.volume * 100));
                if (ps.muted) ev.target.mute();
                else ev.target.unMute();
                const dur = ev.target.getDuration();
                if (Number.isFinite(dur) && dur > 0) {
                  setPlaybackMeta({ durationSec: dur, seekable: true });
                }
              } catch {
                // Ignore initial volume/meta errors
              }

              // Gently attempt playback; if iOS Safari or autoplay policy blocks it,
              // stay honest in 'paused' state and show a subtle tap-to-play hint.
              try {
                isApplyingStoreCommandRef.current = true;
                ev.target.playVideo();
              } catch {
                // Autoplay blocked
              } finally {
                window.setTimeout(() => {
                  isApplyingStoreCommandRef.current = false;
                }, 150);
              }

              tapHintTimer = window.setTimeout(() => {
                if (cancelled || activeGenRef.current !== snapGen) return;
                try {
                  const st = ev.target.getPlayerState();
                  if (st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.BUFFERING) {
                    setTapToPlayHint(true);
                  }
                } catch {
                  // Ignore
                }
              }, 1500);
            },
            onStateChange: (ev) => {
              if (cancelled || activeGenRef.current !== snapGen) return;
              const st = ev.data;
              if (st === YT.PlayerState.PLAYING) {
                setTapToPlayHint(false);
                startProgressTimer(ev.target);
                if (!isApplyingStoreCommandRef.current) {
                  setStatus('playing', null);
                }
              } else if (st === YT.PlayerState.PAUSED) {
                clearProgressTimer();
                if (!isApplyingStoreCommandRef.current) {
                  setStatus('paused', null);
                }
              } else if (st === YT.PlayerState.BUFFERING) {
                setTapToPlayHint(false);
                clearProgressTimer();
              } else if (st === YT.PlayerState.ENDED) {
                clearProgressTimer();
                const psBefore = useMusicPlayerStore.getState();
                if (psBefore.generation !== snapGen) return;
                const nextEntry = psBefore.nextTrack(true);
                const psAfter = useMusicPlayerStore.getState();
                // Handle repeat === 'one': nextTrack(true) keeps the same entry_id and sets status='playing'
                if (
                  nextEntry &&
                  psAfter.currentEntry?.entry_id === snapEntryId &&
                  psAfter.status === 'playing' &&
                  psAfter.sleepTimerMode !== 'end_of_item'
                ) {
                  try {
                    isApplyingStoreCommandRef.current = true;
                    ev.target.seekTo(0, true);
                    ev.target.playVideo();
                    publishPlaybackTime(0);
                  } catch {
                    // Ignore replay error
                  } finally {
                    window.setTimeout(() => {
                      isApplyingStoreCommandRef.current = false;
                    }, 150);
                  }
                }
              }
            },
            onError: (ev) => {
              if (cancelled || activeGenRef.current !== snapGen) return;
              clearProgressTimer();
              setTapToPlayHint(false);
              const errCode = typeof ev.data === 'number' ? ev.data : 150;
              setEmbedErrorCode(errCode);
              useMusicPlayerStore.getState().setYouTubeEmbedFailure({
                entryId: snapEntryId,
                videoId: activeVideoId,
                code: errCode,
              });
              setStatus('paused', null);
            },
          },
        });
        playerRef.current = player;
      })
      .catch(() => {
        if (cancelled || activeGenRef.current !== snapGen) return;
        setEmbedErrorCode('load_failed');
        useMusicPlayerStore.getState().setYouTubeEmbedFailure({
          entryId: snapEntryId,
          videoId: activeVideoId,
          code: 'load_failed',
        });
        setStatus('paused', null);
      });

    return () => {
      cancelled = true;
      if (tapHintTimer !== null) window.clearTimeout(tapHintTimer);
      clearProgressTimer();
      playerReadyRef.current = false;
      const p = playerRef.current;
      playerRef.current = null;
      if (p) {
        try {
          p.stopVideo();
        } catch {
          // Ignore teardown error
        }
        try {
          p.destroy();
        } catch {
          // Ignore teardown error
        }
      }
      if (containerRef.current) {
        containerRef.current.innerHTML = '';
      }
    };
  }, [isActive, activeVideoId, activeEntryId, generation, setPlaybackMeta, setStatus]);

  // Sync store play/pause commands -> YT.Player (with anti-echo guard)
  useEffect(() => {
    if (!isActive || !playerReadyRef.current || !playerRef.current) return;
    const p = playerRef.current;
    try {
      const ytState = p.getPlayerState();
      if (status === 'playing' && ytState !== 1 && ytState !== 3) {
        isApplyingStoreCommandRef.current = true;
        p.playVideo();
        window.setTimeout(() => {
          isApplyingStoreCommandRef.current = false;
        }, 150);
      } else if ((status === 'paused' || status === 'idle' || status === 'ended') && ytState === 1) {
        isApplyingStoreCommandRef.current = true;
        p.pauseVideo();
        window.setTimeout(() => {
          isApplyingStoreCommandRef.current = false;
        }, 150);
      }
    } catch {
      isApplyingStoreCommandRef.current = false;
    }
  }, [isActive, status]);

  // Sync store volume & mute -> YT.Player
  useEffect(() => {
    if (!isActive || !playerReadyRef.current || !playerRef.current) return;
    const p = playerRef.current;
    try {
      p.setVolume(Math.round(volume * 100));
      if (muted) p.mute();
      else p.unMute();
    } catch {
      // Ignore volume sync errors
    }
  }, [isActive, volume, muted]);

  // Sync store seek requests -> YT.Player
  useEffect(() => {
    if (!isActive || seekRequestSec === null) return;
    const p = playerRef.current;
    if (p && playerReadyRef.current) {
      try {
        p.seekTo(seekRequestSec, true);
        publishPlaybackTime(seekRequestSec);
      } catch {
        // Ignore seek errors
      }
    }
    clearSeekRequest();
  }, [isActive, seekRequestSec, seekRequestNonce, clearSeekRequest]);

  if (!isActive || !activeVideoId) return null;

  const isDocked = !nowPlayingOpen || !stageRect;
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(activeVideoId)}`;

  return (
    <div
      data-music-yt-embed-host={isDocked ? 'dock' : 'stage'}
      style={
        isDocked
          ? undefined
          : {
              position: 'fixed',
              top: `${stageRect.top}px`,
              left: `${stageRect.left}px`,
              width: `${Math.max(MIN_TOS_PX, stageRect.width)}px`,
              height: `${Math.max(MIN_TOS_PX, stageRect.height)}px`,
            }
      }
      className={
        isDocked
          ? 'fixed right-3 sm:right-4 bottom-[calc(88px+env(safe-area-inset-bottom,0px))] sm:bottom-24 z-40 w-[260px] sm:w-[320px] min-w-[200px] rounded-2xl overflow-hidden bg-[var(--tl-surface-elevated,#111827)]/95 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] shadow-2xl backdrop-blur-xl flex flex-col'
          : 'z-[55] rounded-2xl overflow-hidden bg-black border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-xl flex flex-col'
      }
    >
      {isDocked && (
        <div className="h-9 px-2.5 flex items-center justify-between gap-2 border-b border-[var(--tl-border,rgba(148,163,184,0.16))] bg-[var(--tl-bg,#0b0f19)]/80 shrink-0">
          <span className="text-[11px] font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
            {currentEntry?.title || pt.youtubeFallbackActiveBanner}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setNowPlayingOpen(true)}
              aria-label={pt.youtubeFallbackReopenVideo}
              title={pt.youtubeFallbackReopenVideo}
              className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
            >
              <Maximize2 size={13} />
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus('paused', null);
                clearYouTubeEmbedFallback();
              }}
              aria-label={pt.youtubeFallbackCloseDock}
              title={pt.youtubeFallbackCloseDock}
              className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Strictly >= 200x200px visible viewport in both stage and dock (YouTube ToS) */}
      <div
        className={
          isDocked
            ? 'relative w-full h-[200px] min-w-[200px] min-h-[200px] bg-black'
            : 'relative w-full h-full min-w-[200px] min-h-[200px] bg-black'
        }
      >
        <div ref={containerRef} className="w-full h-full" />

        {embedErrorCode !== null && (
          <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center gap-2.5 p-4 text-center">
            <p className="text-xs font-medium text-slate-200 max-w-[260px]">
              {embedErrorCode === 'load_failed'
                ? pt.youtubeFallbackLoadError
                : pt.youtubeFallbackEmbedBlocked}
            </p>
            <a
              href={watchUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] hover:opacity-90 transition-opacity"
            >
              <ExternalLink size={12} aria-hidden="true" />
              {pt.youtubeFallbackOpenOnYoutube}
            </a>
          </div>
        )}

        {tapToPlayHint && embedErrorCode === null && (
          <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-full bg-black/75 border border-white/20 text-[11px] font-medium text-white whitespace-nowrap">
            {pt.youtubeFallbackTapToPlay}
          </div>
        )}
      </div>
    </div>
  );
};
