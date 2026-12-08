import React, { useLayoutEffect, useRef } from 'react';
import { Heart, Loader2, Pause, Play } from 'lucide-react';
import {
  animateButtonWidthChange,
  emitContagiousWave,
  isMusicMotionDisabled,
  playMusicUiSound,
  spawnHeartHalo,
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
                <span className="music-morph-layer" data-on={!busy && (!activeIcon || !pressed)}>{icon}</span>
                {activeIcon && <span className="music-morph-layer is-bloom" data-on={!busy && pressed}>{activeIcon}</span>}
                {busy !== undefined && (
                  <span className="music-morph-layer is-bloom" data-on={busy}>
                    <Loader2 size={iconSize} className="music-action-spinner" />
                  </span>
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
