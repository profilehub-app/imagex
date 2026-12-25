import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { AlertCircle, Check, Clock, Download, Heart, Loader2, Pause, Play } from 'lucide-react';
import {
  animateButtonWidthChange,
  emitContagiousWave,
  isMusicMotionDisabled,
  playMusicUiSound,
  spawnDownloadSparks,
  spawnHeartHalo,
  triggerDownloadErrorShake,
  type MusicUiSoundKind,
} from './musicLivingMotion';

type MusicActionButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  icon: React.ReactNode;
  activeIcon?: React.ReactNode;
  busy?: boolean;
  iconSize?: number;
  label?: string;
  primary?: boolean;
  sound?: MusicUiSoundKind;
  shellClassName?: string;
};

export function MusicActionButton({
  icon,
  activeIcon,
  busy,
  iconSize = 18,
  label,
  primary = false,
  sound,
  shellClassName = '',
  className = '',
  onClick,
  ...props
}: MusicActionButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const previousWidth = useRef(0);
  const previousLabel = useRef(label);
  const pressed = props['aria-pressed'] === true;

  useLayoutEffect(() => {
    const button = ref.current;
    if (!label || !button) return;
    previousWidth.current = previousWidth.current && previousLabel.current !== label
      ? animateButtonWidthChange(button, previousWidth.current)
      : parseFloat(getComputedStyle(button).width);
    previousLabel.current = label;
  }, [label]);

  return (
    <button
      {...props}
      ref={ref}
      type="button"
      aria-busy={busy || undefined}
      className={`music-btn-3d shrink-0 ${className}`}
      onClick={(event) => {
        const button = event.currentTarget;
        const next = !pressed;
        onClick?.(event);
        if (!sound || event.defaultPrevented) return;
        playMusicUiSound(sound, next);
        if (!next || isMusicMotionDisabled()) return;
        if (sound === 'heart' || sound === 'save') spawnHeartHalo(button);
        if (sound === 'heart' || sound === 'bell' || sound === 'save') {
          emitContagiousWave(button, sound === 'heart' ? 'love' : sound === 'bell' ? 'chime' : 'save');
          const visual = button.querySelector('.music-fx-layer');
          const animationClass = {
            heart: 'heart-pop',
            bell: 'music-bell-swing',
            save: 'music-bookmark-boing',
          }[sound];
          if (visual) {
            visual.classList.remove(animationClass);
            void visual.getBoundingClientRect();
            visual.classList.add(animationClass);
            visual.addEventListener('animationend', () => visual.classList.remove(animationClass), { once: true });
          }
        }
      }}
    >
      <span
        className={`music-btn-shell rounded-full border border-transparent ${
          primary
            ? 'is-primary bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
            : /\bbg-/.test(shellClassName)
              ? ''
              : 'is-sculpted'
        } ${shellClassName}`}
      >
        <span className="music-btn-face-3d leading-tight">
          <span className="music-btn-icon-upright" aria-hidden="true">
            <span className="music-fx-layer">
              <span className="music-morph-box" style={{ width: iconSize, height: iconSize }}>
                {busy ? (
                  <span className="music-morph-layer is-bloom" data-on={true}>
                    <Loader2 size={iconSize} className="music-action-spinner" />
                  </span>
                ) : (
                  <>
                    <span className="music-morph-layer" data-on={!activeIcon || !pressed}>{icon}</span>
                    {activeIcon && <span className="music-morph-layer is-bloom" data-on={pressed}>{activeIcon}</span>}
                  </>
                )}
              </span>
            </span>
          </span>
          {label}
        </span>
      </span>
    </button>
  );
}

type MusicPlayButtonProps = Omit<MusicActionButtonProps, 'icon' | 'activeIcon' | 'primary'>;

export function MusicPlayButton({ iconSize = 18, ...props }: MusicPlayButtonProps) {
  return <MusicActionButton {...props} primary iconSize={iconSize}
    icon={<Play size={iconSize} fill="currentColor" className="translate-x-[1px]" />}
    activeIcon={<Pause size={iconSize} fill="currentColor" />}
  />;
}

type MusicLikeButtonProps = Omit<MusicActionButtonProps, 'icon' | 'activeIcon' | 'sound'>;

export function MusicLikeButton({ iconSize = 16, shellClassName = '', ...props }: MusicLikeButtonProps) {
  const liked = props['aria-pressed'] === true;
  return (
    <MusicActionButton
      {...props}
      sound="heart"
      iconSize={iconSize}
      shellClassName={`${liked ? 'is-liked-active ' : ''}${shellClassName}`.trim()}
      icon={<Heart size={iconSize} />}
      activeIcon={<Heart size={iconSize} fill="currentColor" />}
    />
  );
}

export type MusicDownloadVisualState = 'idle' | 'queued' | 'downloading' | 'paused' | 'complete' | 'error';

type MusicDownloadButtonProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> & {
  state: MusicDownloadVisualState;
  /** Optional 0..1 progress for batch downloads (albums/playlists). */
  progress?: number | null;
  /** Optional monotonic counter incremented whenever a batch track saves offline. */
  successPulseKey?: number;
  /** Optional monotonic counter incremented whenever a batch track fails offline. */
  errorPulseKey?: number;
  iconSize?: number;
  label?: string;
  shellClassName?: string;
};

/**
 * Universal Music Hub download button with explicit idle/downloading/complete/error
 * lifecycle, 2 subtle completion sparks (only on verified completion), error shake
 * with 1-click retry, and full reduced-motion / keyboard / screen-reader support.
 */
export function MusicDownloadButton({
  state,
  progress = null,
  successPulseKey = 0,
  errorPulseKey = 0,
  iconSize = 18,
  label,
  shellClassName = '',
  className = '',
  onClick,
  ...props
}: MusicDownloadButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const prevStateRef = useRef<MusicDownloadVisualState>(state);
  const prevSuccessPulseRef = useRef<number>(successPulseKey);
  const prevErrorPulseRef = useRef<number>(errorPulseKey);

  useEffect(() => {
    const prevState = prevStateRef.current;
    const prevSuccess = prevSuccessPulseRef.current;
    const prevError = prevErrorPulseRef.current;
    prevStateRef.current = state;
    prevSuccessPulseRef.current = successPulseKey;
    prevErrorPulseRef.current = errorPulseKey;

    const stateChanged = prevState !== state;
    const started = stateChanged && (prevState === 'idle' || prevState === 'error') && state === 'downloading';
    const completed = stateChanged && prevState === 'downloading' && state === 'complete';
    const errored = (stateChanged && state === 'error') || errorPulseKey > prevError;
    const trackSaved = successPulseKey > prevSuccess && (state === 'downloading' || state === 'complete');

    if (errored) {
      emitContagiousWave(ref.current, 'error');
      triggerDownloadErrorShake(ref.current);
      return;
    }
    if (completed) {
      playMusicUiSound('save', true);
      emitContagiousWave(ref.current, 'download');
      spawnDownloadSparks(ref.current);
      return;
    }
    if (started) {
      emitContagiousWave(ref.current, 'save');
    }
    if (trackSaved) {
      emitContagiousWave(ref.current, 'download');
    }
  }, [state, successPulseKey, errorPulseKey]);

  const isDownloading = state === 'downloading';
  const isQueued = state === 'queued';
  const isPaused = state === 'paused';
  const isComplete = state === 'complete';
  const isError = state === 'error';
  const clampedProgress =
    typeof progress === 'number' && Number.isFinite(progress)
      ? Math.max(0.05, Math.min(1, progress))
      : null;
  const ringRadius = 19;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset =
    clampedProgress !== null ? ringCircumference * (1 - clampedProgress) : ringCircumference;

  const stateShell = isComplete
    ? 'is-downloaded-active'
    : isError
      ? 'is-download-error'
      : isPaused
        ? 'bg-amber-500/15 border-amber-400/40 text-amber-300'
        : isQueued
          ? 'bg-slate-500/15 border-slate-400/35 text-slate-200'
          : isDownloading
            ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] border-[var(--tl-accent-border,rgba(56,189,248,0.4))] text-[var(--music-accent-strong)]'
            : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]';

  return (
    <button
      {...props}
      ref={ref}
      type="button"
      data-download-state={state}
      aria-busy={isDownloading || undefined}
      className={`music-btn-3d shrink-0 ${className}`}
      onClick={onClick}
    >
      <span
        className={`music-btn-shell rounded-full border border-transparent ${
          /\bbg-/.test(stateShell) || /\bbg-/.test(shellClassName) ? '' : 'is-sculpted'
        } ${stateShell} ${shellClassName}`.trim()}
      >
        {isDownloading && clampedProgress !== null && (
          <svg className="music-dl-progress-ring" viewBox="0 0 44 44" aria-hidden="true">
            <circle
              cx="22"
              cy="22"
              r={ringRadius}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.18"
              strokeWidth="2"
            />
            <circle
              cx="22"
              cy="22"
              r={ringRadius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={ringCircumference}
              strokeDashoffset={ringOffset}
            />
          </svg>
        )}
        <span className="music-btn-face-3d leading-tight">
          <span className="music-btn-icon-upright" aria-hidden="true">
            <span className="music-fx-layer">
              <span className="music-morph-box" style={{ width: iconSize, height: iconSize }}>
                <span className="music-morph-layer" data-on={state === 'idle'}>
                  <Download size={iconSize} />
                </span>
                <span className="music-morph-layer is-bloom" data-on={isComplete}>
                  <Check size={iconSize} />
                </span>
                <span className="music-morph-layer is-bloom" data-on={isQueued}>
                  <Clock size={iconSize} />
                </span>
                <span className="music-morph-layer is-bloom" data-on={isPaused}>
                  <Pause size={iconSize} />
                </span>
                <span className="music-morph-layer is-bloom" data-on={isDownloading}>
                  <Loader2 size={iconSize} className="music-action-spinner" />
                </span>
                <span className="music-morph-layer is-bloom" data-on={isError}>
                  <AlertCircle size={iconSize} />
                </span>
              </span>
            </span>
          </span>
          {label}
        </span>
      </span>
    </button>
  );
}
