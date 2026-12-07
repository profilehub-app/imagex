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
import { toIdbCoverUri } from '../../../services/musicCoverArt';
import { getCatalogRadio } from '../../../services/musicCatalogApi';
import { MusicTransport } from './MusicTransport';
import { MusicQueue } from './MusicQueue';
import { MusicSleepTimerMenu } from './MusicSleepTimerMenu';
import { MusicLyricsView } from './MusicLyricsView';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';

export interface MusicNowPlayingProps {
  onNavigate?: (next: MusicRouteState) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
}

const QUICK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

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
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const previousTrack = useMusicPlayerStore((s) => s.previousTrack);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const toggleShuffle = useMusicPlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = useMusicPlayerStore((s) => s.cycleRepeat);
  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const setSpokenSpeed = useMusicPreferencesStore((s) => s.setSpokenSpeed);

  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [activeTab, setActiveTab] = useState<'queue' | 'lyrics' | 'related'>('queue');
  const [mobileState2, setMobileState2] = useState(false);
  const [sleepMenuOpen, setSleepMenuOpen] = useState(false);
  const [relatedSongs, setRelatedSongs] = useState<Song[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const playEntries = useMusicPlayerStore((s) => s.playEntries);
  const addToUserQueue = useMusicPlayerStore((s) => s.addToUserQueue);

  const radioSongId =
    currentEntry?.kind === 'song' && currentEntry.ref?.provider === 'youtube_music' && currentEntry.ref.id
      ? currentEntry.ref.id
      : null;

  useEffect(() => {
    if (!open || activeTab !== 'related' || !radioSongId || offlineModeManual) return;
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
  }, [open, activeTab, radioSongId, language, offlineModeManual]);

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

  if (!open || !currentEntry) return null;

  const isPlaying = status === 'playing';
  const isSpoken = currentEntry.kind === 'episode' || currentEntry.kind === 'chapter';
  const speedKey = currentEntry.ref?.id || currentEntry.entry_id;
  const currentSpeed = spokenSpeedByEntity[speedKey] ?? 1;
  const recId = currentEntry.recording_id;
  const isLiked = Boolean(recId && likedTracks[recId]);
  const displayTitle = currentEntry.version_tag
    ? `${currentEntry.title} (${currentEntry.version_tag})`
    : currentEntry.title;

  const cycleSpokenSpeed = () => {
    const idx = QUICK_SPEEDS.findIndex((v) => Math.abs(v - currentSpeed) < 0.01);
    const next = QUICK_SPEEDS[(idx + 1) % QUICK_SPEEDS.length];
    setSpokenSpeed(speedKey, next);
  };

  const handleToggleLike = () => {
    if (!recId) return;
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
            {currentEntry.artist_display || displayTitle}
          </p>
          {currentEntry.album_title && (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{currentEntry.album_title}</p>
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
                      id: radioSongId || currentEntry.entry_id,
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
      <div className="w-full h-[100dvh] sm:h-[min(740px,90dvh)] sm:max-w-[1040px] sm:rounded-2xl bg-[var(--tl-surface,#0f172a)] border-0 sm:border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-2xl flex flex-col overflow-hidden">
        {/* Top Header */}
        <header
          className="px-4 py-3 flex items-center justify-between gap-3 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0"
          style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top, 0px))' }}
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
              {pt.playingFrom}
            </p>
            <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {contextSource?.title || currentEntry.album_title || t.appName}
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
                <MusicSafeImage
                  src={currentEntry.art?.path ? currentEntry.art.path : null}
                  fallbackSrc={toIdbCoverUri(currentEntry.cover_blob_key)}
                  alt={displayTitle}
                  className="w-full h-full object-cover"
                  fallback={(
                    <Disc3 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                  )}
                />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{displayTitle}</p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {currentEntry.artist_display}
                </p>
              </div>
            </button>
            <MusicPlayButton
              onClick={() => setPlaying(!isPlaying)}
              aria-label={isPlaying ? pt.pause : pt.play}
              className="w-11 h-11"
              iconSize={22}
              aria-pressed={isPlaying}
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
                <MusicSafeImage
                  src={currentEntry.art?.path ? currentEntry.art.path : null}
                  fallbackSrc={toIdbCoverUri(currentEntry.cover_blob_key)}
                  alt={displayTitle}
                  className="w-full h-full object-cover"
                  fallback={(
                    <Disc3 size={72} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                  )}
                />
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
                    {currentEntry.artist_display}
                  </p>
                </div>
                {!isSpoken && (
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
                status={status}
                isSpoken={isSpoken}
                currentTimeSec={currentTimeSec}
                durationSec={durationSec}
                shuffle={shuffle}
                repeat={repeat}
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
                onTogglePlay={() => setPlaying(!isPlaying)}
                onPrevious={() => previousTrack(currentTimeSec)}
                onNext={() => nextTrack(false)}
                onSeek={(sec) => requestSeek(sec)}
                onSkipOffset={(delta) =>
                  requestSeek(Math.max(0, Math.min(durationSec || currentTimeSec + 30, currentTimeSec + delta)))
                }
                onToggleShuffle={toggleShuffle}
                onCycleRepeat={cycleRepeat}
              />

              {/* Quick Actions Bar (Swaps EQ for Speed 1x on Spoken Audio, §3.4) */}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {isSpoken ? (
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
                )}

                <span className="music-slot-wrap">
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
                    aria-label={t.connect.title}
                    className="music-tier1 border border-transparent h-10 w-10 shrink-0 rounded-full text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center justify-center"
                  >
                    <Laptop2 size={17} />
                  </button>
                </span>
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
              </div>
            </div>
          </div>

          {/* Right / Mobile State 2: Tabs (A SEGUIR · LETRA · RELACIONADOS) */}
          <div
            className={`${
              mobileState2 ? 'flex' : 'hidden sm:flex'
            } flex-col min-h-0 border-l border-[var(--tl-border,rgba(148,163,184,0.12))]`}
          >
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

            <div className="flex-1 min-h-0 overflow-y-auto p-4">{renderTabBody()}</div>
          </div>
        </div>

        {/* Mobile Fixed Bottom 3-Tab Bar (48px + safe-area, triggers State 2!) */}
        <div
          className="sm:hidden border-t border-[var(--tl-border,rgba(148,163,184,0.14))] bg-[var(--tl-surface-elevated,#151e30)] grid grid-cols-3 shrink-0"
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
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
              className={`h-12 text-[11px] font-bold uppercase tracking-wider border-t-2 transition-colors ${
                mobileState2 && activeTab === tabId
                  ? 'border-[var(--tl-accent,#38bdf8)] text-[var(--music-accent-strong)]'
                  : 'border-transparent text-[var(--tl-text-secondary,#94a3b8)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <MusicSleepTimerMenu open={sleepMenuOpen} onClose={() => setSleepMenuOpen(false)} />
    </div>
  );
};
