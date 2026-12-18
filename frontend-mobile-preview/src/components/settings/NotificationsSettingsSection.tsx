import React, { useEffect, useRef, useState } from 'react';
import {
  BellRing,
  CheckCircle2,
  EyeOff,
  Lock,
  Megaphone,
  Monitor,
  Power,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Users,
  Wand2,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { IconBadge } from '../common/IconBadge';
import { OverlayHotkeySettingsCard } from './OverlayHotkeySettingsCard';
import {
  notificationsApi,
  type PushSubscriptionSummary,
  type ServerNotificationsConfig,
  type ServerNotificationsConfigUpdate,
} from '../../services/notificationsApi';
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
  const tiltHopCls = noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop';

  const sectionRef = useRef<HTMLElement>(null);
  const [config, setConfig] = useState<ServerNotificationsConfig | null>(null);
  const [bgConfig, setBgConfig] = useState<DesktopBackgroundConfig | null>(null);
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionSummary[]>([]);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [ntfyServerUrl, setNtfyServerUrl] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');
  const [ntfyTokenInput, setNtfyTokenInput] = useState('');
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
      const [cfg, subs, endpoint, desktopBg] = await Promise.all([
        notificationsApi.getConfig(),
        notificationsApi.listSubscriptions().catch(() => []),
        getCurrentPushEndpoint(),
        desktopBackgroundApi.getConfig().catch(() => null),
      ]);
      setConfig(cfg);
      setBgConfig(desktopBg);
      setNtfyServerUrl(cfg.ntfyServerUrl || 'https://ntfy.sh');
      setNtfyTopic(cfg.ntfyTopic || '');
      setSubscriptions(subs);
      setCurrentEndpoint(endpoint);
    } catch {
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

  const handleSendTest = async (channel: 'web_push' | 'ntfy') => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.sendTest(channel);
      const delivered = channel === 'web_push' ? res.webPushSent > 0 : res.ntfySent;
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
      await notificationsApi.checkNow();
      await syncServerNotifications();
      triggerPulse(t.checkComplete);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : t.testSentFail);
    } finally {
      setCheckingNow(false);
    }
  };

  const isPublicNtfy = /^https:\/\/ntfy\.sh\/?$/i.test(ntfyServerUrl.trim());
  const isSubscribedThisDevice = Boolean(currentEndpoint);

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

            {pushSupport.supported && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleWebPush()}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold shadow cursor-pointer disabled:opacity-50 ${
                    isSubscribedThisDevice
                      ? 'bg-surface border border-border text-[var(--text-primary)] hover:border-rose-500/40'
                      : 'bg-brand-600 hover:bg-brand-500 text-white'
                  } ${iconBtnCls}`.trim()}
                >
                  <span className={tiltHopCls}>
                    <BellRing size={13} />
                  </span>
                  <span>{isSubscribedThisDevice ? t.disableWebPush : t.enableWebPush}</span>
                </button>

                {isSubscribedThisDevice && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSendTest('web_push')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface border border-border text-xs font-semibold text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                  >
                    <Send size={12} />
                    <span>{t.testWebPush}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {!pushSupport.supported && (
            <p className="text-[11px] text-amber-400 leading-relaxed">
              {pushSupport.reason === 'insecure_http'
                ? t.hintInsecureHttp
                : pushSupport.reason === 'ios_needs_homescreen'
                  ? t.hintIosHomeScreen
                  : t.hintUnsupportedWebview}
            </p>
          )}

          {isSubscribedThisDevice && (
            <div className="text-[11px] text-emerald-400 font-medium">{t.webPushActive}</div>
          )}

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
