import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Loader2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { dedupeCoverCandidates } from '../../../services/musicCoverArt';
import {
  parseArtistDisplayFallback,
  resolveEntryArtistCredits,
  type ArtistCreditItem,
} from '../../../services/musicArtistLinks';
import { isIosWebKit, needsWebAudioDsp } from '../../../services/musicAudioGraph';
import { triggerHaptic } from '../../../services/haptics';
import { MusicCoverMosaic } from '../hub/parts/MusicCoverMosaic';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import { MusicArtistPickerSheet } from '../hub/parts/MusicArtistPickerSheet';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';
import { musicConnectClient, type ConnectUiState } from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';
import { NotificationMusicVolumeRow } from './NotificationMusicVolumeRow';

function formatClock(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

export interface NotificationMusicCardProps {
  isEn: boolean;
  onCloseDrawer: () => void;
}

/**
 * Live iOS Lock Screen / Notification Center-inspired Now Playing card.
 * Pinned at the top of NotificationDrawer whenever the user closes the bottom
 * mini-player while music is actively playing.
 */
export const NotificationMusicCard: React.FC<NotificationMusicCardProps> = ({
  isEn,
  onCloseDrawer,
}) => {
  const minimized = useMusicPlayerStore((s) => s.minimizedToNotificationCenter);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const status = useMusicPlayerStore((s) => s.status);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);
  const eqEnabled = useMusicPreferencesStore((s) => s.eqEnabled);
  const eqBands = useMusicPreferencesStore((s) => s.eqBands);
  const monoAudio = useMusicPreferencesStore((s) => s.monoAudio);
  const balance = useMusicPreferencesStore((s) => s.balance);
  const loudnessMode = useMusicPreferencesStore((s) => s.loudnessMode);
  const crossfadeSeconds = useMusicPreferencesStore((s) => s.crossfadeSeconds);
  const immersiveSpectrum = useMusicPreferencesStore((s) => s.immersiveSpectrum);
  const setMinimizedToNotificationCenter = useMusicPlayerStore(
    (s) => s.setMinimizedToNotificationCenter,
  );
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);
  const dismissPlayer = useMusicPlayerStore((s) => s.dismissPlayer);
  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const [currentTimeSec, setCurrentTimeSec] = useState<number>(() => getPlaybackTimeSec());
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const [remoteNowMs, setRemoteNowMs] = useState<number>(() => Date.now());
  const [draggingSec, setDraggingSec] = useState<number | null>(null);
  const [pendingSeekSec, setPendingSeekSec] = useState<number | null>(null);
  const [pickerArtists, setPickerArtists] = useState<ArtistCreditItem[] | null>(null);

  useEffect(() => {
    if (safeModeLocked) setPickerArtists(null);
  }, [safeModeLocked]);
  const scrubberTrackRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const draggingSecRef = useRef<number | null>(null);
  const pendingSeekTimerRef = useRef<number | null>(null);

  const isRemote = connectMode === 'remote_controlling' && Boolean(remoteDeviceId);
  const controlledDevice = isRemote
    ? getRemoteControlledDevice(connectUi, remoteDeviceId)
    : null;

  useEffect(() => subscribePlaybackTime(setCurrentTimeSec), []);
  useEffect(() => {
    setConnectUi(musicConnectClient.getState());
    return musicConnectClient.subscribe(setConnectUi);
  }, []);

  useEffect(() => {
    if (!isRemote || !controlledDevice?.is_playing) return;
    setRemoteNowMs(Date.now());
    const id = window.setInterval(() => setRemoteNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [isRemote, controlledDevice?.is_playing, controlledDevice?.received_at_ms]);

  const localCover = useMusicPlayerCover(
    minimized && !isRemote ? currentEntry : null,
    isEn ? 'en-US' : 'pt-BR',
  );

  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const liveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const safeDuration =
    effectiveDurationSec && effectiveDurationSec > 0 ? effectiveDurationSec : 0;

  useEffect(() => {
    if (pendingSeekSec !== null && Math.abs(liveTimeSec - pendingSeekSec) <= 2.0) {
      setPendingSeekSec(null);
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
        pendingSeekTimerRef.current = null;
      }
    }
  }, [liveTimeSec, pendingSeekSec]);

  useEffect(() => {
    return () => {
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
    };
  }, []);

  const commitSeek = useCallback(
    (targetSec: number) => {
      if (safeDuration <= 0) return;
      const clamped = Math.max(0, Math.min(safeDuration, targetSec));
      setPendingSeekSec(clamped);
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
      pendingSeekTimerRef.current = window.setTimeout(() => {
        pendingSeekTimerRef.current = null;
        setPendingSeekSec(null);
      }, 1200);
      musicTransport.seek(clamped);
    },
    [safeDuration],
  );

  const clientXToSec = useCallback(
    (clientX: number): number => {
      const el = scrubberTrackRef.current;
      if (!el || safeDuration <= 0) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * safeDuration;
    },
    [safeDuration],
  );

  const finishScrub = useCallback(
    (commit: boolean, finalClientX?: number) => {
      if (activePointerIdRef.current === null && draggingSecRef.current === null) return;
      const finalSec =
        typeof finalClientX === 'number'
          ? clientXToSec(finalClientX)
          : draggingSecRef.current;
      activePointerIdRef.current = null;
      draggingSecRef.current = null;
      setDraggingSec(null);
      if (commit && typeof finalSec === 'number' && Number.isFinite(finalSec)) {
        commitSeek(finalSec);
      }
    },
    [clientXToSec, commitSeek],
  );

  useEffect(() => {
    if (draggingSec === null) return;
    const onGlobalUp = (e: PointerEvent) => finishScrub(true, e.clientX);
    const onGlobalCancel = () => finishScrub(false);
    window.addEventListener('pointerup', onGlobalUp, true);
    window.addEventListener('pointercancel', onGlobalCancel, true);
    window.addEventListener('blur', onGlobalCancel);
    return () => {
      window.removeEventListener('pointerup', onGlobalUp, true);
      window.removeEventListener('pointercancel', onGlobalCancel, true);
      window.removeEventListener('blur', onGlobalCancel);
    };
  }, [draggingSec !== null, finishScrub]);

  if (!minimized || (!currentEntry && !isRemote)) return null;

  const effectiveStatus = isRemote
    ? controlledDevice?.is_playing
      ? 'playing'
      : 'paused'
    : status;
  const isPlaying = effectiveStatus === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');

  const shownTimeSec =
    draggingSec !== null
      ? draggingSec
      : pendingSeekSec !== null
        ? pendingSeekSec
        : liveTimeSec;
  const progressPct = safeDuration > 0 ? Math.min(100, Math.max(0, (shownTimeSec / safeDuration) * 100)) : 0;
  const remainingSec = safeDuration > 0 ? Math.max(0, safeDuration - shownTimeSec) : null;
  const effectiveVolume = isRemote
    ? typeof controlledDevice?.volume === 'number'
      ? controlledDevice.volume
      : 0.9
    : volume;
  const effectiveMuted = isRemote ? Boolean(controlledDevice?.muted) : muted;
  const dspActive = needsWebAudioDsp(
    { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
    crossfadeSeconds,
    immersiveSpectrum,
    isIosWebKit(),
  );

  const displayTitle = isRemote
    ? controlledDevice?.current_title || remoteDeviceName || (isEn ? 'Remote playback' : 'Reprodução remota')
    : currentEntry!.version_tag
      ? `${currentEntry!.title} (${currentEntry!.version_tag})`
      : currentEntry!.title;

  const displayArtist = isRemote
    ? controlledDevice?.current_title
      ? controlledDevice.current_artist || remoteDeviceName || ''
      : ''
    : currentEntry!.artist_display;

  const isSpoken = !isRemote && Boolean(currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter'));
  const cardArtistCredits = isRemote
    ? (controlledDevice?.current_title && controlledDevice.current_artist
        ? parseArtistDisplayFallback(controlledDevice.current_artist).all
        : [])
    : resolveEntryArtistCredits(currentEntry, recordings, savedArtists).all;
  const cardArtistDisabled =
    safeModeLocked || isSpoken || (isRemote && !controlledDevice?.current_title);

  const coverCandidates = isRemote
    ? dedupeCoverCandidates([controlledDevice?.cover_url || null])
    : dedupeCoverCandidates([localCover]);

  const handleRestoreMiniPlayer = () => {
    setMinimizedToNotificationCenter(false);
    onCloseDrawer();
  };

  const handleOpenNowPlaying = () => {
    setMinimizedToNotificationCenter(false);
    setNowPlayingOpen(true);
    onCloseDrawer();
  };

  const handleStopCompletely = () => {
    if (isRemote) {
      setConnectState('local', null, null);
      setMinimizedToNotificationCenter(false);
      return;
    }
    musicConnectClient.clearAwaitingGesture();
    dismissPlayer();
  };

  return (
    <section
      data-notification-music-card="true"
      aria-label={isEn ? 'Now playing' : 'Tocando agora'}
      className="relative overflow-hidden rounded-2xl border p-3.5 shadow-lg backdrop-blur-xl"
      style={{
        background:
          'linear-gradient(155deg, color-mix(in srgb, var(--tl-accent, #38bdf8) 14%, var(--tl-surface-elevated, #111827)) 0%, color-mix(in srgb, var(--tl-surface, #0b0f19) 92%, transparent) 100%)',
        borderColor: 'color-mix(in srgb, var(--tl-accent, #38bdf8) 32%, var(--tl-border, rgba(148,163,184,0.2)))',
      }}
    >
      {/* Top row: artwork + track info + live waveform */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={handleOpenNowPlaying}
          className="shrink-0 rounded-xl overflow-hidden shadow-md ring-1 ring-white/10 active:scale-95 transition-transform"
          title={isEn ? 'Open Now Playing' : 'Abrir Tocando Agora'}
          aria-label={isEn ? 'Open Now Playing' : 'Abrir Tocando Agora'}
        >
          <MusicCoverMosaic
            covers={coverCandidates}
            alt={displayTitle}
            sizeClass="w-12 h-12"
            roundedClass="rounded-xl"
            iconSize={20}
          />
        </button>

        <div className="flex-1 min-w-0 text-left" title={displayTitle}>
          <button
            type="button"
            onClick={handleOpenNowPlaying}
            className="block w-full text-left text-sm font-bold text-slate-100 truncate leading-snug"
          >
            {displayTitle}
          </button>
          <MusicArtistLinks
            credits={cardArtistCredits}
            fallbackText={displayArtist || (isEn ? 'Playing in background' : 'Tocando em segundo plano')}
            mode="compact-row"
            disabled={cardArtistDisabled}
            className="text-xs text-slate-300/80 leading-snug mt-0.5"
            onOpenPicker={setPickerArtists}
            onBeforeNavigate={onCloseDrawer}
          />
        </div>

        <div
          className="notif-card-waveform shrink-0"
          data-paused={isPlaying || playPending ? undefined : 'true'}
          aria-hidden="true"
        >
          <span className="notif-card-wave-bar" />
          <span className="notif-card-wave-bar" />
          <span className="notif-card-wave-bar" />
          <span className="notif-card-wave-bar" />
          <span className="notif-card-wave-bar" />
        </div>
      </div>

      {/* Progress scrubber + iOS-style elapsed / -remaining timestamps */}
      <div className="mt-3">
        <div
          ref={scrubberTrackRef}
          role="slider"
          tabIndex={safeDuration > 0 ? 0 : -1}
          aria-label={isEn ? 'Seek track position' : 'Posição da música'}
          aria-valuemin={0}
          aria-valuemax={Math.round(safeDuration)}
          aria-valuenow={Math.round(shownTimeSec)}
          aria-disabled={safeDuration <= 0}
          onPointerDown={(e) => {
            if (safeDuration <= 0 || e.button !== 0) return;
            e.preventDefault();
            activePointerIdRef.current = e.pointerId;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // Ignore
            }
            const sec = clientXToSec(e.clientX);
            draggingSecRef.current = sec;
            setDraggingSec(sec);
          }}
          onPointerMove={(e) => {
            if (activePointerIdRef.current !== e.pointerId) return;
            const sec = clientXToSec(e.clientX);
            draggingSecRef.current = sec;
            setDraggingSec(sec);
          }}
          onPointerUp={(e) => {
            if (activePointerIdRef.current !== e.pointerId) return;
            try {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // Ignore
            }
            finishScrub(true, e.clientX);
          }}
          onPointerCancel={(e) => {
            if (activePointerIdRef.current !== e.pointerId) return;
            finishScrub(false);
          }}
          onLostPointerCapture={() => {
            if (activePointerIdRef.current !== null) {
              finishScrub(true);
            }
          }}
          onKeyDown={(e) => {
            if (safeDuration <= 0) return;
            if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              commitSeek(shownTimeSec + 5);
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              commitSeek(shownTimeSec - 5);
            } else if (e.key === 'Home') {
              e.preventDefault();
              commitSeek(0);
            } else if (e.key === 'End') {
              e.preventDefault();
              commitSeek(safeDuration);
            }
          }}
          className={`group relative h-5 flex items-center touch-none select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/70 rounded ${
            safeDuration > 0 ? 'cursor-pointer' : 'cursor-default opacity-60'
          }`}
        >
          <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
            <div
              className={`h-full rounded-full ${draggingSec !== null ? '' : 'transition-[width] duration-150'}`}
              style={{
                width: `${progressPct}%`,
                background: 'var(--tl-accent, #38bdf8)',
              }}
            />
          </div>
          {safeDuration > 0 && (
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white shadow ring-2 ring-brand-400/70 transition-opacity ${
                draggingSec !== null ? 'opacity-100 scale-110' : 'opacity-0 group-hover:opacity-100'
              }`}
              style={{ left: `${progressPct}%` }}
            />
          )}
        </div>
        <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-300/75 mt-0.5">
          <span>{formatClock(shownTimeSec)}</span>
          <span>{remainingSec !== null ? `-${formatClock(remainingSec)}` : '--:--'}</span>
        </div>
      </div>

      {/* Transport row: Restore bottom bar | Prev / Play-Pause / Next | Stop & Close */}
      <div className="mt-2 flex items-center justify-between gap-1">
        <button
          type="button"
          onClick={handleRestoreMiniPlayer}
          className="w-10 h-10 rounded-full inline-flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/10 active:scale-95 transition-all"
          title={isEn ? 'Restore bottom player bar' : 'Restaurar barra do player'}
          aria-label={isEn ? 'Restore bottom player bar' : 'Restaurar barra do player'}
        >
          <ArrowDownToLine size={16} />
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => musicTransport.previous(liveTimeSec)}
            className="w-11 h-11 rounded-full inline-flex items-center justify-center text-slate-100 hover:bg-white/10 active:scale-95 transition-all"
            title={isEn ? 'Previous track' : 'Faixa anterior'}
            aria-label={isEn ? 'Previous track' : 'Faixa anterior'}
          >
            <SkipBack size={20} fill="currentColor" />
          </button>

          <button
            type="button"
            onClick={() => musicTransport.togglePlay()}
            className="w-11 h-11 rounded-full inline-flex items-center justify-center text-white active:scale-95 transition-all shadow-md"
            style={{
              background: 'var(--tl-accent, #38bdf8)',
              color: 'var(--tl-accent-contrast, #0b0f19)',
            }}
            title={isPlaying ? (isEn ? 'Pause' : 'Pausar') : (isEn ? 'Play' : 'Reproduzir')}
            aria-label={isPlaying ? (isEn ? 'Pause' : 'Pausar') : (isEn ? 'Play' : 'Reproduzir')}
          >
            {playPending ? (
              <Loader2 size={20} className="animate-spin" />
            ) : isPlaying ? (
              <Pause size={20} fill="currentColor" />
            ) : (
              <Play size={20} fill="currentColor" className="translate-x-[1px]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => musicTransport.next()}
            className="w-11 h-11 rounded-full inline-flex items-center justify-center text-slate-100 hover:bg-white/10 active:scale-95 transition-all"
            title={isEn ? 'Next track' : 'Próxima faixa'}
            aria-label={isEn ? 'Next track' : 'Próxima faixa'}
          >
            <SkipForward size={20} fill="currentColor" />
          </button>
        </div>

        <button
          type="button"
          onClick={handleStopCompletely}
          className="w-10 h-10 rounded-full inline-flex items-center justify-center text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 active:scale-95 transition-all"
          title={isEn ? 'Stop music and close' : 'Parar música e fechar'}
          aria-label={isEn ? 'Stop music and close' : 'Parar música e fechar'}
        >
          <X size={16} />
        </button>
      </div>

      {/* Volume */}
      <NotificationMusicVolumeRow
        volume={effectiveVolume}
        muted={effectiveMuted}
        isEn={isEn}
        isRemote={isRemote}
        dspActive={dspActive}
        onHaptic={triggerHaptic}
        onSetVolume={(vol) => musicTransport.setVolume(vol)}
        onToggleMute={() => musicTransport.toggleMute()}
      />

      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : pickerArtists}
        onClose={() => setPickerArtists(null)}
        onBeforeNavigate={onCloseDrawer}
      />
    </section>
  );
};
