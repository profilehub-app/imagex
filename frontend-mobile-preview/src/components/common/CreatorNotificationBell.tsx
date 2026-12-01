import React, { useEffect, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { notificationsApi } from '../../services/notificationsApi';
import { soundEffects } from '../../services/soundEffects';
import { translations } from '../../i18n/translations';
import { getSpeedClass } from '../../services/motionConfig';

interface CreatorNotificationBellProps {
  creatorUrl?: string;
  source?: string;
  active: boolean;
  variant?: 'banner' | 'pill';
}

function normalizeUrl(raw: string): string {
  const cleaned = raw.trim();
  try {
    const parsed = new URL(cleaned);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
  } catch {
    return cleaned.replace(/\/+$/, '');
  }
}

export const CreatorNotificationBell: React.FC<CreatorNotificationBellProps> = ({
  creatorUrl,
  source = '',
  active,
  variant = 'banner',
}) => {
  const settings = useAppStore((s) => s.settings);
  const t: any = translations[settings.language]?.notifications || translations['en-US'].notifications;
  const noAnim = Boolean(settings.disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(settings.animationSpeed);

  const [watchable, setWatchable] = useState<boolean | null>(null);
  const [muted, setMuted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ringKey, setRingKey] = useState(0);

  useEffect(() => {
    if (!active || !creatorUrl || !/^https?:\/\//i.test(creatorUrl)) return;
    let mounted = true;
    const normTarget = normalizeUrl(creatorUrl);
    void Promise.all([
      notificationsApi.getConfig().catch(() => null),
      notificationsApi.isCreatorWatchable(creatorUrl, source).catch(() => true),
    ]).then(([cfg, isWatchable]) => {
      if (!mounted) return;
      setWatchable(isWatchable);
      if (cfg && Array.isArray(cfg.mutedCreators)) {
        setMuted(cfg.mutedCreators.some((u) => normalizeUrl(u) === normTarget));
      }
    });
    return () => {
      mounted = false;
    };
  }, [active, creatorUrl, source]);

  if (!active || !creatorUrl || !/^https?:\/\//i.test(creatorUrl)) {
    return null;
  }

  if (watchable === false) {
    const baseStyle =
      variant === 'banner'
        ? 'p-2 sm:p-2.5 rounded-xl backdrop-blur-md border bg-black/50 text-white/60 border-white/15 cursor-help'
        : 'p-2 rounded-xl bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[var(--tl-text-muted)] opacity-70 cursor-help';
    return (
      <span
        data-creator-bell
        title={t.creatorBellBrowserOnly}
        aria-label={t.creatorBellBrowserOnly}
        className={`inline-flex items-center justify-center ${baseStyle}`}
      >
        <BellOff size={15} />
      </span>
    );
  }

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    setRingKey(0);
    const nextMuted = !muted;
    setMuted(nextMuted);
    soundEffects.prepare(settings.soundEnabled);
    try {
      await notificationsApi.toggleCreatorMuted(creatorUrl, nextMuted);
      soundEffects.creatorAlertToggle(!nextMuted, useAppStore.getState().settings.soundEnabled);
      if (!nextMuted) setRingKey((key) => key + 1);
    } catch {
      setMuted(!nextMuted);
    } finally {
      setBusy(false);
    }
  };

  const title = muted ? t.creatorBellMuted : t.creatorBellActive;
  const cls =
    variant === 'banner'
      ? `p-2 sm:p-2.5 rounded-xl backdrop-blur-md border transition-all shadow-lg cursor-pointer disabled:opacity-60 ${
          muted
            ? 'bg-black/60 hover:bg-black/80 text-white/75 border-white/20'
            : 'bg-brand-600/35 hover:bg-brand-600/50 text-brand-200 border-brand-400/50 ring-1 ring-brand-400/30'
        } ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`
      : `p-2 rounded-xl border transition-colors cursor-pointer disabled:opacity-60 ${
          muted
            ? 'bg-[var(--tl-surface-elevated)] border-[var(--tl-border)] text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]'
            : 'bg-brand-600/20 border-brand-500/40 text-brand-400 hover:bg-brand-600/30'
        } ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`;

  return (
    <button
      type="button"
      onClick={() => void handleToggle()}
      disabled={busy}
      title={title}
      aria-label={title}
      data-creator-bell
      aria-pressed={!muted}
      className={cls}
    >
      <span className={noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop'}>
        {muted ? (
          <BellOff size={15} aria-hidden="true" />
        ) : (
          <Bell key={ringKey} size={15} aria-hidden="true" className={!noAnim && ringKey > 0 ? "creator-bell-swing" : undefined} />
        )}
      </span>
    </button>
  );
};
