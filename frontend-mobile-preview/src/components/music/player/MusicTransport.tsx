/**
 * Shared Transport & Magnetic Scrubber component (Phase 8 / U4 — Plan 3 §2.3, §4.2, §6).
 *
 * - Clicking right-side timestamp toggles Total Duration <-> Remaining Time (`-1:42`)
 * - `font-mono tabular-nums` timestamps
 * - Shuffle, Previous, Play/Pause, Next, Repeat (off -> all -> one)
 * - Optional Volume/Mute, Spoken Speed badge, and Sleep Timer countdown pill
 */

import { MusicPlayButton } from '../hub/parts/MusicActionButton';
import React, { useState } from 'react';
import {
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { MusicTransportStatus } from '../../../types/musicHub';

export function formatMusicClock(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface MusicTransportProps {
  status: MusicTransportStatus;
  isSpoken?: boolean;
  currentTimeSec: number;
  durationSec: number | null;
  bufferedSec?: number;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  volume?: number;
  muted?: boolean;
  showVolume?: boolean;
  compact?: boolean;
  largePlayButton?: boolean;
  labels: {
    play: string;
    pause: string;
    previous: string;
    next: string;
    shuffle: string;
    repeat: string;
    mute: string;
    unmute: string;
    toggleRemaining: string;
    seek?: string;
    rewind15?: string;
    forward30?: string;
  };
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (sec: number) => void;
  onSkipOffset?: (deltaSec: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onVolumeChange?: (vol: number) => void;
  onToggleMute?: () => void;
}

export const MusicTransport: React.FC<MusicTransportProps> = ({
  status,
  isSpoken = false,
  currentTimeSec,
  durationSec,
  bufferedSec,
  shuffle,
  repeat,
  volume = 0.9,
  muted = false,
  showVolume = false,
  compact = false,
  largePlayButton = false,
  labels,
  onTogglePlay,
  onPrevious,
  onNext,
  onSeek,
  onSkipOffset,
  onToggleShuffle,
  onCycleRepeat,
  onVolumeChange,
  onToggleMute,
}) => {
  const [showRemaining, setShowRemaining] = useState(false);
  const [hoverSec, setHoverSec] = useState<number | null>(null);

  const safeDur = durationSec && durationSec > 0 ? durationSec : 0;
  const clampedCur = safeDur > 0 ? Math.min(currentTimeSec, safeDur) : currentTimeSec;
  const remaining = safeDur > 0 ? Math.max(0, safeDur - clampedCur) : 0;
  const isPlaying = status === 'playing';
  const isBusy = status === 'resolving' || status === 'buffering';

  return (
    <div className="w-full space-y-1.5">
      {/* Control Row */}
      <div className={`music-transport-row flex items-center justify-center ${compact ? 'gap-2' : 'gap-3'}`}>
        {!isSpoken && (
          <span className="music-slot-wrap">
            <button
              type="button"
              onClick={onToggleShuffle}
              aria-pressed={shuffle}
              aria-label={labels.shuffle}
              title={labels.shuffle}
              className={`music-transport-btn relative w-10 h-10 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center transition-colors ${
                shuffle
                  ? 'text-[var(--music-accent-strong)]'
                  : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
              }`}
            >
              <Shuffle size={16} />
              {shuffle && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-[var(--tl-accent,#38bdf8)]"
                />
              )}
            </button>
          </span>
        )}

        <span className="music-slot-wrap">
          {isSpoken && onSkipOffset ? (
            <button
              type="button"
              onClick={() => onSkipOffset(-15)}
              aria-label={labels.rewind15 || '-15s'}
              className="music-transport-btn w-11 h-11 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <RotateCcw size={18} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onPrevious}
              aria-label={labels.previous}
              title={labels.previous}
              className="music-transport-btn w-10 h-10 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <SkipBack size={18} />
            </button>
          )}
        </span>

        <span className="music-slot-wrap">
          <MusicPlayButton
            onClick={onTogglePlay}
            aria-label={isPlaying || isBusy ? labels.pause : labels.play}
            className={largePlayButton ? 'w-16 h-16' : isSpoken ? 'music-transport-btn w-11 h-11' : 'music-transport-btn w-10 h-10'}
            iconSize={largePlayButton ? 28 : 18}
            aria-pressed={isPlaying || isBusy}
            busy={isBusy}
          />
        </span>

        <span className="music-slot-wrap">
          {isSpoken && onSkipOffset ? (
            <button
              type="button"
              onClick={() => onSkipOffset(30)}
              aria-label={labels.forward30 || '+30s'}
              className="music-transport-btn w-11 h-11 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <RotateCw size={18} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onNext}
              aria-label={labels.next}
              title={labels.next}
              className="music-transport-btn w-10 h-10 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <SkipForward size={18} />
            </button>
          )}
        </span>

        {!isSpoken && (
          <span className="music-slot-wrap">
            <button
              type="button"
              onClick={onCycleRepeat}
              aria-pressed={repeat !== 'off'}
              aria-label={`${labels.repeat} (${repeat})`}
              title={`${labels.repeat} (${repeat})`}
              className={`music-transport-btn relative w-10 h-10 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center transition-colors ${
                repeat !== 'off'
                  ? 'text-[var(--music-accent-strong)]'
                  : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
              }`}
            >
              {repeat === 'one' ? <Repeat1 size={16} /> : <Repeat size={16} />}
              {repeat !== 'off' && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-[var(--tl-accent,#38bdf8)]"
                />
              )}
            </button>
          </span>
        )}

        {showVolume && onToggleMute && onVolumeChange && (
          <div className="hidden md:flex items-center gap-1.5 ml-2">
            <span className="music-slot-wrap">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={muted ? labels.unmute : labels.mute}
                className="w-8 h-8 rounded-full music-tier1 border border-transparent inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
              >
                {muted || volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
            </span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={muted ? 0 : volume}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              aria-label="Volume"
              className="w-20 accent-[var(--tl-accent,#38bdf8)] cursor-pointer"
            />
          </div>
        )}
      </div>

      {/* Magnetic Scrubber Row */}
      <div className="flex items-center gap-2 relative">
        <span className="text-[11px] font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] w-10 text-right shrink-0">
          {formatMusicClock(clampedCur)}
        </span>

        <div
          className="relative flex-1 flex items-center h-6 group"
          onMouseLeave={() => setHoverSec(null)}
          onMouseMove={(e) => {
            if (safeDur <= 0) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            setHoverSec(ratio * safeDur);
          }}
        >
          {hoverSec !== null && safeDur > 0 && (
            <span
              className="pointer-events-none absolute -top-6 z-20 px-1.5 py-0.5 rounded bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[10px] font-mono tabular-nums text-[var(--tl-text-primary,#f1f5f9)] shadow"
              style={{ left: `clamp(0px, ${(hoverSec / safeDur) * 100}% - 18px, calc(100% - 36px))` }}
            >
              {formatMusicClock(hoverSec)}
            </span>
          )}
          <input
            type="range"
            min={0}
            max={Math.max(1, safeDur)}
            step={0.5}
            value={Math.min(clampedCur, Math.max(1, safeDur))}
            disabled={safeDur <= 0}
            onChange={(e) => onSeek(Number(e.target.value))}
            aria-label={labels.seek || 'Seek'}
            style={(() => {
              const playedPct = safeDur > 0 ? Math.max(0, Math.min(100, (clampedCur / safeDur) * 100)) : 0;
              const bufPct =
                safeDur > 0 && typeof bufferedSec === 'number' && Number.isFinite(bufferedSec)
                  ? Math.max(playedPct, Math.min(100, (bufferedSec / safeDur) * 100))
                  : playedPct;
              return {
                '--scrubber-pct': `${playedPct}%`,
                '--scrubber-buf-pct': `${bufPct}%`,
              } as React.CSSProperties;
            })()}
            className={`music-scrubber-range w-full ${compact ? 'h-6' : 'h-5'} cursor-pointer`}
          />
        </div>

        {/* Clickable Right Timestamp toggling Total Duration <-> Remaining Time (§6) */}
        <button
          type="button"
          onClick={() => setShowRemaining((v) => !v)}
          title={labels.toggleRemaining}
          aria-label={labels.toggleRemaining}
          className="text-[11px] font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] w-11 text-left shrink-0"
        >
          {showRemaining && safeDur > 0 ? `-${formatMusicClock(remaining)}` : formatMusicClock(safeDur)}
        </button>
      </div>
    </div>
  );
};
