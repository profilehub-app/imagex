/**
 * Expanded Now Playing View (Phase 8 / U4 — Plan 3 §3.4 & §6).
 *
 * - Desktop: centered dialog (`min(1040px, 100%-48px)`) with live cover (scale 1.0 <-> 0.94)
 *   on the left + 3 tabs (`A SEGUIR · LETRA · RELACIONADOS`) on the right.
 * - Mobile: `100dvh` 2-state sheet:
 *   - State 1: expanded cover + title + `[♡ 44px]` + scrubber + thumb transport (`64px`) +
 *     quick actions bar (swaps EQ slot for `Velocidade (1×)` on spoken episodes/chapters!) +
 *     fixed 3-tab bottom bar (`A SEGUIR · LETRA · RELACIONADOS`).
 *   - State 2: collapsed 64px mini-header liberating 85% height for Queue / Lyrics / Related.
 * - Remote Control safe: routes transport via `musicTransport` and renders remote device metadata
 *   without leaking stale local track state or triggering local audio.
 */

import { MusicActionMenu, MusicActionMenuItem } from '../hub/parts/MusicActionMenu';
import { MusicPlayButton, MusicLikeButton } from '../hub/parts/MusicActionButton';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import React, { useEffect, useState } from 'react';
import {
  Car,
  ChevronDown,
  Disc3,
  Gauge,
  Laptop2,
  ListPlus,
  Loader2,
  SlidersHorizontal,
  Smartphone,
  Tablet,
  Timer,
  X,
} from 'lucide-react';
import type { MusicRouteState } from '../../../types/musicHub';
import type { Song } from '../../../types/musicCatalog';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore, withFreshEntryId } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { getCatalogRadio } from '../../../services/musicCatalogApi';
import { MusicTransport } from './MusicTransport';
import { MusicQueue } from './MusicQueue';
import { MusicSleepTimerMenu } from './MusicSleepTimerMenu';
import { MusicLyricsView } from './MusicLyricsView';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';
import {
  musicConnectClient,
  type ConnectDeviceInfo,
  type ConnectUiState,
} from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';

export interface MusicNowPlayingProps {
  onNavigate?: (next: MusicRouteState) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
}

const QUICK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

function renderRemoteGlyph(kind: ConnectDeviceInfo['kind'] | undefined, size: number) {
  if (kind === 'mobile') return <Smartphone size={size} className="text-[var(--music-accent-strong)]" />;
  if (kind === 'tablet') return <Tablet size={size} className="text-[var(--music-accent-strong)]" />;
  return <Laptop2 size={size} className="text-[var(--music-accent-strong)]" />;
}

export const MusicNowPlaying: React.FC<MusicNowPlayingProps> = ({
  onNavigate,
  onShowUndoToast,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const open = useMusicPlayerStore((s) => s.nowPlayingOpen);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const setDriveModeOpen = useMusicPlayerStore((s) => s.setDriveModeOpen);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const contextSource = useMusicPlayerStore((s) => s.contextSource);
  const shuffle = useMusicPlayerStore((s) => s.shuffle);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const setSpokenSpeed = useMusicPreferencesStore((s) => s.setSpokenSpeed);

  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [remoteNowMs, setRemoteNowMs] = useState(() => Date.now());
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const [activeTab, setActiveTab] = useState<'queue' | 'lyrics' | 'related'>('queue');
  const [mobileState2, setMobileState2] = useState(false);
  const [sleepMenuOpen, setSleepMenuOpen] = useState(false);
  const [relatedSongs, setRelatedSongs] = useState<Song[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const playEntries = useMusicPlayerStore((s) => s.playEntries);
  const addToUserQueue = useMusicPlayerStore((s) => s.addToUserQueue);

  const isRemote = connectMode === 'remote_controlling' && Boolean(remoteDeviceId);
  const controlledDevice = isRemote ? getRemoteControlledDevice(connectUi, remoteDeviceId) : null;

  const radioSongId =
    !isRemote && currentEntry?.kind === 'song' && currentEntry.ref?.provider === 'youtube_music' && currentEntry.ref.id
      ? currentEntry.ref.id
      : null;

  useEffect(() => musicConnectClient.subscribe(setConnectUi), []);

  useEffect(() => {
    if (!open || !isRemote || !controlledDevice?.is_playing) return;
    setRemoteNowMs(Date.now());
    const id = window.setInterval(() => setRemoteNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [open, isRemote, controlledDevice?.is_playing, controlledDevice?.received_at_ms]);

  useEffect(() => {
    if (!open || isRemote || activeTab !== 'related' || !radioSongId || offlineModeManual) return;
    const ctrl = new AbortController();
    setRelatedLoading(true);
    void getCatalogRadio('youtube_music', radioSongId, {
      locale: language,
      market: language === 'pt-BR' ? 'BR' : 'US',
      limit: 15,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!ctrl.signal.aborted) setRelatedSongs(res.data.items || []);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setRelatedSongs([]);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setRelatedLoading(false);
      });
    return () => ctrl.abort();
  }, [open, isRemote, activeTab, radioSongId, language, offlineModeManual]);

  useEffect(() => subscribePlaybackTime(setCurrentTimeSec), []);

  useEffect(() => {
    if (!open) {
      setMobileState2(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNowPlayingOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setNowPlayingOpen]);

  useEffect(() => {
    const onLyricsEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ immersive?: boolean }>).detail;
      if (!detail?.immersive) {
        setActiveTab('lyrics');
        setMobileState2(true);
      }
    };
    window.addEventListener('imagex:music-open-lyrics', onLyricsEvent);
    return () => window.removeEventListener('imagex:music-open-lyrics', onLyricsEvent);
  }, []);

  const localCover = useMusicPlayerCover(open && !isRemote ? currentEntry : null, language);
  if (!open || (!currentEntry && !isRemote)) return null;

  const isEn = language === 'en-US';
  const remoteLabel = controlledDevice?.label || remoteDeviceName || t.connect.title;
  const disconnectLabel = isEn ? 'Disconnect' : 'Desconectar';
  const effectiveStatus = isRemote
    ? controlledDevice?.is_playing
      ? 'playing'
      : 'paused'
    : status;
  const isPlaying = effectiveStatus === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');
  const isSpoken = !isRemote && Boolean(currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter'));
  const speedKey = currentEntry?.ref?.id || currentEntry?.entry_id || 'default';
  const currentSpeed = spokenSpeedByEntity[speedKey] ?? 1;
  const recId = !isRemote ? currentEntry?.recording_id : null;
  const isLiked = Boolean(recId && likedTracks[recId]);

  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const effectiveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const effectiveShuffle = isRemote ? Boolean(controlledDevice?.shuffle) : shuffle;
  const effectiveRepeat = isRemote ? (controlledDevice?.repeat || 'off') : repeat;

  const displayTitle = isRemote
    ? controlledDevice?.current_title ||
      (isEn ? `Connected to ${remoteLabel}` : `Conectado a ${remoteLabel}`)
    : currentEntry!.version_tag
      ? `${currentEntry!.title} (${currentEntry!.version_tag})`
      : currentEntry!.title;

  const displayArtist = isRemote
    ? controlledDevice?.current_title
      ? controlledDevice.current_artist || remoteLabel
      : controlledDevice
        ? isEn
          ? 'No active track'
          : 'Nenhuma faixa ativa'
        : isEn
          ? 'Waiting for device status...'
          : 'Aguardando estado do dispositivo...'
    : currentEntry!.artist_display;

  const coverSrc = isRemote
    ? controlledDevice?.cover_url || null
    : localCover;

  const cycleSpokenSpeed = () => {
    if (isRemote) return;
    const idx = QUICK_SPEEDS.findIndex((v) => Math.abs(v - currentSpeed) < 0.01);
    const next = QUICK_SPEEDS[(idx + 1) % QUICK_SPEEDS.length];
    setSpokenSpeed(speedKey, next);
  };

  const handleToggleLike = () => {
    if (isRemote || !currentEntry || !recId) return;
    const rec = recordings[recId] || {
      recording_id: recId,
      track_id: null,
      title: currentEntry.title,
      version_tag: currentEntry.version_tag,
      recording_type: 'unknown' as const,
      track_artists: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
      featuring_artists: [],
      duration_ms: currentEntry.duration_ms,
      recording_year: null,
      isrc: null,
      source_ref: null,
      manual_override_fields: [],
    };
    void toggleLike(rec, currentEntry.release_id);
  };

  const renderTabBody = () => {
    if (isRemote) {
      return (
        <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border border-[var(--tl-accent-border,rgba(56,189,248,0.35))] flex items-center justify-center">
            {renderRemoteGlyph(controlledDevice?.kind, 26)}
          </div>
          <div className="space-y-1 max-w-xs">
            <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {pt.listeningOnDevice.replace('{device}', remoteLabel)}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] leading-relaxed">
              {isEn
                ? 'Transport controls are synced directly with the remote device.'
                : 'Os controles de reprodução estão sincronizados diretamente com o aparelho remoto.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {remoteDeviceId && (
              <button
                type="button"
                onClick={() => void musicConnectClient.sendRemoteCommand(remoteDeviceId, 'pull_request')}
                className="min-h-[38px] px-4 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] text-xs font-bold"
              >
                {t.connect.listenHereBtn}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setConnectState('local', null, null);
                setNowPlayingOpen(false);
              }}
              className="min-h-[38px] px-4 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
            >
              {disconnectLabel}
            </button>
          </div>
        </div>
      );
    }

    if (activeTab === 'queue') {
      return <MusicQueue onShowUndoToast={onShowUndoToast} />;
    }
    if (activeTab === 'lyrics') {
      return (
        <MusicLyricsView
          onRequestImmersive={() => {
            setNowPlayingOpen(false);
            window.dispatchEvent(new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: true } }));
          }}
        />
      );
    }
    const songToEntry = (s: Song) =>
      withFreshEntryId({
        kind: 'song',
        ref: s.ref,
        recording_id: `rec:${s.ref.provider}:${s.ref.id}`,
        release_id: s.album?.id ?? null,
        album_ref: s.album,
        title: s.title,
        version_tag: s.version_tag,
        artist_display: s.artists.map((a) => a.name).join(', '),
        album_title: null,
        art: s.art ?? null,
        duration_ms: s.duration_ms,
        explicit: s.explicit,
      });

    return (
      <div className="space-y-4 p-2">
        <div className="rounded-xl p-3.5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.6))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-1.5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
            {pt.aboutArtistCard}
          </h4>
          <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
            {currentEntry!.artist_display || displayTitle}
          </p>
          {currentEntry!.album_title && (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{currentEntry!.album_title}</p>
          )}
        </div>

        {relatedLoading ? (
          <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
            <Loader2 size={15} className="animate-spin" />
            <span>{t.loading}</span>
          </div>
        ) : relatedSongs.length > 0 ? (
          <div className="space-y-1.5">
            <h4 className="px-1 text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {pt.tabRelated}
            </h4>
            {relatedSongs.map((song, idx) => (
              <div
                key={`${song.ref.provider}:${song.ref.id}`}
                className="flex items-center gap-2.5 px-2 py-1.5 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] group transition-colors"
              >
                <button
                  type="button"
                  onClick={() => {
                    const entries = relatedSongs.map(songToEntry);
                    playEntries(entries, idx, {
                      kind: 'radio',
                      scope: 'remote',
                      id: radioSongId || currentEntry!.entry_id,
                      title: `${displayTitle} · Radio`,
                    });
                  }}
                  className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                >
                  <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                    <MusicSafeImage
                      src={song.art?.path ? song.art.path : null}
                      alt={song.title}
                      className="w-full h-full object-cover"
                      fallback={(
                        <Disc3 size={16} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                      )}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {song.title}
                    </p>
                    <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                      {song.artists.map((a) => a.name).join(', ')}
                    </p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => addToUserQueue(songToEntry(song))}
                  aria-label={t.discovery.menu.addToQueue}
                  title={t.discovery.menu.addToQueue}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] shrink-0"
                >
                  <ListPlus size={15} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={pt.nowPlayingHeading}
      className="music-player fixed inset-0 z-50 bg-black/70 backdrop-blur-md flex items-center justify-center sm:p-6"
    >
      <div className="w-full h-full sm:h-[min(740px,90dvh)] sm:max-w-[1040px] sm:rounded-2xl bg-[var(--tl-surface,#0f172a)] border-0 sm:border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-2xl flex flex-col overflow-hidden">
        {/* Top Header */}
        <header
          className="px-4 pb-2 sm:py-3 flex items-center justify-between gap-3 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0"
          style={{ paddingTop: 'max(0.875rem, var(--safe-top-compact, env(safe-area-inset-top, 0px)))' }}
        >
          <button
            type="button"
            onClick={() => (mobileState2 ? setMobileState2(false) : setNowPlayingOpen(false))}
            aria-label={t.close}
            className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
          >
            <ChevronDown size={22} />
          </button>

          <div className="min-w-0 text-center flex-1">
            <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {isRemote ? t.connect.title : pt.playingFrom}
            </p>
            <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {isRemote ? remoteLabel : contextSource?.title || currentEntry?.album_title || t.appName}
            </p>
          </div>

          <button
            type="button"
            onClick={() => setNowPlayingOpen(false)}
            aria-label={t.close}
            className="hidden sm:flex w-10 h-10 rounded-full items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
          >
            <X size={18} />
          </button>
          <div className="sm:hidden w-11 shrink-0" aria-hidden="true" />
        </header>

        {/* Mobile State 2 Mini-Header (64px) when Queue/Lyrics/Related pulled up */}
        {mobileState2 && (
          <div className="sm:hidden h-16 px-4 border-b border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center gap-3 shrink-0 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))]">
            <button
              type="button"
              onClick={() => setMobileState2(false)}
              className="flex-1 min-w-0 flex items-center gap-3 text-left"
            >
              <div className="w-11 h-11 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                {isRemote && !coverSrc ? (
                  renderRemoteGlyph(controlledDevice?.kind, 18)
                ) : (
                  <MusicSafeImage
                    src={coverSrc}
                    alt={displayTitle}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Disc3 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{displayTitle}</p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {displayArtist}
                </p>
              </div>
            </button>
            <MusicPlayButton
              onClick={() => musicTransport.togglePlay()}
              busy={playPending}
              aria-label={isPlaying || playPending ? pt.pause : pt.play}
              className="w-11 h-11"
              iconSize={22}
              aria-pressed={isPlaying || playPending}
            />
          </div>
        )}

        {/* Main Content Grid (Desktop 2-col / Mobile 2-state) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-[minmax(300px,1fr)_minmax(340px,1.1fr)] overflow-hidden">
          {/* Left / Mobile State 1: Live Cover + Transport + Quick Actions */}
          <div
            data-music-wave-host="now-playing"
            className={`relative ${
              mobileState2 ? 'hidden sm:flex' : 'flex'
            } flex-col justify-between p-5 sm:p-6 overflow-y-auto`}
          >
            <div className="relative z-10 flex-1 flex items-center justify-center py-2">
              <div
                className="w-[min(80vw,36dvh,340px)] sm:w-[min(100%,340px)] aspect-square rounded-2xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] flex items-center justify-center transition-transform duration-300"
                style={{
                  transform: disableAnimations
                    ? 'none'
                    : isPlaying
                      ? 'scale(1)'
                      : 'scale(0.94)',
                }}
              >
                {isRemote && !coverSrc ? (
                  renderRemoteGlyph(controlledDevice?.kind, 72)
                ) : (
                  <MusicSafeImage
                    src={coverSrc}
                    alt={displayTitle}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Disc3 size={72} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                )}
              </div>
            </div>

            <div className="relative z-10 space-y-4">
              {/* Title + Like */}
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-lg sm:text-xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {displayTitle}
                  </h2>
                  <p className="text-sm text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {displayArtist}
                  </p>
                </div>
                {!isRemote && !isSpoken && (
                  <span className="music-slot-wrap">
                    <MusicLikeButton
                      onClick={handleToggleLike}
                      aria-pressed={isLiked}
                      aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                      iconSize={22}
                      className="w-11 h-11"
                      shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                    />
                  </span>
                )}
              </div>

              {/* Transport */}
              <MusicTransport
                status={effectiveStatus}
                isSpoken={isSpoken}
                currentTimeSec={effectiveTimeSec}
                durationSec={effectiveDurationSec}
                shuffle={effectiveShuffle}
                repeat={effectiveRepeat}
                largePlayButton
                labels={{
                  play: pt.play,
                  pause: pt.pause,
                  previous: pt.previous,
                  next: pt.next,
                  shuffle: pt.shuffle,
                  repeat: pt.repeat,
                  mute: pt.mute,
                  unmute: pt.unmute,
                  toggleRemaining: pt.toggleRemaining,
                  rewind15: t.podcasts.rewind15,
                  forward30: t.podcasts.forward30,
                }}
                onTogglePlay={() => musicTransport.togglePlay()}
                onPrevious={() => musicTransport.previous(currentTimeSec)}
                onNext={() => musicTransport.next()}
                onSeek={(sec) => musicTransport.seek(sec)}
                onSkipOffset={(delta) => musicTransport.seekDelta(delta)}
                onToggleShuffle={() => musicTransport.toggleShuffle()}
                onCycleRepeat={() => musicTransport.cycleRepeat()}
              />

              {/* Quick Actions Bar (Swaps EQ for Speed 1x on Spoken Audio, §3.4) */}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {!isRemote && (isSpoken ? (
                  <span className="music-slot-wrap">
                    <button
                      type="button"
                      onClick={cycleSpokenSpeed}
                      className="music-tier1 border border-transparent h-10 px-3 rounded-full text-xs font-mono font-bold bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
                    >
                      <Gauge size={14} />
                      {t.podcasts.speedLabel} ({currentSpeed}×)
                    </button>
                  </span>
                ) : (
                  <span className="music-slot-wrap">
                    <button
                      type="button"
                      onClick={() => {
                        if (typeof window !== 'undefined') {
                          window.dispatchEvent(new CustomEvent('imagex:music-open-eq'));
                        } else {
                          setNowPlayingOpen(false);
                          onNavigate?.({ screen: 'preferences' });
                        }
                      }}
                      className="music-tier1 border border-transparent h-10 px-3 rounded-full text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
                    >
                      <SlidersHorizontal size={14} />
                      EQ
                    </button>
                  </span>
                ))}

                <span className="music-slot-wrap">
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
                    aria-label={t.connect.title}
                    className={`music-tier1 border border-transparent h-10 w-10 shrink-0 rounded-full inline-flex items-center justify-center ${
                      isRemote
                        ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                        : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    <Laptop2 size={17} />
                  </button>
                </span>
                {!isRemote && (
                  <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle} className="w-10 h-10">
                    {(close) => (
                      <>
                        <MusicActionMenuItem aria-pressed={sleepTimerMode !== 'off'} onClick={() => { close(); setSleepMenuOpen(true); }}>
                          <Timer size={16} /> {pt.sleepTimer}
                        </MusicActionMenuItem>
                        <MusicActionMenuItem onClick={() => {
                          close();
                          setNowPlayingOpen(false);
                          setDriveModeOpen(true);
                        }}>
                          <Car size={16} /> {pt.driveMode}
                        </MusicActionMenuItem>
                      </>
                    )}
                  </MusicActionMenu>
                )}
              </div>
            </div>
          </div>

          {/* Right / Mobile State 2: Tabs (A SEGUIR · LETRA · RELACIONADOS) */}
          <div
            className={`${
              mobileState2 ? 'flex' : 'hidden sm:flex'
            } flex-col min-h-0 border-l border-[var(--tl-border,rgba(148,163,184,0.12))]`}
          >
            {!isRemote && (
              <div className="hidden sm:flex items-center gap-1 px-4 pt-3 pb-2 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0">
                {(
                  [
                    ['queue', pt.tabQueue],
                    ['lyrics', pt.tabLyrics],
                    ['related', pt.tabRelated],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setActiveTab(tabId)}
                    className={`px-3.5 py-2 text-xs font-bold uppercase tracking-wider border-b-2 transition-colors ${
                      activeTab === tabId
                        ? 'border-[var(--tl-accent,#38bdf8)] text-[var(--music-accent-strong)]'
                        : 'border-transparent text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            <div data-music-player-scroll className="flex-1 min-h-0 overflow-y-auto p-4">{renderTabBody()}</div>
          </div>
        </div>

        {/* Mobile Fixed Bottom 3-Tab Bar (48px + safe-area, triggers State 2!) */}
        {!isRemote && (
          <div
            className="sm:hidden border-t border-[var(--tl-border,rgba(148,163,184,0.14))] bg-[var(--tl-surface-elevated,#151e30)] grid grid-cols-3 shrink-0"
            style={{ paddingBottom: 'max(6px, calc(env(safe-area-inset-bottom, 0px) - 10px))' }}
          >
            {(
              [
                ['queue', pt.tabQueue],
                ['lyrics', pt.tabLyrics],
                ['related', pt.tabRelated],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => {
                  setActiveTab(tabId);
                  setMobileState2(true);
                }}
                className={`h-11 text-[11px] font-bold uppercase tracking-wider border-t-2 transition-colors ${
                  mobileState2 && activeTab === tabId
                    ? 'border-[var(--tl-accent,#38bdf8)] text-[var(--music-accent-strong)]'
                    : 'border-transparent text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <MusicSleepTimerMenu open={sleepMenuOpen && !isRemote} onClose={() => setSleepMenuOpen(false)} />
    </div>
  );
};
