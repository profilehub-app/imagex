import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  normalizeSafetyOverrideKey,
  useContentSafetyStore,
} from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import { getSpeedClass } from '../../services/motionConfig';
import { soundEffects } from '../../services/soundEffects';
import type {
  AnimationSpeed,
  ContentSafetyEntityType,
  ContentSafetyMeta,
  ContentSafetyOverrideValue,
  Language,
} from '../../types';

export interface ContentSafetyBadgeViewProps {
  safeModeEnabled: boolean;
  safetyMeta?: ContentSafetyMeta;
  overrideState?: 'nsfw' | 'sfw' | 'auto';
  lang: Language;
  disableAllAnimations: boolean;
  className?: string;
}

export const ContentSafetyBadgeView: React.FC<ContentSafetyBadgeViewProps> = ({
  safeModeEnabled,
  safetyMeta,
  overrideState,
  lang,
  disableAllAnimations,
  className = '',
}) => {
  if (safeModeEnabled) return null;

  const effectiveOverride = overrideState || safetyMeta?.override || 'auto';
  const effectiveIsNsfw =
    effectiveOverride === 'nsfw'
      ? true
      : effectiveOverride === 'sfw'
        ? false
        : Boolean(safetyMeta?.isNsfw);

  if (!effectiveIsNsfw) return null;

  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const badgeMotion = disableAllAnimations ? '' : 'cute-badge-pop';

  return (
    <span
      data-safety-badge="nsfw"
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold border bg-rose-500/15 border-rose-500/40 text-rose-400 shrink-0 ${badgeMotion} ${className}`.trim()}
    >
      <ShieldAlert size={10} aria-hidden="true" />
      <span>{t.overrideBadgeNsfw}</span>
    </span>
  );
};

export const ContentSafetyBadge: React.FC<{
  entityType?: ContentSafetyEntityType;
  entityId?: string;
  safetyMeta?: ContentSafetyMeta;
  className?: string;
}> = ({ entityType, entityId, safetyMeta, className }) => {
  const settings = useAppStore((s) => s.settings);
  const enabled = useContentSafetyStore((s) => s.enabled);
  const storeOverride = useContentSafetyStore((s) => {
    if (!entityType || !entityId) return undefined;
    const normKey = normalizeSafetyOverrideKey(entityType, entityId);
    return s.overrides[entityType]?.[normKey] ?? s.overrides[entityType]?.[entityId];
  });

  return (
    <ContentSafetyBadgeView
      safeModeEnabled={enabled}
      safetyMeta={safetyMeta}
      overrideState={storeOverride}
      lang={settings?.language || 'pt-BR'}
      disableAllAnimations={Boolean(settings?.disableAllAnimations)}
      className={className}
    />
  );
};

export interface ContentSafetyMenuViewProps {
  safeModeEnabled: boolean;
  safetyMeta?: ContentSafetyMeta;
  overrideState?: 'nsfw' | 'sfw' | 'auto';
  variant?: 'menu' | 'icon' | 'pill';
  lang: Language;
  disableAllAnimations: boolean;
  animationSpeed?: AnimationSpeed;
  busy?: boolean;
  confirmPulse?: boolean;
  onSelectOverride: (next: ContentSafetyOverrideValue) => void;
  className?: string;
}

export const ContentSafetyMenuView: React.FC<ContentSafetyMenuViewProps> = ({
  safeModeEnabled,
  safetyMeta,
  overrideState,
  variant = 'menu',
  lang,
  disableAllAnimations,
  animationSpeed,
  busy = false,
  confirmPulse = false,
  onSelectOverride,
  className = '',
}) => {
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(animationSpeed);

  const effectiveOverride = overrideState || safetyMeta?.override || 'auto';
  const effectiveIsNsfw =
    effectiveOverride === 'nsfw'
      ? true
      : effectiveOverride === 'sfw'
        ? false
        : Boolean(safetyMeta?.isNsfw);

  const pressCls = noAnim ? '' : `cute-press ${speedClass}`;
  const iconBtnCls = noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`;
  const rowBtnCls = noAnim ? '' : `cute-row-btn ${speedClass}`;
  const tiltHopCls = noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop';
  const confirmCls = confirmPulse && !noAnim ? 'bookmark-boing' : '';

  if (variant === 'icon') {
    const nextState: ContentSafetyOverrideValue = safeModeEnabled
      ? 'nsfw'
      : effectiveIsNsfw
        ? 'sfw'
        : 'nsfw';
    const label = safeModeEnabled
      ? t.overrideMarkNsfw
      : effectiveIsNsfw
        ? t.overrideMarkSafe
        : t.overrideMarkNsfw;

    return (
      <button
        type="button"
        data-safety-override-trigger="icon"
        disabled={busy}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onSelectOverride(nextState);
        }}
        title={label}
        aria-label={label}
        className={`relative p-1.5 rounded-lg bg-surface-elevated border border-border transition-colors cursor-pointer disabled:opacity-50 ${
          effectiveIsNsfw && !safeModeEnabled
            ? 'text-rose-400 hover:bg-emerald-500/15 hover:text-emerald-400 hover:border-emerald-500/40'
            : 'text-[var(--text-secondary)] hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/40'
        } ${iconBtnCls} ${className}`.trim()}
      >
        {confirmPulse && !noAnim && (
          <span
            aria-hidden="true"
            className="absolute -inset-1 rounded-lg bg-brand-400/25 pointer-events-none cute-halo-pulse"
          />
        )}
        <span className={`${tiltHopCls} ${confirmCls}`.trim()}>
          {effectiveIsNsfw && !safeModeEnabled ? (
            <Eye size={13} aria-hidden="true" />
          ) : (
            <EyeOff size={13} aria-hidden="true" />
          )}
        </span>
      </button>
    );
  }

  if (variant === 'pill') {
    const nextState: ContentSafetyOverrideValue = safeModeEnabled
      ? 'nsfw'
      : effectiveIsNsfw
        ? 'sfw'
        : 'nsfw';
    const label = safeModeEnabled
      ? t.overrideMarkNsfw
      : effectiveIsNsfw
        ? t.overrideMarkSafe
        : t.overrideMarkNsfw;

    return (
      <div className={`inline-flex items-center gap-1 ${className}`.trim()} onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          data-safety-override-trigger="pill"
          disabled={busy}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelectOverride(nextState);
          }}
          title={label}
          className={`relative inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50 ${
            effectiveIsNsfw && !safeModeEnabled
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/25'
              : 'bg-surface-elevated border-border text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40'
          } ${iconBtnCls}`.trim()}
        >
          {confirmPulse && !noAnim && (
            <span
              aria-hidden="true"
              className="absolute -inset-1 rounded-xl bg-brand-400/25 pointer-events-none cute-halo-pulse"
            />
          )}
          <span className={`${tiltHopCls} ${confirmCls}`.trim()}>
            {effectiveIsNsfw && !safeModeEnabled ? (
              <ShieldCheck size={13} aria-hidden="true" />
            ) : (
              <ShieldAlert size={13} aria-hidden="true" />
            )}
          </span>
          <span>{label}</span>
        </button>

        {!safeModeEnabled && effectiveOverride !== 'auto' && (
          <button
            type="button"
            data-safety-reset-auto="true"
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSelectOverride('auto');
            }}
            title={t.overrideResetAuto}
            aria-label={t.overrideResetAuto}
            className={`p-1.5 rounded-xl bg-surface-elevated border border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50 ${pressCls}`.trim()}
          >
            <RotateCcw size={12} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={`space-y-0.5 ${className}`.trim()} onClick={(e) => e.stopPropagation()}>
      {(safeModeEnabled || !effectiveIsNsfw) && (
        <button
          type="button"
          role="menuitem"
          data-safety-action="nsfw"
          disabled={busy}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelectOverride('nsfw');
          }}
          className={`w-full text-left px-3 py-2 rounded-xl text-xs font-medium text-rose-500 hover:bg-rose-500/15 flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50 ${rowBtnCls}`.trim()}
        >
          <span className={`${tiltHopCls} shrink-0`}>
            <ShieldAlert size={13} aria-hidden="true" />
          </span>
          <span>{t.overrideMarkNsfw}</span>
        </button>
      )}

      {!safeModeEnabled && effectiveIsNsfw && (
        <button
          type="button"
          role="menuitem"
          data-safety-action="sfw"
          disabled={busy}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelectOverride('sfw');
          }}
          className={`w-full text-left px-3 py-2 rounded-xl text-xs font-medium text-emerald-500 hover:bg-emerald-500/15 flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50 ${rowBtnCls}`.trim()}
        >
          <span className={`${tiltHopCls} shrink-0`}>
            <ShieldCheck size={13} aria-hidden="true" />
          </span>
          <span>{t.overrideMarkSafe}</span>
        </button>
      )}

      {!safeModeEnabled && effectiveOverride !== 'auto' && (
        <button
          type="button"
          role="menuitem"
          data-safety-action="auto"
          disabled={busy}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelectOverride('auto');
          }}
          className={`w-full text-left px-3 py-2 rounded-xl text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50 ${rowBtnCls}`.trim()}
        >
          <span className={`${tiltHopCls} shrink-0`}>
            <RotateCcw size={13} aria-hidden="true" />
          </span>
          <span>{t.overrideResetAuto}</span>
        </button>
      )}
    </div>
  );
};

export interface ContentSafetyMenuItemProps {
  entityType: ContentSafetyEntityType;
  entityId: string;
  safetyMeta?: ContentSafetyMeta;
  variant?: 'menu' | 'icon' | 'pill';
  onCompleted?: (next: ContentSafetyOverrideValue) => void;
  className?: string;
}

export const ContentSafetyMenuItem: React.FC<ContentSafetyMenuItemProps> = ({
  entityType,
  entityId,
  safetyMeta,
  variant = 'menu',
  onCompleted,
  className = '',
}) => {
  const settings = useAppStore((s) => s.settings);
  const addNotification = useAppStore((s) => s.addNotification);

  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const storeOverride = useContentSafetyStore((s) => {
    const normKey = normalizeSafetyOverrideKey(entityType, entityId);
    return s.overrides[entityType]?.[normKey] ?? s.overrides[entityType]?.[entityId];
  });
  const setEntityOverride = useContentSafetyStore((s) => s.setEntityOverride);

  const [busy, setBusy] = useState(false);
  const [confirmPulse, setConfirmPulse] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!entityId) return null;

  const lang: Language = settings?.language || 'pt-BR';
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(settings?.disableAllAnimations);
  const soundEnabled = settings?.soundEnabled !== false;

  const handleSelectOverride = async (next: ContentSafetyOverrideValue) => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    setBusy(true);
    try {
      const res = await setEntityOverride(entityType, entityId, next);
      if (res.ok) {
        soundEffects.notifySuccess(soundEnabled);
        if (!noAnim) {
          setConfirmPulse(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setConfirmPulse(false), 540);
        }
        addNotification({
          type: 'success',
          title: t.overrideSavedToast,
          message:
            next === 'nsfw'
              ? t.overrideMarkNsfw
              : next === 'sfw'
                ? t.overrideMarkSafe
                : t.overrideResetAuto,
        });
        onCompleted?.(next);
      } else {
        soundEffects.notifyError(soundEnabled);
        addNotification({
          type: 'warning',
          title: t.blockedToastTitle,
          message: res.message || t.overrideLockedActionError,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <ContentSafetyMenuView
      safeModeEnabled={safeModeEnabled}
      safetyMeta={safetyMeta}
      overrideState={storeOverride}
      variant={variant}
      lang={lang}
      disableAllAnimations={noAnim}
      animationSpeed={settings?.animationSpeed}
      busy={busy}
      confirmPulse={confirmPulse}
      onSelectOverride={(next) => {
        void handleSelectOverride(next);
      }}
      className={className}
    />
  );
};
