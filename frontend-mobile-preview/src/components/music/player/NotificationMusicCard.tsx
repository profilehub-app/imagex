import React, { useEffect, useState } from 'react';
import { ArrowDownToLine, Loader2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { dedupeCoverCandidates } from '../../../services/musicCoverArt';
import { MusicCoverMosaic } from '../hub/parts/MusicCoverMosaic';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';
import { musicConnectClient, type ConnectUiState } from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';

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
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);
  const setMinimizedToNotificationCenter = useMusicPlayerStore(
    (s) => s.setMinimizedToNotificationCenter,
  );
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);
  const dismissPlayer = useMusicPlayerStore((s) => s.dismissPlayer);

  const [currentTimeSec, setCurrentTimeSec] = useState<number>(() => getPlaybackTimeSec());
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const [remoteNowMs, setRemoteNowMs] = useState<number>(() => Date.now());
  const [draggingSec, setDraggingSec] = useState<number | null>(null);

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

  if (!minimized || (!currentEntry && !isRemote)) return null;

  const effectiveStatus = isRemote
    ? controlledDevice?.is_playing
      ? 'playing'
      : 'paused'
    : status;
  const isPlaying = effectiveStatus === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');

  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const liveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const shownTimeSec = draggingSec !== null ? draggingSec : liveTimeSec;
  const safeDuration =
    effectiveDurationSec && effectiveDurationSec > 0 ? effectiveDurationSec : 0;
  const progressPct = safeDuration > 0 ? Math.min(100, Math.max(0, (shownTimeSec / safeDuration) * 100)) : 0;
  const remainingSec = safeDuration > 0 ? Math.max(0, safeDuration - shownTimeSec) : null;

  const displayTitle = isRemote
    ? controlledDevice?.current_title || remoteDeviceName || (isEn ? 'Remote playback' : 'Reprodução remota')
    : currentEntry!.version_tag
      ? `${currentEntry!.title} (${currentEntry!.version_tag})`
      : currentEntry!.title;

  const displayArtist = isRemote
    ? controlledDevice?.current_artist || remoteDeviceName || ''
    : currentEntry!.artist_display;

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

        <button
          type="button"
          onClick={handleOpenNowPlaying}
          className="flex-1 min-w-0 text-left"
          title={displayTitle}
        >
          <p className="text-sm font-bold text-slate-100 truncate leading-snug">
            {displayTitle}
          </p>
          <p className="text-xs text-slate-300/80 truncate leading-snug mt-0.5">
            {displayArtist || (isEn ? 'Playing in background' : 'Tocando em segundo plano')}
          </p>
        </button>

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
        <div className="relative h-4 flex items-center">
          <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
            <div
              className="h-full rounded-full transition-[width] duration-150"
              style={{
                width: `${progressPct}%`,
                background: 'var(--tl-accent, #38bdf8)',
              }}
            />
          </div>
          <input
            type="range"
            min={0}
            max={safeDuration || 100}
            step={0.5}
            value={safeDuration > 0 ? Math.min(safeDuration, shownTimeSec) : 0}
            disabled={safeDuration <= 0}
            aria-label={isEn ? 'Seek track position' : 'Posição da música'}
            onChange={(e) => setDraggingSec(Number(e.target.value))}
            onPointerUp={(e) => {
              const sec = Number((e.target as HTMLInputElement).value);
              setDraggingSec(null);
              if (safeDuration > 0) musicTransport.seek(sec);
            }}
            onTouchEnd={(e) => {
              const sec = Number((e.target as HTMLInputElement).value);
              setDraggingSec(null);
              if (safeDuration > 0) musicTransport.seek(sec);
            }}
            onKeyUp={(e) => {
              const sec = Number((e.target as HTMLInputElement).value);
              setDraggingSec(null);
              if (safeDuration > 0) musicTransport.seek(sec);
            }}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-default"
          />
        </div>
        <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-300/75 -mt-0.5">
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
    </section>
  );
};
