/**
 * Synchronized Lyrics & 100dvh Immersive Stage (Phase 11 / U7 — Plan 3 §4.4).
 *
 * - Embedded tab mode (for MusicNowPlaying) + Full-viewport Immersive Stage (`100dvh`, `Shift+L`)
 * - Synchronized LRC/SYLT line highlighting (22–28px), click any line to seek immediately
 * - Manual scroll detection pauses auto-scroll and shows floating "Sincronizar" pill
 * - Optional subtle `<canvas>` spectrum bar driven by `getMusicAnalyserNode()` when
 *   `immersiveSpectrum === true && !disableAllAnimations`
 * - Credits section showing honest local recording metadata
 */

import { MusicPlayButton } from '../hub/parts/MusicActionButton';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import { MusicArtistPickerSheet } from '../hub/parts/MusicArtistPickerSheet';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import {
  resolveEntryArtistCredits,
  type ArtistCreditItem,
} from '../../../services/musicArtistLinks';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Disc3,
  Maximize2,
  Minimize2,
  Music2,
  RefreshCw,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';
import {
  fetchStructuredLyricsApi,
  findActiveLyricIndex,
  lookupRemoteLyricsApi,
} from '../../../services/musicLyricsService';
import {
  getMusicAnalyserNode,
  getPlaybackTimeSec,
  subscribePlaybackTime,
} from './MusicAudioEngine';

export interface MusicLyricsViewProps {
  immersive?: boolean;
  open?: boolean;
  onClose?: () => void;
  onRequestImmersive?: () => void;
}

export const MusicLyricsView: React.FC<MusicLyricsViewProps> = ({
  immersive = false,
  open = true,
  onClose,
  onRequestImmersive,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const lt = t.lyrics;

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const artwork = useMusicPlayerCover(open ? currentEntry : null, language);
  const status = useMusicPlayerStore((s) => s.status);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const previousTrack = useMusicPlayerStore((s) => s.previousTrack);

  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const lyricsCache = useMusicStore((s) => s.lyricsCache);
  const cacheLyrics = useMusicStore((s) => s.cacheLyrics);
  const immersiveSpectrum = useMusicPreferencesStore((s) => s.immersiveSpectrum);

  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [loading, setLoading] = useState(false);
  const [manualScroll, setManualScroll] = useState(false);
  const [showCredits, setShowCredits] = useState(false);
  const [pickerArtists, setPickerArtists] = useState<ArtistCreditItem[] | null>(null);

  useEffect(() => {
    if (!open || safeModeLocked) setPickerArtists(null);
  }, [open, safeModeLocked]);

  const scrollBoxRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const programScrollRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    return subscribePlaybackTime(setCurrentTimeSec);
  }, [open]);

  const recId = currentEntry?.recording_id || currentEntry?.ref?.id || currentEntry?.entry_id || null;
  const rec = recId ? recordings[recId] : undefined;
  const trackId = rec?.track_id || (recId && /^[a-f0-9]{32}$/.test(recId) ? recId : null);
  const cached = recId ? lyricsCache[recId] : undefined;
  const entryTitle = currentEntry?.title || '';
  const entryArtist = currentEntry?.artist_display || '';
  const entryDurationSec = currentEntry?.duration_ms ? currentEntry.duration_ms / 1000 : null;
  const isSongEntry = currentEntry?.kind === 'song';
  const lookupAttemptedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!open || !recId || cached) return;
    if (!trackId && (!isSongEntry || !entryTitle)) return;
    if (!trackId && lookupAttemptedRef.current.has(recId)) return;
    let cancelled = false;
    setLoading(true);
    const promise = trackId
      ? fetchStructuredLyricsApi(trackId, recId).then((res) =>
          res ?? (isSongEntry && entryTitle ? lookupRemoteLyricsApi(entryTitle, entryArtist, entryDurationSec, recId) : null),
        )
      : (() => {
          lookupAttemptedRef.current.add(recId);
          return lookupRemoteLyricsApi(entryTitle, entryArtist, entryDurationSec, recId);
        })();
    void promise
      .then((res) => {
        if (!cancelled && res) void cacheLyrics(res);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, recId, trackId, cached, isSongEntry, entryTitle, entryArtist, entryDurationSec, cacheLyrics]);

  useEffect(() => {
    setManualScroll(false);
  }, [recId]);

  const activeIdx = useMemo(() => {
    if (!cached?.synced || !cached.lines.length) return -1;
    return findActiveLyricIndex(cached.lines, Math.round(currentTimeSec * 1000));
  }, [cached, currentTimeSec]);

  useEffect(() => {
    if (!open || manualScroll || activeIdx < 0) return;
    const el = lineRefs.current[activeIdx];
    if (!el) return;
    programScrollRef.current = true;
    el.scrollIntoView({ behavior: disableAnimations ? 'auto' : 'smooth', block: 'center' });
    const timer = window.setTimeout(() => {
      programScrollRef.current = false;
    }, 350);
    return () => window.clearTimeout(timer);
  }, [activeIdx, manualScroll, open, disableAnimations]);

  // Subtle AnalyserNode spectrum bar on Immersive Stage (only when opted in & animations enabled)
  useEffect(() => {
    if (!immersive || !open || !immersiveSpectrum || disableAnimations || status !== 'playing') {
      return;
    }
    const canvas = canvasRef.current;
    const analyser = getMusicAnalyserNode();
    if (!canvas || !analyser) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bins = new Uint8Array(analyser.frequencyBinCount);
    let rafId = 0;

    const draw = () => {
      analyser.getByteFrequencyData(bins);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const barCount = 32;
      const step = Math.max(1, Math.floor(bins.length / barCount));
      const barW = canvas.width / barCount;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.35)';
      for (let i = 0; i < barCount; i += 1) {
        const v = bins[i * step] / 255;
        const h = Math.max(2, v * canvas.height);
        ctx.fillRect(i * barW + 2, canvas.height - h, Math.max(2, barW - 4), h);
      }
      rafId = window.requestAnimationFrame(draw);
    };
    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [immersive, open, immersiveSpectrum, disableAnimations, status]);

  useEffect(() => {
    if (!immersive || !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [immersive, open, onClose]);

  const entryArtistCredits = useMemo(
    () => resolveEntryArtistCredits(currentEntry, recordings, savedArtists),
    [currentEntry, recordings, savedArtists],
  );

  if (!open || !currentEntry) return null;

  const isPlaying = status === 'playing';
  const resyncNow = () => {
    setManualScroll(false);
    if (activeIdx >= 0) {
      lineRefs.current[activeIdx]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const artistLinksDisabled = safeModeLocked || currentEntry.kind !== 'song';

  const lyricsBody = (
    <div className="relative flex-1 min-h-0 flex flex-col">
      {/* Mode / Credits Switcher */}
      <div className="flex items-center justify-between gap-2 pb-2 shrink-0">
        <div className="h-9 inline-flex items-stretch rounded-full p-0.5 bg-white/5 border border-white/10">
          <button
            type="button"
            onClick={() => setShowCredits(false)}
            className={`music-tier1 px-3 inline-flex items-center justify-center leading-tight rounded-full text-xs font-bold ${
              !showCredits ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]' : 'text-slate-300'
            }`}
          >
            {t.player.tabLyrics}
          </button>
          <button
            type="button"
            onClick={() => setShowCredits(true)}
            className={`music-tier1 px-3 inline-flex items-center justify-center leading-tight rounded-full text-xs font-bold ${
              showCredits ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]' : 'text-slate-300'
            }`}
          >
            {t.player.creditsCard}
          </button>
        </div>

        {!immersive && onRequestImmersive && (
          <button
            type="button"
            onClick={onRequestImmersive}
            className="music-tier1 h-9 px-3 rounded-full text-xs font-semibold border border-white/15 text-slate-200 hover:bg-white/10 inline-flex items-center gap-1.5"
          >
            <Maximize2 size={13} />
            {lt.immersiveBtn}
          </button>
        )}
      </div>

      {showCredits ? (
        <div className="space-y-3 py-3 text-sm">
          <div className="rounded-xl p-4 bg-white/5 border border-white/10 space-y-2">
            <p className="text-xs uppercase font-bold tracking-wider text-slate-400">
              {t.player.creditsCard}
            </p>
            <p className="font-bold text-white">{currentEntry.title}</p>
            <div className="text-slate-300 flex flex-wrap items-center gap-x-1 gap-y-0.5">
              <span className="text-slate-400 shrink-0">{t.player.roleMainArtist}:</span>
              <MusicArtistLinks
                credits={entryArtistCredits.main.length > 0 ? entryArtistCredits.main : entryArtistCredits.all}
                fallbackText={currentEntry.artist_display || '—'}
                mode="inline"
                disabled={artistLinksDisabled}
                className="text-slate-200"
                onBeforeNavigate={immersive ? onClose : undefined}
              />
            </div>
            {entryArtistCredits.featuring.length > 0 && (
              <div className="text-slate-300 flex flex-wrap items-center gap-x-1 gap-y-0.5">
                <span className="text-slate-400 shrink-0">{t.player.roleFeaturing}:</span>
                <MusicArtistLinks
                  credits={entryArtistCredits.featuring}
                  mode="inline"
                  disabled={artistLinksDisabled}
                  className="text-slate-200"
                  onBeforeNavigate={immersive ? onClose : undefined}
                />
              </div>
            )}
            {rec?.isrc && (
              <p className="text-xs font-mono text-slate-400">ISRC: {rec.isrc}</p>
            )}
          </div>
        </div>
      ) : loading ? (
        <p className="text-sm text-slate-400 py-8 text-center">{t.loading}</p>
      ) : !cached || cached.lines.length === 0 ? (
        <div className="py-10 text-center space-y-2">
          <Music2 size={32} className="mx-auto text-slate-500" />
          <p className="text-sm font-semibold text-slate-200">{lt.unavailableTitle}</p>
          <p className="text-xs text-slate-400 max-w-xs mx-auto">{lt.unavailableDesc}</p>
        </div>
      ) : (
        <div
          ref={scrollBoxRef}
          onScroll={() => {
            if (!programScrollRef.current && cached.synced) {
              setManualScroll(true);
            }
          }}
          className="flex-1 min-h-0 overflow-y-auto space-y-3 py-6 pr-2"
        >
          {cached.lines.map((line, idx) => {
            const isActive = cached.synced && idx === activeIdx;
            const isPast = cached.synced && activeIdx >= 0 && idx < activeIdx;
            return (
              <button
                key={`${idx}-${line.start_ms ?? 'p'}`}
                ref={(el) => {
                  lineRefs.current[idx] = el;
                }}
                type="button"
                disabled={line.start_ms === null}
                onClick={() => {
                  if (line.start_ms !== null) {
                    requestSeek(line.start_ms / 1000);
                    setManualScroll(false);
                  }
                }}
                className={`block w-full text-left transition-all leading-snug ${
                  immersive ? 'text-2xl sm:text-3xl' : 'text-lg sm:text-xl'
                } ${
                  isActive
                    ? 'font-extrabold text-white scale-[1.01] origin-left'
                    : isPast
                      ? 'font-semibold text-slate-400/75 hover:text-slate-200'
                      : 'font-semibold text-slate-300/80 hover:text-white'
                }`}
              >
                {line.text || '♪'}
              </button>
            );
          })}
        </div>
      )}

      {/* Floating "Sincronizar" Pill when user scrolled manually */}
      {manualScroll && cached?.synced && !showCredits && (
        <button
          type="button"
          onClick={resyncNow}
          className="absolute bottom-4 right-4 px-4 min-h-[38px] rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] text-xs font-extrabold shadow-xl inline-flex items-center gap-1.5 cute-press"
        >
          <RefreshCw size={13} />
          {lt.resyncPill}
        </button>
      )}
    </div>
  );

  if (!immersive) {
    return (
      <div className="h-full flex flex-col min-h-0">
        {lyricsBody}
        <MusicArtistPickerSheet
          artists={safeModeLocked ? null : pickerArtists}
          onClose={() => setPickerArtists(null)}
        />
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={lt.immersiveTitle}
      className="fixed inset-0 z-50 bg-gradient-to-b from-slate-900 via-[#0b1324] to-black text-white flex flex-col overflow-hidden"
    >
      {/* Top Bar */}
      <header
        className="px-5 pb-3 sm:py-4 flex items-center justify-between gap-4 border-b border-white/10 shrink-0"
        style={{ paddingTop: 'max(0.75rem, var(--safe-top-compact, env(safe-area-inset-top, 0px)))' }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-xl overflow-hidden bg-slate-800 shrink-0 flex items-center justify-center">
            <MusicSafeImage
              src={artwork}
              alt={currentEntry.title}
              className="w-full h-full object-cover"
              fallback={(
                <Disc3 size={20} className="text-slate-400" />
              )}
            />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-extrabold truncate">{currentEntry.title}</p>
            <MusicArtistLinks
              credits={entryArtistCredits.all}
              fallbackText={currentEntry.artist_display}
              mode="compact-row"
              disabled={artistLinksDisabled}
              className="text-xs text-slate-300"
              onOpenPicker={setPickerArtists}
              onBeforeNavigate={onClose}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t.close}
          className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center bg-white/10 hover:bg-white/20"
        >
          {onClose ? <Minimize2 size={18} /> : <X size={18} />}
        </button>
      </header>

      {/* Main Synced Lyrics Canvas */}
      <div className="flex-1 min-h-0 max-w-3xl w-full mx-auto px-6 py-4 flex flex-col">
        {lyricsBody}
      </div>

      {/* Optional Subtle AnalyserNode Spectrum */}
      {immersiveSpectrum && !disableAnimations && (
        <canvas
          ref={canvasRef}
          width={640}
          height={36}
          aria-hidden="true"
          className="w-full max-w-2xl mx-auto h-9 opacity-80 pointer-events-none shrink-0"
        />
      )}

      {/* Compact Stage Transport */}
      <footer
        className="px-6 py-4 border-t border-white/10 flex items-center justify-center gap-6 shrink-0"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom, 0px))' }}
      >
        <button
          type="button"
          onClick={() => previousTrack(currentTimeSec)}
          aria-label={t.player.previous}
          className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-slate-200 hover:bg-white/10"
        >
          <SkipBack size={22} />
        </button>
        <MusicPlayButton
          onClick={() => setPlaying(!isPlaying)}
          aria-label={isPlaying ? t.player.pause : t.player.play}
          className="w-14 h-14"
          iconSize={24}
          aria-pressed={isPlaying}
          shellClassName="!bg-white !text-slate-950"
        />
        <button
          type="button"
          onClick={() => nextTrack(false)}
          aria-label={t.player.next}
          className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-slate-200 hover:bg-white/10"
        >
          <SkipForward size={22} />
        </button>
      </footer>

      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : pickerArtists}
        onClose={() => setPickerArtists(null)}
        onBeforeNavigate={onClose}
      />
    </div>
  );
};
