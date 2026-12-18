import React, { useEffect, useRef, useState } from 'react';
import { Lock, Shield, ShieldCheck } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import { getSpeedClass } from '../../services/motionConfig';
import { soundEffects } from '../../services/soundEffects';
import type { AnimationSpeed, Language } from '../../types';

export interface SafeModeToggleButtonProps {
  variant?: 'header' | 'sidebar' | 'mobile' | 'toolbar';
  compact?: boolean;
  onAction?: () => void;
  className?: string;
}

export interface SafeModeToggleViewProps {
  variant: 'header' | 'sidebar' | 'mobile' | 'toolbar';
  compact?: boolean;
  enabled: boolean;
  pinEnabled: boolean;
  disabled?: boolean;
  confirmAnim?: 'locked' | 'unlocked' | null;
  lang: Language;
  disableAllAnimations: boolean;
  animationSpeed?: AnimationSpeed;
  onClick: () => void;
  className?: string;
}

export const SafeModeToggleView: React.FC<SafeModeToggleViewProps> = ({
  variant,
  compact = false,
  enabled,
  pinEnabled,
  disabled = false,
  confirmAnim = null,
  lang,
  disableAllAnimations,
  animationSpeed,
  onClick,
  className = '',
}) => {
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(animationSpeed);

  const label = enabled ? t.toggleLabelLocked : t.toggleLabelUnlocked;
  const badgeLabel = enabled ? t.statusLockedBadge : t.statusUnlockedBadge;
  const tooltip = `${enabled ? t.toggleTitleLocked : t.toggleTitleUnlocked} (${t.shortcutHint})`;

  const isHeaderVariant = variant === 'header';
  const interactiveMotionClass = noAnim
    ? ''
    : isHeaderVariant
      ? `safe-mode-header-btn ${speedClass}`
      : variant === 'mobile' || compact
        ? `cute-icon-btn ${speedClass}`
        : variant === 'sidebar'
          ? `cute-row-btn ${speedClass}`
          : `cute-press cute-icon-btn ${speedClass}`;

  const iconWrapClass = noAnim
    ? 'relative inline-flex items-center justify-center shrink-0'
    : 'relative inline-flex items-center justify-center shrink-0 cute-tilt-hop transition-transform';

  const iconMotionClass = confirmAnim && !noAnim ? 'inline-flex bookmark-boing' : 'inline-flex';
  const badgeMotionClass = noAnim ? '' : 'cute-badge-pop';
  const isTimelineSurface = variant === 'mobile' || variant === 'toolbar';

  const surfaceStyles = isHeaderVariant
    ? 'bg-surface-elevated border-border text-slate-300 hover:text-slate-100 hover:border-brand-500/40'
    : isTimelineSurface
      ? enabled
        ? 'bg-emerald-500/15 border-emerald-500/45 text-[var(--tl-text-primary)] hover:bg-emerald-500/20'
        : 'bg-[var(--tl-surface-elevated)] border-[var(--tl-border)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)]'
      : enabled
        ? 'safe-toggle-locked text-[var(--text-primary)]'
        : 'bg-surface-elevated border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-brand-500/40';

  const iconColor = enabled ? 'text-emerald-500' : 'text-brand-400';

  if (variant === 'mobile') {
    return (
      <button
        type="button"
        data-safe-mode-toggle="true"
        data-safe-mode-enabled={enabled ? 'true' : 'false'}
        disabled={disabled}
        onClick={onClick}
        aria-pressed={enabled}
        aria-label={tooltip}
        title={tooltip}
        className={`relative min-w-[40px] min-h-[40px] rounded-full border flex items-center justify-center transition-colors shrink-0 cursor-pointer disabled:opacity-60 ${surfaceStyles} ${interactiveMotionClass} ${className}`.trim()}
      >
        <span className={iconWrapClass}>
          {confirmAnim && !noAnim && (
            <span
              aria-hidden="true"
              className="absolute -inset-1.5 rounded-full bg-emerald-400/25 pointer-events-none cute-halo-pulse"
            />
          )}
          <span className={iconMotionClass}>
            {enabled ? (
              <ShieldCheck className={`w-5 h-5 ${iconColor}`} aria-hidden="true" />
            ) : (
              <Shield className={`w-5 h-5 ${iconColor}`} aria-hidden="true" />
            )}
          </span>
        </span>
        {enabled && (
          <span
            aria-hidden="true"
            className={`absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-[var(--tl-surface)] ${badgeMotionClass}`}
          />
        )}
      </button>
    );
  }

  if (variant === 'sidebar') {
    return (
      <button
        type="button"
        data-safe-mode-toggle="true"
        data-safe-mode-enabled={enabled ? 'true' : 'false'}
        disabled={disabled}
        onClick={onClick}
        aria-pressed={enabled}
        aria-label={tooltip}
        title={tooltip}
        className={`w-full flex items-center ${compact ? 'justify-center px-2' : 'justify-between px-3'} py-2.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-60 ${surfaceStyles} ${interactiveMotionClass} ${className}`.trim()}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <span className={iconWrapClass}>
            {confirmAnim && !noAnim && (
              <span
                aria-hidden="true"
                className="absolute -inset-1.5 rounded-full bg-emerald-400/25 pointer-events-none cute-halo-pulse"
              />
            )}
            <span className={iconMotionClass}>
              {enabled ? (
                <ShieldCheck size={16} className={iconColor} aria-hidden="true" />
              ) : (
                <Shield size={16} className={iconColor} aria-hidden="true" />
              )}
            </span>
          </span>
          {!compact && <span className="truncate">{label}</span>}
        </span>

        {!compact && (
          <span
            key={enabled ? 'locked' : 'unlocked'}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 border ${
              enabled
                ? 'bg-emerald-500/20 text-emerald-500 border-emerald-500/35 safe-status-badge-locked'
                : 'bg-surface border-border text-[var(--text-secondary)]'
            } ${badgeMotionClass}`}
          >
            {pinEnabled && enabled && <Lock size={10} aria-hidden="true" />}
            <span>{badgeLabel}</span>
          </span>
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      data-safe-mode-toggle="true"
      data-safe-mode-enabled={enabled ? 'true' : 'false'}
      disabled={disabled}
      onClick={onClick}
      aria-pressed={enabled}
      aria-label={tooltip}
      title={tooltip}
      className={`inline-flex items-center gap-1.5 ${isHeaderVariant ? 'h-10 px-3 rounded-xl text-xs font-semibold transition-all active:scale-95' : 'px-2.5 py-1.5 rounded-xl text-xs font-bold transition-colors'} border shadow-sm shrink-0 cursor-pointer disabled:opacity-60 ${surfaceStyles} ${interactiveMotionClass} ${className}`.trim()}
    >
      <span className={iconWrapClass}>
        {confirmAnim && !noAnim && (
          <span
            aria-hidden="true"
            className="absolute -inset-1.5 rounded-full bg-emerald-400/25 pointer-events-none cute-halo-pulse"
          />
        )}
        <span className={iconMotionClass}>
          {enabled ? (
            <ShieldCheck size={16} className={iconColor} aria-hidden="true" />
          ) : (
            <Shield size={16} className={iconColor} aria-hidden="true" />
          )}
        </span>
      </span>

      <span className={isHeaderVariant ? 'hidden sm:inline truncate text-slate-200' : 'truncate'}>
        {label}
      </span>

      {pinEnabled && enabled && (
        <Lock size={11} className="text-emerald-500 shrink-0 hidden md:inline" aria-hidden="true" />
      )}

      {!isHeaderVariant && (
        <span
          key={enabled ? 'locked-pill' : 'unlocked-pill'}
          className={`hidden xl:inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-bold border ${
            enabled
              ? 'bg-emerald-500/20 text-emerald-500 border-emerald-500/35 safe-status-badge-locked'
              : 'bg-surface border-border text-[var(--text-secondary)]'
          } ${badgeMotionClass}`}
        >
          {badgeLabel}
        </span>
      )}
    </button>
  );
};

export const SafeModeToggleButton: React.FC<SafeModeToggleButtonProps> = ({
  variant = 'header',
  compact = false,
  onAction,
  className = '',
}) => {
  const settings = useAppStore((state) => state.settings);
  const addNotification = useAppStore((state) => state.addNotification);

  const enabled = useContentSafetyStore((state) => state.enabled);
  const pinEnabled = useContentSafetyStore((state) => state.pinEnabled);
  const loading = useContentSafetyStore((state) => state.loading);
  const toggleSafeMode = useContentSafetyStore((state) => state.toggleSafeMode);
  const openPinModal = useContentSafetyStore((state) => state.openPinModal);

  const [submitting, setSubmitting] = useState(false);
  const [confirmAnim, setConfirmAnim] = useState<'locked' | 'unlocked' | null>(null);
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (animTimerRef.current) clearTimeout(animTimerRef.current);
    };
  }, []);

  const lang: Language = settings?.language || 'pt-BR';
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(settings?.disableAllAnimations);
  const soundEnabled = settings?.soundEnabled !== false;

  const triggerConfirmAnim = (kind: 'locked' | 'unlocked') => {
    if (noAnim) return;
    setConfirmAnim(kind);
    if (animTimerRef.current) clearTimeout(animTimerRef.current);
    animTimerRef.current = setTimeout(() => {
      setConfirmAnim(null);
    }, 540);
  };

  const handleToggle = async () => {
    if (submitting || loading) return;
    soundEffects.click(soundEnabled);

    if (enabled) {
      if (pinEnabled) {
        onAction?.();
        openPinModal('unlock', () => {
          triggerConfirmAnim('unlocked');
        });
        return;
      }

      setSubmitting(true);
      try {
        const res = await toggleSafeMode(false);
        if (res.ok) {
          soundEffects.notifySuccess(soundEnabled);
          triggerConfirmAnim('unlocked');
          addNotification({
            type: 'info',
            title: t.unlockedToastTitle,
            message: t.unlockedToastDesc,
          });
          onAction?.();
        } else if (res.errorCode === 'SAFE_MODE_PIN_REQUIRED' || res.errorCode === 'SAFE_MODE_INVALID_PIN') {
          onAction?.();
          openPinModal('unlock', () => {
            triggerConfirmAnim('unlocked');
          });
        } else {
          soundEffects.notifyError(soundEnabled);
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    try {
      const res = await toggleSafeMode(true);
      if (res.ok) {
        soundEffects.notifySuccess(soundEnabled);
        triggerConfirmAnim('locked');
        addNotification({
          type: 'success',
          title: t.lockedToastTitle,
          message: t.lockedToastDesc,
        });
        onAction?.();
      } else {
        soundEffects.notifyError(soundEnabled);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeModeToggleView
      variant={variant}
      compact={compact}
      enabled={enabled}
      pinEnabled={pinEnabled}
      disabled={submitting || loading}
      confirmAnim={confirmAnim}
      lang={lang}
      disableAllAnimations={noAnim}
      animationSpeed={settings?.animationSpeed}
      onClick={handleToggle}
      className={className}
    />
  );
};
