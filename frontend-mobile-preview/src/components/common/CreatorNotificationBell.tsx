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

const LOCALE_SUBDOMAIN_RE = /^(?:www|m|mobile|pt|es|fr|de|it|ru|ja|ko|pl|nl|en)\./i;
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'mobile.youtube.com',
  'music.youtube.com',
]);
const YOUTUBE_CHANNEL_TABS = new Set([
  'videos',
  'shorts',
  'streams',
  'live',
  'playlists',
  'featured',
  'community',
  'about',
  'releases',
  'podcasts',
  'courses',
  'store',
  'channels',
  'posts',
  'search',
]);

function normalizeUrl(raw: string): string {
  const cleaned = raw.trim();
  try {
    const parsed = new URL(cleaned);
    const protocol = parsed.protocol.toLowerCase();
    const rawHostname = parsed.hostname.toLowerCase();
    if ((protocol === 'http:' || protocol === 'https:') && YOUTUBE_HOSTS.has(rawHostname)) {
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (segs.length > 0) {
        const first = segs[0];
        const firstLower = first.toLowerCase();
        if (first.startsWith('@') && first.length > 1) {
          if (segs.length === 1 || (segs.length === 2 && YOUTUBE_CHANNEL_TABS.has(segs[1].toLowerCase()))) {
            return `https://youtube.com/${firstLower}`;
          }
        } else if (firstLower === 'channel' && segs.length >= 2) {
          if (segs.length === 2 || (segs.length === 3 && YOUTUBE_CHANNEL_TABS.has(segs[2].toLowerCase()))) {
            return `https://youtube.com/channel/${segs[1]}`;
          }
        } else if ((firstLower === 'c' || firstLower === 'user') && segs.length >= 2) {
          if (segs.length === 2 || (segs.length === 3 && YOUTUBE_CHANNEL_TABS.has(segs[2].toLowerCase()))) {
            return `https://youtube.com/${firstLower}/${segs[1].toLowerCase()}`;
          }
        }
      }
    }
    let host = parsed.host.toLowerCase().replace(LOCALE_SUBDOMAIN_RE, '');
    if (host === 'twitter.com') host = 'x.com';
    let path = parsed.pathname.replace(/\/+$/, '');
    if (host === 'x.com' && path) {
      const segs = path.split('/');
      if (segs.length >= 2 && segs[1]) {
        segs[1] = segs[1].replace(/^@+/, '').toLowerCase();
        path = segs.join('/');
      }
    } else if ((host === 'youtube.com' || host === 'pinterest.com') && path) {
      const segs = path.split('/');
      if (segs.length >= 2 && segs[1].startsWith('@')) {
        segs[1] = segs[1].toLowerCase();
        path = segs.join('/');
      }
    }
    return `${protocol}//${host}${path}${parsed.search}`;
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
  const isPt = (settings.language || 'en-US').toLowerCase().startsWith('pt');
  const noAnim = Boolean(settings.disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(settings.animationSpeed);

  const [watchable, setWatchable] = useState<boolean | null>(null);
  const [muted, setMuted] = useState(false);
  const [creatorWatchEnabled, setCreatorWatchEnabled] = useState(true);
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
      if (cfg) {
        setCreatorWatchEnabled(Boolean(cfg.creatorWatchEnabled));
        if (Array.isArray(cfg.mutedCreators)) {
          setMuted(cfg.mutedCreators.some((u) => normalizeUrl(u) === normTarget));
        }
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

  const isGlobalPaused = !muted && !creatorWatchEnabled;

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    setRingKey(0);
    soundEffects.prepare(settings.soundEnabled);

    // If creator is unmuted but global creator watch is paused, clicking activates global watch.
    if (isGlobalPaused) {
      setCreatorWatchEnabled(true);
      try {
        await notificationsApi.updateConfig({ creatorWatchEnabled: true });
        soundEffects.creatorAlertToggle(true, useAppStore.getState().settings.soundEnabled);
        setRingKey((key) => key + 1);
      } catch {
        setCreatorWatchEnabled(false);
      } finally {
        setBusy(false);
      }
      return;
    }

    const nextMuted = !muted;
    const prevWatchEnabled = creatorWatchEnabled;
    setMuted(nextMuted);
    if (!nextMuted && !creatorWatchEnabled) {
      setCreatorWatchEnabled(true);
    }

    try {
      await notificationsApi.toggleCreatorMuted(creatorUrl, nextMuted);
      if (!nextMuted && !prevWatchEnabled) {
        await notificationsApi.updateConfig({ creatorWatchEnabled: true });
      }
      soundEffects.creatorAlertToggle(!nextMuted, useAppStore.getState().settings.soundEnabled);
      if (!nextMuted) setRingKey((key) => key + 1);
    } catch {
      setMuted(!nextMuted);
      setCreatorWatchEnabled(prevWatchEnabled);
    } finally {
      setBusy(false);
    }
  };

  const pausedLabel =
    t.creatorBellGlobalPaused ||
    (isPt
      ? 'Monitoramento global pausado — clique para ativar alertas'
      : 'Global creator watch paused — click to enable alerts');
  const title = muted ? t.creatorBellMuted : isGlobalPaused ? pausedLabel : t.creatorBellActive;

  const cls =
    variant === 'banner'
      ? `relative inline-flex items-center justify-center p-2 sm:p-2.5 rounded-xl backdrop-blur-md border transition-all shadow-lg cursor-pointer disabled:opacity-60 ${
          muted
            ? 'bg-black/60 hover:bg-black/80 text-white/75 border-white/20'
            : isGlobalPaused
              ? 'bg-amber-500/20 hover:bg-amber-500/35 text-amber-200 border-amber-400/45 ring-1 ring-amber-400/25'
              : 'bg-brand-600/35 hover:bg-brand-600/50 text-brand-200 border-brand-400/50 ring-1 ring-brand-400/30'
        } ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`
      : `relative inline-flex items-center justify-center p-2 rounded-xl border transition-colors cursor-pointer disabled:opacity-60 ${
          muted
            ? 'bg-[var(--tl-surface-elevated)] border-[var(--tl-border)] text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)]'
            : isGlobalPaused
              ? 'bg-amber-500/15 border-amber-500/40 text-amber-400 hover:bg-amber-500/25'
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
      data-creator-watch-paused={isGlobalPaused ? 'true' : 'false'}
      aria-pressed={!muted && creatorWatchEnabled}
      className={cls}
    >
      <span className={noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop'}>
        {muted ? (
          <BellOff size={15} aria-hidden="true" />
        ) : (
          <Bell
            key={ringKey}
            size={15}
            aria-hidden="true"
            className={!noAnim && ringKey > 0 ? 'creator-bell-swing' : undefined}
          />
        )}
      </span>
      {isGlobalPaused && (
        <span
          aria-hidden="true"
          className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-400 ring-1 ring-black/40"
        />
      )}
    </button>
  );
};
