import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Volume1, Volume2, VolumeX } from 'lucide-react';

export interface NotificationMusicVolumeRowProps {
  volume: number;
  muted: boolean;
  isEn: boolean;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
}

/**
 * Accessible native range volume slider + mute toggle shared between the
 * Overlay Notification Center and the in-drawer NotificationMusicCard.
 */
export const NotificationMusicVolumeRow: React.FC<NotificationMusicVolumeRowProps> = ({
  volume,
  muted,
  isEn,
  onSetVolume,
  onToggleMute,
}) => {
  const safeVolume =
    typeof volume === 'number' && Number.isFinite(volume)
      ? Math.max(0, Math.min(1, volume))
      : 0.9;
  const externalPct = Math.round((muted ? 0 : safeVolume) * 100);

  const [optimisticPct, setOptimisticPct] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const pendingTimerRef = useRef<number | null>(null);

  const clearPendingTimer = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
  }, []);

  const schedulePendingClear = useCallback(() => {
    clearPendingTimer();
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = null;
      if (!isDraggingRef.current) {
        setOptimisticPct(null);
      }
    }, 450);
  }, [clearPendingTimer]);

  useEffect(() => {
    if (!isDragging) return;
    const finishDrag = () => {
      isDraggingRef.current = false;
      setIsDragging(false);
      schedulePendingClear();
    };
    window.addEventListener('pointerup', finishDrag, true);
    window.addEventListener('pointercancel', finishDrag, true);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('pointerup', finishDrag, true);
      window.removeEventListener('pointercancel', finishDrag, true);
      window.removeEventListener('blur', finishDrag);
    };
  }, [isDragging, schedulePendingClear]);

  useEffect(() => {
    if (
      !isDraggingRef.current &&
      optimisticPct !== null &&
      Math.abs(externalPct - optimisticPct) <= 1
    ) {
      clearPendingTimer();
      setOptimisticPct(null);
    }
  }, [externalPct, optimisticPct, clearPendingTimer]);

  useEffect(() => {
    return () => {
      clearPendingTimer();
    };
  }, [clearPendingTimer]);

  const shownPct = optimisticPct !== null ? optimisticPct : externalPct;
  const effectiveMutedVisual =
    optimisticPct !== null ? optimisticPct === 0 : muted || safeVolume === 0;

  const muteLabel = muted
    ? isEn
      ? 'Unmute'
      : 'Ativar som'
    : isEn
      ? 'Mute'
      : 'Silenciar';

  return (
    <div
      data-notif-volume-row="true"
      className="mt-2 pt-2 border-t flex items-center gap-2"
      style={{ borderColor: 'var(--tl-border, rgba(255, 255, 255, 0.1))' }}
    >
      <button
        type="button"
        data-notif-volume-mute="true"
        onClick={() => {
          clearPendingTimer();
          isDraggingRef.current = false;
          setIsDragging(false);
          setOptimisticPct(null);
          onToggleMute();
        }}
        className="w-8 h-8 rounded-full inline-flex items-center justify-center text-slate-300 hover:text-slate-100 hover:bg-white/10 active:scale-95 transition-all shrink-0 cursor-pointer"
        aria-label={muteLabel}
      >
        {effectiveMutedVisual ? (
          <VolumeX size={15} />
        ) : shownPct < 50 ? (
          <Volume1 size={15} />
        ) : (
          <Volume2 size={15} />
        )}
      </button>

      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={shownPct}
        data-notif-volume-slider="true"
        aria-label={isEn ? 'Volume' : 'Volume'}
        aria-valuetext={`${shownPct}%`}
        onPointerDown={() => {
          isDraggingRef.current = true;
          setIsDragging(true);
          clearPendingTimer();
        }}
        onChange={(e) => {
          const nextPct = Math.max(0, Math.min(100, Math.round(Number(e.target.value))));
          setOptimisticPct(nextPct);
          if (!isDraggingRef.current) {
            schedulePendingClear();
          }
          onSetVolume(Number((nextPct / 100).toFixed(2)));
        }}
        style={
          {
            '--slider-progress': `${shownPct}%`,
          } as React.CSSProperties
        }
        className="notif-vol-slider flex-1 min-w-0"
      />

      <span
        aria-hidden="true"
        data-notif-volume-value="true"
        className="w-9 text-right text-[10.5px] font-mono tabular-nums text-slate-300/75 shrink-0"
      >
        {shownPct}%
      </span>
    </div>
  );
};
