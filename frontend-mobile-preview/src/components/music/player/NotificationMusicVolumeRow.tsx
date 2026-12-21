import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Volume1, Volume2, VolumeX } from 'lucide-react';
import {
  resolveMusicVolumeCapabilities,
  type MusicVolumeCapabilities,
} from '../../../services/musicVolumePlatform';

export interface NotificationMusicVolumeRowProps {
  volume: number;
  muted: boolean;
  isEn: boolean;
  isRemote?: boolean;
  dspActive?: boolean;
  isOverlaySurface?: boolean;
  capabilities?: MusicVolumeCapabilities;
  onHaptic?: (kind: 'tick' | 'confirm') => void;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
}

/**
 * Accessible native range volume slider + mute toggle shared between the
 * Windows Desktop Overlay and the in-drawer NotificationMusicCard.
 * Differentiates behavior across Windows Desktop, Desktop Web, Android, and iOS PWA.
 */
export const NotificationMusicVolumeRow: React.FC<NotificationMusicVolumeRowProps> = ({
  volume,
  muted,
  isEn,
  isRemote = false,
  dspActive = false,
  isOverlaySurface = false,
  capabilities,
  onHaptic,
  onSetVolume,
  onToggleMute,
}) => {
  const caps = useMemo(
    () =>
      capabilities ??
      resolveMusicVolumeCapabilities({
        isRemote,
        dspActive,
        isOverlaySurface,
      }),
    [capabilities, isRemote, dspActive, isOverlaySurface],
  );

  const safeVolume =
    typeof volume === 'number' && Number.isFinite(volume)
      ? Math.max(0, Math.min(1, volume))
      : 0.9;
  const externalPct = Math.round((muted ? 0 : safeVolume) * 100);

  const [optimisticPct, setOptimisticPct] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const pendingTimerRef = useRef<number | null>(null);
  const lastHapticBucketRef = useRef<number>(Math.floor(externalPct / 10));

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
  const effectiveMutedVisual = caps.hardwareVolumeOnly
    ? muted
    : optimisticPct !== null
      ? optimisticPct === 0
      : muted || safeVolume === 0;

  const muteLabel = muted
    ? isEn
      ? 'Unmute'
      : 'Ativar som'
    : isEn
      ? 'Mute'
      : 'Silenciar';

  const sliderLabel = isRemote
    ? isEn
      ? 'Remote device volume'
      : 'Volume do dispositivo remoto'
    : caps.platform === 'android'
      ? isEn
        ? 'App volume'
        : 'Volume do app'
      : 'Volume';

  const hardwareHint = muted
    ? isEn
      ? 'Muted — tap to unmute'
      : 'Silenciado — toque para ativar'
    : caps.platform === 'ios_pwa'
      ? isEn
        ? 'Use device buttons (iOS PWA)'
        : 'Use os botões físicos (iOS PWA)'
      : isEn
        ? 'Use device volume buttons (iOS)'
        : 'Use os botões físicos do iOS';

  return (
    <div
      data-notif-volume-row="true"
      data-notif-volume-platform={caps.platform}
      data-notif-volume-mode={
        caps.hardwareVolumeOnly
          ? 'ios-hardware-only'
          : caps.touchMode
            ? 'touch-slider'
            : 'desktop-slider'
      }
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
          if (caps.useHaptics) {
            onHaptic?.('confirm');
          }
          onToggleMute();
        }}
        className={`${
          caps.touchMode ? 'w-9 h-9' : 'w-8 h-8'
        } rounded-full inline-flex items-center justify-center text-slate-300 hover:text-slate-100 hover:bg-white/10 active:scale-95 transition-all shrink-0 cursor-pointer`}
        aria-label={muteLabel}
      >
        {effectiveMutedVisual ? (
          <VolumeX size={caps.touchMode ? 16 : 15} />
        ) : caps.hardwareVolumeOnly || shownPct >= 50 ? (
          <Volume2 size={caps.touchMode ? 16 : 15} />
        ) : (
          <Volume1 size={caps.touchMode ? 16 : 15} />
        )}
      </button>

      {caps.hardwareVolumeOnly ? (
        <div className="flex-1 min-w-0 flex items-center justify-between gap-2">
          <span
            data-notif-volume-hw-hint="true"
            className="text-[11.5px] leading-snug text-slate-300/85 truncate"
          >
            {hardwareHint}
          </span>
          <span
            aria-hidden="true"
            data-notif-volume-value="true"
            className="text-[10px] font-mono uppercase tracking-wide px-1.5 py-0.5 rounded-md border text-slate-300/80 shrink-0"
            style={{ borderColor: 'var(--tl-border, rgba(255, 255, 255, 0.16))' }}
          >
            {muted ? (isEn ? 'Muted' : 'Mudo') : caps.platform === 'ios_pwa' ? 'iOS PWA' : 'iOS'}
          </span>
        </div>
      ) : (
        <>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={shownPct}
            data-notif-volume-slider="true"
            aria-label={sliderLabel}
            aria-valuetext={`${shownPct}%`}
            onPointerDown={() => {
              isDraggingRef.current = true;
              setIsDragging(true);
              lastHapticBucketRef.current = Math.floor(shownPct / 10);
              clearPendingTimer();
            }}
            onChange={(e) => {
              const nextPct = Math.max(0, Math.min(100, Math.round(Number(e.target.value))));
              setOptimisticPct(nextPct);
              if (!isDraggingRef.current) {
                schedulePendingClear();
              }
              if (caps.useHaptics) {
                const nextBucket = Math.floor(nextPct / 10);
                if (
                  nextPct === 0 ||
                  nextPct === 100 ||
                  nextBucket !== lastHapticBucketRef.current
                ) {
                  lastHapticBucketRef.current = nextBucket;
                  onHaptic?.('tick');
                }
              }
              onSetVolume(Number((nextPct / 100).toFixed(2)));
            }}
            style={
              {
                '--slider-progress': `${shownPct}%`,
              } as React.CSSProperties
            }
            className={`notif-vol-slider flex-1 min-w-0${caps.touchMode ? ' is-touch' : ''}`}
          />

          <span
            aria-hidden="true"
            data-notif-volume-value="true"
            className="w-9 text-right text-[10.5px] font-mono tabular-nums text-slate-300/75 shrink-0"
          >
            {shownPct}%
          </span>
        </>
      )}
    </div>
  );
};
