import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Clock,
  EyeOff,
  Lock,
  Megaphone,
  Monitor,
  Music2,
  Power,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Users,
  Wand2,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { IconBadge } from '../common/IconBadge';
import { OverlayHotkeySettingsCard } from './OverlayHotkeySettingsCard';
import {
  notificationsApi,
  type NotificationHealthResponse,
  type PushSubscriptionSummary,
  type ServerNotificationsConfig,
  type ServerNotificationsConfigUpdate,
} from '../../services/notificationsApi';
import { isAndroidEmbeddedApp } from '../../services/apiBase';
import {
  desktopBackgroundApi,
  type DesktopBackgroundConfig,
  type DesktopBackgroundConfigUpdate,
  type DesktopCloseBehavior,
} from '../../services/desktopBackgroundApi';
import {
  detectPushSupport,
  getCurrentPushEndpoint,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from '../../services/webPushClient';
import {
  enableIosNotifications,
  getIosNotificationDiagnostics,
  isOsNotificationsEnabled,
  setOsNotificationsEnabled,
  type IosNotificationDiagnostics,
} from '../../services/osNotificationBridge';
import { soundEffects } from '../../services/soundEffects';
import { getSpeedClass } from '../../services/motionConfig';

interface SwitchRowProps {
  icon: React.ReactNode;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  noAnim: boolean;
  speedClass: string;
  onToggle: (next: boolean) => void;
}

const NotificationSwitchRow: React.FC<SwitchRowProps> = ({
  icon,
  label,
  description,
  checked,
  disabled = false,
  noAnim,
  speedClass,
  onToggle,
}) => (
  <div className="flex items-start justify-between gap-4 rounded-2xl safe-surface-card border border-border p-3.5">
    <div className="min-w-0 space-y-1">
      <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
        <span className="text-brand-400 shrink-0">{icon}</span>
        <span>{label}</span>
      </div>
      <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{description}</p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
        checked ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
      } ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-1'
        }`}
      />
    </button>
  </div>
);

function generatePrivateTopic(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `imagex-${hex}`;
}

export const NotificationsSettingsSection: React.FC = () => {
  const settings = useAppStore((s) => s.settings);
  const settingsFocusSection = useAppStore((s) => s.settingsFocusSection);
  const setSettingsFocusSection = useAppStore((s) => s.setSettingsFocusSection);
  const syncServerNotifications = useAppStore((s) => s.syncServerNotifications);

  const t: any = translations[settings.language]?.notifications || translations['en-US'].notifications;
  const noAnim = Boolean(settings.disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(settings.animationSpeed);
  const pressCls = noAnim ? '' : `cute-press ${speedClass}`;
  const iconBtnCls = noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`;

  const sectionRef = useRef<HTMLElement>(null);
  const [config, setConfig] = useState<ServerNotificationsConfig | null>(null);
  const [health, setHealth] = useState<NotificationHealthResponse | null>(null);
  const [bgConfig, setBgConfig] = useState<DesktopBackgroundConfig | null>(null);
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionSummary[]>([]);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [ntfyServerUrl, setNtfyServerUrl] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');
  const [ntfyTokenInput, setNtfyTokenInput] = useState('');
  const [iosDiag, setIosDiag] = useState<IosNotificationDiagnostics | null>(null);
  const [osNotifEnabled, setOsNotifEnabled] = useState<boolean>(() => isOsNotificationsEnabled());
  const [busy, setBusy] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [savedPulse, setSavedPulse] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const pushSupport = detectPushSupport();

  const triggerPulse = (msg?: string) => {
    setSavedPulse(true);
    if (msg) setStatusMessage(msg);
    window.setTimeout(() => setSavedPulse(false), 1600);
  };

  const refreshState = async () => {
    try {
      const [cfg, subs, endpoint, desktopBg, healthRes] = await Promise.all([
        notificationsApi.getConfig(),
        notificationsApi.listSubscriptions().catch(() => []),
        getCurrentPushEndpoint(),
        desktopBackgroundApi.getConfig().catch(() => null),
        notificationsApi.getHealth().catch(() => null),
      ]);
      const diag = await getIosNotificationDiagnostics({
        serverEndpoints: subs.map((s) => s.endpoint),
      }).catch(() => null);
      setConfig(cfg);
      setHealth(healthRes);
      setBgConfig(desktopBg);
      setNtfyServerUrl(cfg.ntfyServerUrl || 'https://ntfy.sh');
      setNtfyTopic(cfg.ntfyTopic || '');
      setSubscriptions(subs);
      setCurrentEndpoint(endpoint);
      setIosDiag(diag);
    } catch {
      const diag = await getIosNotificationDiagnostics().catch(() => null);
      if (diag) setIosDiag(diag);
      // Backend might be offline during isolated preview
    }
  };

  useEffect(() => {
    void refreshState();
  }, []);

  useEffect(() => {
    if (settingsFocusSection === 'notifications' && sectionRef.current) {
      sectionRef.current.scrollIntoView({ behavior: noAnim ? 'auto' : 'smooth', block: 'start' });
      setSettingsFocusSection(null);
    }
  }, [settingsFocusSection, setSettingsFocusSection, noAnim]);

  const patchConfig = async (updates: ServerNotificationsConfigUpdate, msg?: string) => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const updated = await notificationsApi.updateConfig(updates);
      setConfig(updated);
      triggerPulse(msg);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : t.testSentFail);
    } finally {
      setBusy(false);
    }
  };

  const patchDesktopBg = async (updates: DesktopBackgroundConfigUpdate) => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const updated = await desktopBackgroundApi.updateConfig(updates);
      setBgConfig(updated);
      triggerPulse(t.desktopBgSavedNotice);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : t.desktopBgSaveError);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleWebPush = async () => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      if (currentEndpoint) {
        await unsubscribeFromWebPush();
      } else {
        const res = await subscribeToWebPush();
        if (!res.ok) {
          setStatusMessage(res.error || t.testSentFail);
          return;
        }
      }
      await refreshState();
      triggerPulse();
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveSubscription = async (endpoint: string) => {
    setBusy(true);
    try {
      if (endpoint === currentEndpoint) {
        await unsubscribeFromWebPush();
      } else {
        await notificationsApi.removeSubscription(endpoint);
      }
      await refreshState();
      triggerPulse();
    } finally {
      setBusy(false);
    }
  };

  const handleToggleOsNotifMaster = (next: boolean) => {
    soundEffects.click(settings.soundEnabled);
    setOsNotificationsEnabled(next);
    setOsNotifEnabled(next);
    triggerPulse();
  };

  const handleEnableIosNotifications = async () => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await enableIosNotifications();
      setIosDiag(res.diagnostics);
      if (!res.ok) {
        if (res.error === 'permission_denied') {
          setStatusMessage(t.iosPermissionDeniedMsg);
        } else if (res.error === 'insecure_http') {
          setStatusMessage(t.hintInsecureHttp);
        } else if (res.error === 'ios_needs_homescreen') {
          setStatusMessage(t.hintIosHomeScreen);
        } else {
          setStatusMessage(res.error || t.testSentFail);
        }
        return;
      }
      setOsNotifEnabled(true);
      await refreshState();
      triggerPulse(t.webPushActive);
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async (channel: 'web_push' | 'ntfy' | 'all') => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.sendTest(channel);
      const delivered =
        channel === 'web_push'
          ? res.webPushSent > 0
          : channel === 'ntfy'
            ? res.ntfySent
            : res.webPushSent > 0 || res.ntfySent;
      setStatusMessage(delivered ? t.testSentOk : res.errors?.[0] || t.testSentFail);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : t.testSentFail);
    } finally {
      setBusy(false);
    }
  };

  const handleCheckNow = async () => {
    setCheckingNow(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.checkNow();
      await syncServerNotifications();
      const refreshedHealth = await notificationsApi.getHealth().catch(() => null);
      if (refreshedHealth) setHealth(refreshedHealth);
      const timelineCount = Number(res?.creatorAlerts || 0);
      const musicCount = Number(res?.musicAlerts || 0);
      const updatesCount = Number(res?.announcementsAdded || 0) + (res?.updateNotified ? 1 : 0);
      const summary = typeof t.checkSummaryFormat === 'string'
        ? t.checkSummaryFormat
            .replace('{timeline}', String(timelineCount))
            .replace('{music}', String(musicCount))
            .replace('{updates}', String(updatesCount))
        : t.checkComplete;
      triggerPulse(summary);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : t.testSentFail);
    } finally {
      setCheckingNow(false);
    }
  };

  const watchedCreatorsCount = Number(
    health?.targets?.creatorCount ??
    health?.targets?.byKind?.creator ??
    0,
  );
  const watchedMusicCount = Number(
    (health?.targets?.musicArtistCount ?? health?.targets?.byKind?.music_artist ?? 0) +
    (health?.targets?.podcastCount ?? health?.targets?.byKind?.podcast ?? 0),
  );
  const activeCadenceSeconds =
    config?.watchCadenceSeconds ??
    health?.watchCadenceSeconds ??
    (config?.creatorWatchIntervalMinutes ? config.creatorWatchIntervalMinutes * 60 : 120);

  const bgConfigAny = bgConfig as (DesktopBackgroundConfig & { linuxSupported?: boolean; osFamily?: string }) | null;
  const isAndroidApkHost =
    typeof window !== 'undefined' && (isAndroidEmbeddedApp() || Boolean(window.ImageXAndroidNotifications));
  const isIosPwaHost = Boolean(iosDiag?.isIos && iosDiag?.isStandalonePwa);
  const isTailscaleHost =
    typeof window !== 'undefined' &&
    (/\.ts\.net$/i.test(window.location.hostname || '') || (window.isSecureContext && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1'));
  const hostBadges: Array<{ id: string; label: string; active: boolean }> = [
    ...(bgConfigAny?.windowsSupported ? [{ id: 'windows', label: t.healthHostWindows, active: Boolean(bgConfigAny.desktopHostActive) }] : []),
    ...(bgConfigAny?.linuxSupported || bgConfigAny?.osFamily === 'linux' ? [{ id: 'linux', label: t.healthHostLinux, active: Boolean(bgConfigAny?.desktopHostActive) }] : []),
    ...(isTailscaleHost ? [{ id: 'tailscale', label: t.healthHostTailscale, active: true }] : []),
    ...(isIosPwaHost ? [{ id: 'ios-pwa', label: t.healthHostIosPwa, active: Boolean(iosDiag?.hasActiveSubscription) }] : []),
    ...(isAndroidApkHost ? [{ id: 'android-apk', label: t.healthHostAndroidApk, active: true }] : []),
  ];
  if (hostBadges.length === 0) {
    hostBadges.push({
      id: 'web',
      label: t.healthHostWeb,
      active: Boolean(currentEndpoint || config?.ntfyEnabled),
    });
  }

  const isPublicNtfy = /^https:\/\/ntfy\.sh\/?$/i.test(ntfyServerUrl.trim());
  const isSubscribedThisDevice = Boolean(currentEndpoint);
  const isIosDevice = Boolean(iosDiag?.isIos);
  const diagTitle = isIosDevice ? t.iosDiagTitle : t.deviceDiagTitle;
  const diagDesc = isIosDevice ? t.iosDiagDesc : t.deviceDiagDesc;
  const diagEnableLabel = isSubscribedThisDevice || iosDiag?.hasActiveSubscription
    ? (isIosDevice ? t.iosEnabledBtn : t.deviceEnabledBtn)
    : (isIosDevice ? t.iosEnableBtn : t.deviceEnableBtn);
  const diagNtfyFallbackDesc = isIosDevice ? t.iosNtfyFallbackDesc : t.deviceNtfyFallbackDesc;
  const platformChecklist = [
    ...(isIosDevice
      ? [
          {
            id: 'standalone',
            label: t.iosCheckStandalone,
            state: (iosDiag?.isStandalonePwa ? 'ok' : 'pending') as 'ok' | 'pending' | 'warn',
          },
        ]
      : []),
    {
      id: 'secure',
      label: t.iosCheckSecure,
      state: (iosDiag ? (iosDiag.isSecureContext ? 'ok' : 'warn') : 'pending') as 'ok' | 'pending' | 'warn',
    },
    {
      id: 'permission',
      label: isIosDevice ? t.iosCheckPermission : t.deviceCheckPermission,
      state: (
        iosDiag?.permission === 'granted'
          ? 'ok'
          : iosDiag?.permission === 'denied'
            ? 'warn'
            : 'pending'
      ) as 'ok' | 'pending' | 'warn',
    },
    {
      id: 'subscription',
      label: t.iosCheckSubscription,
      state: (iosDiag?.hasActiveSubscription || isSubscribedThisDevice ? 'ok' : 'pending') as 'ok' | 'pending' | 'warn',
    },
  ];

  return (
    <section
      ref={sectionRef}
      id="notifications-settings-section"
      aria-labelledby="notifications-settings-heading"
      className="glass-panel safe-surface-panel p-4 sm:p-6 rounded-3xl border border-border space-y-5"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <IconBadge icon={<BellRing size={16} className="text-brand-400" />} variant="neon" size="md" />
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 id="notifications-settings-heading" className="font-extrabold text-sm text-[var(--text-primary)]">
                {t.settingsSectionTitle}
              </h3>
              {savedPulse && (
                <span
                  aria-hidden="true"
                  className={`relative inline-flex items-center text-emerald-500 ${noAnim ? '' : 'bookmark-boing'}`}
                >
                  {!noAnim && (
                    <span className="absolute -inset-1 rounded-full bg-emerald-400/25 cute-halo-pulse pointer-events-none" />
                  )}
                  <CheckCircle2 size={14} />
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t.settingsSectionDesc}</p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleCheckNow()}
          disabled={checkingNow || busy || !config}
          className={`self-start sm:self-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-elevated border border-border text-xs font-semibold text-[var(--text-primary)] hover:border-brand-500/40 transition-all cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
        >
          <RefreshCw size={13} className={checkingNow ? 'animate-spin text-brand-400' : 'text-brand-400'} />
          <span>{checkingNow ? t.checkingNow : t.checkNowBtn}</span>
        </button>
      </div>

      {/* Quick Reassuring Privacy Note */}
      <div className="flex items-start gap-2.5 rounded-2xl safe-surface-card border border-brand-500/25 p-3.5">
        <Lock size={14} className="text-brand-400 shrink-0 mt-0.5" aria-hidden="true" />
        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">{t.privacyNote}</p>
      </div>

      {statusMessage && (
        <div role="status" className="text-[11px] font-medium text-brand-400 px-1">
          {statusMessage}
        </div>
      )}

      {/* Notification Health & Background Status Card */}
      <div
        data-testid="notification-health-card"
        className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
              <Activity size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
              <span>{t.healthCardTitle}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {t.healthCardDesc}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-surface border border-border">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
              <Users size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
              <span>{t.healthWatchedCreators}</span>
            </span>
            <span className="text-xs font-bold tabular-nums text-[var(--text-primary)]">
              {watchedCreatorsCount}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-surface border border-border">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
              <Music2 size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
              <span>{t.healthWatchedMusic}</span>
            </span>
            <span className="text-xs font-bold tabular-nums text-[var(--text-primary)]">
              {watchedMusicCount}
            </span>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-border/70">
          <span className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t.healthCadenceLabel}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {([1, 2, 5, 15, 30] as const).map((mins) => {
              const sec = mins * 60;
              const selected = activeCadenceSeconds === sec;
              return (
                <button
                  key={mins}
                  type="button"
                  disabled={busy || !config}
                  onClick={() =>
                    void patchConfig({ watchCadenceSeconds: sec }).then(async () => {
                      const refreshed = await notificationsApi.getHealth().catch(() => null);
                      if (refreshed) setHealth(refreshed);
                    })
                  }
                  className={`inline-flex items-center justify-center h-8 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight transition-colors cursor-pointer disabled:opacity-50 ${
                    selected
                      ? 'bg-brand-600 border-brand-500 text-white'
                      : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-brand-500/40'
                  } ${pressCls}`.trim()}
                >
                  {mins} {t.minutesUnit}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-border/70">
          <span className="text-[11px] font-medium text-[var(--text-secondary)] inline-flex items-center gap-1.5">
            <Radio size={12} className="text-brand-400 shrink-0" aria-hidden="true" />
            <span>{t.healthHostsLabel}</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {hostBadges.map((badge) => (
              <span
                key={badge.id}
                className={`inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-lg border text-[10.5px] font-semibold leading-tight ${
                  badge.active
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                    : 'bg-surface border-border text-[var(--text-muted)]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full ${badge.active ? 'bg-emerald-400' : 'bg-[var(--text-muted)]'}`}
                />
                <span>{badge.label}</span>
                <span className="opacity-80">• {badge.active ? t.healthHostActive : t.healthHostStandby}</span>
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Independent Per-Type Toggles */}
      <div className="space-y-3">
        <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          {t.categoriesHeading}
        </div>

        <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <Users size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.creatorWatchTitle}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.creatorWatchDesc}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(config?.creatorWatchEnabled)}
              aria-label={t.creatorWatchTitle}
              disabled={busy || !config}
              onClick={() => void patchConfig({ creatorWatchEnabled: !config?.creatorWatchEnabled })}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                config?.creatorWatchEnabled ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
              } ${pressCls}`.trim()}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  config?.creatorWatchEnabled ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {config?.creatorWatchEnabled && (
            <div className="flex items-center justify-between gap-3 pt-2 border-t border-border/70">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t.creatorWatchIntervalLabel}
              </span>
              <div className="flex items-center gap-1.5">
                {([15, 30, 60] as const).map((mins) => {
                  const selected = config.creatorWatchIntervalMinutes === mins;
                  return (
                    <button
                      key={mins}
                      type="button"
                      disabled={busy}
                      onClick={() => void patchConfig({ creatorWatchIntervalMinutes: mins })}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors cursor-pointer ${
                        selected
                          ? 'bg-brand-600 border-brand-500 text-white'
                          : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      } ${pressCls}`.trim()}
                    >
                      {mins} {t.minutesUnit}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <NotificationSwitchRow
            icon={<Megaphone size={13} />}
            label={t.announcementsTitle}
            description={t.announcementsDesc}
            checked={Boolean(config?.announcementsEnabled)}
            disabled={busy || !config}
            noAnim={noAnim}
            speedClass={speedClass}
            onToggle={(next) => void patchConfig({ announcementsEnabled: next })}
          />

          <NotificationSwitchRow
            icon={<Sparkles size={13} />}
            label={t.updateAlertsTitle}
            description={t.updateAlertsDesc}
            checked={Boolean(config?.updateAlertsEnabled)}
            disabled={busy || !config}
            noAnim={noAnim}
            speedClass={speedClass}
            onToggle={(next) => void patchConfig({ updateAlertsEnabled: next })}
          />
        </div>

        <NotificationSwitchRow
          icon={<EyeOff size={13} />}
          label={t.discreetTitle}
          description={t.discreetDesc}
          checked={Boolean(config?.discreetLockScreen)}
          disabled={busy || !config}
          noAnim={noAnim}
          speedClass={speedClass}
          onToggle={(next) => void patchConfig({ discreetLockScreen: next })}
        />
      </div>

      {/* In-Game Desktop Overlay Shortcut & Mouse Keybind */}
      <OverlayHotkeySettingsCard />

      {/* Cross-Platform Delivery Channels */}
      <div className="space-y-3">
        <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          {t.deliveryHeading}
        </div>

        {/* Built-in Web Push */}
        <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <Smartphone size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.webPushTitle}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.webPushDesc}</p>
            </div>

            {pushSupport.supported && isSubscribedThisDevice && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleWebPush()}
                  className={`inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl bg-surface border border-border text-xs font-bold leading-tight text-[var(--text-primary)] hover:border-rose-500/40 shadow cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                >
                  <span>{t.disableWebPush}</span>
                </button>
              </div>
            )}
          </div>

          <NotificationSwitchRow
            icon={<BellRing size={13} />}
            label={t.osNotifMasterTitle}
            description={t.osNotifMasterDesc}
            checked={osNotifEnabled}
            noAnim={noAnim}
            speedClass={speedClass}
            onToggle={handleToggleOsNotifMaster}
          />

          {!pushSupport.supported && !iosDiag?.needsNtfyFallback && (
            <p className="text-[11px] text-amber-400 leading-relaxed">
              {pushSupport.reason === 'ios_needs_homescreen'
                ? t.hintIosHomeScreen
                : t.hintUnsupportedWebview}
            </p>
          )}

          {isSubscribedThisDevice && osNotifEnabled && (
            <div className="text-[11px] text-emerald-400 font-medium">{t.webPushActive}</div>
          )}

          {/* Platform-Adaptive Native Notifications Diagnostics & Actions */}
          <div
            data-testid="ios-notification-diagnostics"
            className="rounded-xl bg-surface/60 border border-border p-3 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-[11.5px] font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Smartphone size={12} className="text-brand-400 shrink-0" aria-hidden="true" />
                  <span>{diagTitle}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {diagDesc}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleEnableIosNotifications()}
                  className={`inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl text-xs font-bold leading-tight border cursor-pointer disabled:opacity-50 transition-colors ${
                    (isSubscribedThisDevice || iosDiag?.hasActiveSubscription) && osNotifEnabled
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/20'
                      : 'bg-brand-600 hover:bg-brand-500 border-transparent text-white shadow'
                  } ${iconBtnCls}`.trim()}
                >
                  <BellRing size={13} className="shrink-0" />
                  <span>{diagEnableLabel}</span>
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSendTest('all')}
                  className={`inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl bg-surface border border-border text-xs font-semibold leading-tight text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 transition-colors ${iconBtnCls}`.trim()}
                >
                  <Send size={12} className="shrink-0" />
                  <span>{t.iosSendTestBtn}</span>
                </button>
              </div>
            </div>

            {!osNotifEnabled && (
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {t.osNotifPausedHint}
              </p>
            )}

            {iosDiag?.needsNtfyFallback && (
              <div
                role="note"
                className="flex items-start gap-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 p-2.5"
              >
                <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[11px] font-bold text-amber-300">{t.iosNtfyFallbackTitle}</div>
                  <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {diagNtfyFallbackDesc}
                  </p>
                </div>
              </div>
            )}

            <ul
              className={`grid grid-cols-1 sm:grid-cols-2 gap-2 transition-opacity ${osNotifEnabled ? '' : 'opacity-60'}`.trim()}
              aria-label={diagTitle}
            >
              {platformChecklist.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-border text-[11px]"
                >
                  <span className="flex items-center gap-1.5 min-w-0 text-[var(--text-primary)]">
                    {item.state === 'ok' ? (
                      <CheckCircle2 size={13} className="text-emerald-400 shrink-0" aria-hidden="true" />
                    ) : item.state === 'warn' ? (
                      <XCircle size={13} className="text-amber-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <Clock size={13} className="text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span
                    className={`text-[10px] font-bold shrink-0 ${
                      item.state === 'ok'
                        ? 'text-emerald-400'
                        : item.state === 'warn'
                          ? 'text-amber-400'
                          : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {item.state === 'ok'
                      ? t.iosStatusOk
                      : item.state === 'warn'
                        ? t.iosStatusBlocked
                        : t.iosStatusPending}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {subscriptions.length > 0 && (
            <div className="pt-2 border-t border-border/70 space-y-1.5">
              <div className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                {t.subscribedDevicesTitle} ({subscriptions.length})
              </div>
              <div className="space-y-1">
                {subscriptions.map((sub) => (
                  <div
                    key={sub.endpoint}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-surface border border-border text-[11px]"
                  >
                    <span className="font-medium text-[var(--text-primary)] truncate">
                      {sub.deviceLabel || 'Browser'}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRemoveSubscription(sub.endpoint)}
                      className={`inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)] hover:text-rose-400 cursor-pointer ${pressCls}`.trim()}
                    >
                      <Trash2 size={11} />
                      <span>{t.removeDevice}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Optional ntfy Relay */}
        <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <Send size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.ntfyTitle}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.ntfyDesc}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(config?.ntfyEnabled)}
              aria-label={t.ntfyTitle}
              disabled={busy || !config}
              onClick={() => void patchConfig({ ntfyEnabled: !config?.ntfyEnabled })}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                config?.ntfyEnabled ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
              } ${pressCls}`.trim()}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  config?.ntfyEnabled ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <label className="space-y-1 block">
              <span className="text-[11px] font-semibold text-[var(--text-secondary)]">{t.ntfyServerLabel}</span>
              <input
                type="url"
                value={ntfyServerUrl}
                onChange={(e) => setNtfyServerUrl(e.target.value)}
                placeholder="https://ntfy.sh"
                className="w-full px-3 py-1.5 rounded-xl bg-surface border border-border text-xs text-[var(--text-primary)] focus:outline-none focus:border-brand-500"
              />
            </label>

            <label className="space-y-1 block">
              <span className="text-[11px] font-semibold text-[var(--text-secondary)]">{t.ntfyTopicLabel}</span>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={ntfyTopic}
                  onChange={(e) => setNtfyTopic(e.target.value)}
                  placeholder={t.ntfyTopicPlaceholder}
                  className="flex-1 min-w-0 px-3 py-1.5 rounded-xl bg-surface border border-border text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-brand-500"
                />
                <button
                  type="button"
                  onClick={() => setNtfyTopic(generatePrivateTopic())}
                  title={t.generateTopicBtn}
                  className={`px-2.5 py-1.5 rounded-xl bg-surface border border-border text-[11px] font-semibold text-[var(--text-primary)] hover:border-brand-500/40 shrink-0 cursor-pointer ${iconBtnCls}`.trim()}
                >
                  <Wand2 size={13} />
                </button>
              </div>
            </label>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-[var(--text-secondary)]">{t.ntfyTokenLabel}</span>
              {config?.ntfyTokenConfigured && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void patchConfig({ ntfyToken: '' })}
                  className={`text-[10.5px] text-[var(--text-muted)] hover:text-rose-400 cursor-pointer ${pressCls}`.trim()}
                >
                  {t.removeDevice}
                </button>
              )}
            </div>
            <input
              type="password"
              value={ntfyTokenInput}
              onChange={(e) => setNtfyTokenInput(e.target.value)}
              placeholder={config?.ntfyTokenConfigured ? t.ntfyTokenConfiguredPlaceholder : t.ntfyTokenPlaceholder}
              className="w-full px-3 py-1.5 rounded-xl bg-surface border border-border text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-brand-500"
            />
          </div>

          {isPublicNtfy && (
            <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{t.ntfyPublicReminder}</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !config}
              onClick={() => {
                const payload: ServerNotificationsConfigUpdate = {
                  ntfyServerUrl: ntfyServerUrl.trim() || 'https://ntfy.sh',
                  ntfyTopic: ntfyTopic.trim(),
                };
                if (ntfyTokenInput.trim()) payload.ntfyToken = ntfyTokenInput.trim();
                void patchConfig(payload).then(() => setNtfyTokenInput(''));
              }}
              className={`px-3 py-1.5 rounded-xl bg-brand-600 hover:bg-brand-500 text-xs font-bold text-white shadow cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
            >
              {t.saveNtfyBtn}
            </button>

            <button
              type="button"
              disabled={busy || !ntfyTopic.trim()}
              onClick={() => void handleSendTest('ntfy')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface border border-border text-xs font-semibold text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
            >
              <Send size={12} />
              <span>{t.testNtfy}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Windows Background Tray & Startup */}
      {bgConfig?.windowsSupported && (
        <div className="space-y-3 pt-2 border-t border-border/70">
          <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            {t.desktopBgHeading}
          </div>

          <div className="flex items-start gap-2.5 rounded-2xl bg-brand-500/10 border border-brand-500/25 p-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            <ShieldCheck size={14} className="text-brand-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{t.desktopBgPrivacyBanner}</span>
          </div>

          <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-2.5">
            <div className="space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <Monitor size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.desktopBgCloseActionLabel}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {t.desktopBgCloseActionDesc}
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
              {(
                [
                  { id: 'ask' as DesktopCloseBehavior, label: t.desktopBgOptionAsk },
                  { id: 'minimize_to_tray' as DesktopCloseBehavior, label: t.desktopBgOptionTray },
                  { id: 'quit' as DesktopCloseBehavior, label: t.desktopBgOptionQuit },
                ] as const
              ).map((opt) => {
                const selected = bgConfig.closeBehavior === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void patchDesktopBg({ closeBehavior: opt.id })}
                    className={`px-3 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                      selected
                        ? 'bg-brand-600 border-brand-500 text-white shadow'
                        : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-brand-500/40'
                    } ${pressCls}`.trim()}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-2">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Power size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                  <span>{t.desktopBgStartWithWindowsTitle}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.desktopBgStartWithWindowsDesc}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(bgConfig.startWithWindows)}
                aria-label={t.desktopBgStartWithWindowsTitle}
                disabled={busy}
                onClick={() => void patchDesktopBg({ startWithWindows: !bgConfig.startWithWindows })}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                  bgConfig.startWithWindows ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
                } ${pressCls}`.trim()}
              >
                <span
                  className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                    bgConfig.startWithWindows ? 'translate-x-5' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)] pt-1.5 border-t border-border/60">
              {t.desktopBgStartWithWindowsWhy}
            </p>
          </div>

          <NotificationSwitchRow
            icon={<BellRing size={13} />}
            label={t.desktopBgOsNotifTitle}
            description={t.desktopBgOsNotifDesc}
            checked={Boolean(bgConfig.desktopOsNotificationsEnabled)}
            disabled={busy}
            noAnim={noAnim}
            speedClass={speedClass}
            onToggle={(next) => void patchDesktopBg({ desktopOsNotificationsEnabled: next })}
          />
        </div>
      )}
    </section>
  );
};
