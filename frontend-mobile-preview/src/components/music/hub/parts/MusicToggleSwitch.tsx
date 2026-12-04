import React from 'react';
import { playMusicUiSound } from './musicLivingMotion';

export interface MusicToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  id?: string;
  className?: string;
}

/**
 * Elastic animated toggle switch replacing raw 16px native checkboxes (AGENTS.md §4).
 */
export const MusicToggleSwitch: React.FC<MusicToggleSwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  id,
  className = '',
}) => {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => {
        if (disabled) return;
        const next = !checked;
        playMusicUiSound('switch', next);
        onChange(next);
      }}
      className={`music-btn-3d h-7 w-12 shrink-0 disabled:opacity-50 ${className}`}
    >
      <span
        aria-hidden="true"
        className={`music-btn-shell rounded-full border ${
          checked ? 'border-transparent bg-[var(--tl-accent,#38bdf8)]' : 'border-[var(--tl-border,rgba(148,163,184,0.28))] bg-white/15'
        }`}
      >
        <span className={`music-switch-thumb absolute left-[3px] top-[3px] h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-[340ms] ease-[cubic-bezier(0.34,1.56,0.64,1)] ${checked ? 'translate-x-5' : 'translate-x-0'}`} />
      </span>
    </button>
  );
};
