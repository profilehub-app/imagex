/**
 * Sleep Timer Menu (`MusicSleepTimerMenu.tsx` — Phase 10 / U6 — Plan 3 §4.2).
 *
 * Supports duration presets (`5, 10, 15, 30, 45, 60 min`), "End of track / episode / chapter"
 * (`end_of_item`), live remaining countdown, `+5 min` quick extend, and 3s smooth fade-out notice.
 */

import React, { useEffect, useState } from 'react';
import { Clock, Plus, PowerOff, Timer } from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { translations } from '../../../i18n/translations';
import { MusicBottomSheet } from '../hub/parts/MusicBottomSheet';

export interface MusicSleepTimerMenuProps {
  open: boolean;
  onClose: () => void;
}

const PRESET_MINUTES = [5, 10, 15, 30, 45, 60] as const;

function formatRemaining(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const MusicSleepTimerMenu: React.FC<MusicSleepTimerMenuProps> = ({ open, onClose }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const st = t.sleepTimerMenu;

  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);
  const sleepTimerEndsAt = useMusicPlayerStore((s) => s.sleepTimerEndsAt);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const setSleepTimer = useMusicPlayerStore((s) => s.setSleepTimer);
  const extendSleepTimer = useMusicPlayerStore((s) => s.extendSleepTimer);

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open || sleepTimerMode !== 'duration') return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, sleepTimerMode]);

  const remainingMs =
    sleepTimerMode === 'duration' && sleepTimerEndsAt ? Math.max(0, sleepTimerEndsAt - now) : 0;

  const endOfItemLabel =
    currentEntry?.kind === 'episode'
      ? st.endOfEpisode
      : currentEntry?.kind === 'chapter'
        ? st.endOfChapter
        : st.endOfTrack;

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={t.player.sleepTimer}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={420}
    >
      <div className="p-4 space-y-4">
        {/* Active Countdown Banner */}
        {sleepTimerMode !== 'off' && (
          <div className="rounded-xl p-3 bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border border-[var(--tl-accent-border,rgba(56,189,248,0.4))] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Timer size={16} className="text-[var(--music-accent-strong)] shrink-0" />
              <span className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] font-mono tabular-nums truncate">
                {sleepTimerMode === 'end_of_item'
                  ? endOfItemLabel
                  : `${st.activePrefix} ${formatRemaining(remainingMs)}`}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {sleepTimerMode === 'duration' && (
                <button
                  type="button"
                  onClick={() => extendSleepTimer(5)}
                  className="min-h-[34px] px-2.5 rounded-lg text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1"
                >
                  <Plus size={12} />5 min
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSleepTimer('off');
                  onClose();
                }}
                className="min-h-[34px] px-2.5 rounded-lg text-xs font-semibold border border-rose-400/40 text-rose-300 inline-flex items-center gap-1"
              >
                <PowerOff size={12} />
                {st.turnOff}
              </button>
            </div>
          </div>
        )}

        {/* Duration Presets */}
        <div className="grid grid-cols-3 gap-2">
          {PRESET_MINUTES.map((mins) => (
            <button
              key={mins}
              type="button"
              onClick={() => {
                setSleepTimer('duration', mins);
                onClose();
              }}
              className="min-h-[44px] rounded-xl text-xs font-bold font-mono bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)] hover:border-[var(--tl-accent,#38bdf8)] hover:text-[var(--music-accent-strong)] transition-colors"
            >
              {mins} min
            </button>
          ))}
        </div>

        {/* End of Track / Episode / Chapter */}
        <button
          type="button"
          onClick={() => {
            setSleepTimer('end_of_item');
            onClose();
          }}
          className={`w-full min-h-[44px] px-4 rounded-xl text-xs font-bold border flex items-center justify-center gap-2 transition-colors ${
            sleepTimerMode === 'end_of_item'
              ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
              : 'bg-[var(--tl-bg,#0b0f19)] border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)] hover:border-[var(--tl-accent,#38bdf8)]'
          }`}
        >
          <Clock size={14} />
          {endOfItemLabel}
        </button>

        <p className="text-[11px] text-center text-[var(--tl-text-secondary,#94a3b8)]">
          {st.fadeHint}
        </p>
      </div>
    </MusicBottomSheet>
  );
};
