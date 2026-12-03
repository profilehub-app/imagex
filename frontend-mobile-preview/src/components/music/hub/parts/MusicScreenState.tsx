/**
 * Unified empty / offline / error / loading state card for Music Hub screens.
 */

import React from 'react';
import { AlertTriangle, Music, WifiOff, RefreshCw } from 'lucide-react';

export interface MusicScreenStateProps {
  variant: 'loading' | 'empty' | 'offline' | 'error' | 'not_found';
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}

export const MusicScreenState: React.FC<MusicScreenStateProps> = ({
  variant,
  title,
  description,
  actionLabel,
  onAction,
  secondaryActionLabel,
  onSecondaryAction,
}) => {
  if (variant === 'loading') {
    return (
      <div
        role="status"
        aria-busy="true"
        className="w-full py-10 flex flex-col items-center justify-center gap-3 text-center"
      >
        <div className="w-8 h-8 rounded-full border-2 border-[var(--tl-border-strong,rgba(148,163,184,0.25))] border-t-[var(--tl-accent,#38bdf8)] animate-spin" />
        <p className="text-sm font-medium text-[var(--tl-text-secondary,#94a3b8)]">{title}</p>
      </div>
    );
  }

  const Icon =
    variant === 'offline'
      ? WifiOff
      : variant === 'error'
        ? AlertTriangle
        : Music;

  return (
    <div className="w-full max-w-md mx-auto my-8 rounded-2xl border border-[var(--tl-border,rgba(148,163,184,0.16))] bg-[var(--tl-surface-elevated,rgba(15,23,42,0.6))] p-6 text-center space-y-3">
      <div className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] text-[var(--tl-text-secondary,#94a3b8)]">
        <Icon size={22} />
      </div>
      <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{title}</h2>
      {description && (
        <p className="text-sm text-[var(--tl-text-secondary,#94a3b8)] leading-relaxed">{description}</p>
      )}
      {(actionLabel || secondaryActionLabel) && (
        <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
          {actionLabel && onAction && (
            <button
              type="button"
              onClick={onAction}
              className="min-h-[44px] px-4 py-2 rounded-full text-sm font-semibold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-2 hover:opacity-95 transition-opacity"
            >
              {variant === 'error' && <RefreshCw size={15} />}
              {actionLabel}
            </button>
          )}
          {secondaryActionLabel && onSecondaryAction && (
            <button
              type="button"
              onClick={onSecondaryAction}
              className="min-h-[44px] px-4 py-2 rounded-full text-sm font-medium border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
            >
              {secondaryActionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
