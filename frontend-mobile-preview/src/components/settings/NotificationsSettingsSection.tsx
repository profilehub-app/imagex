import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  EyeOff,
  History,
  Lock,
  Megaphone,
  Monitor,
  Moon,
  Music2,
  Pause,
  Play,
  Power,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  Users,
  Volume2,
  Wand2,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import type {
  InAppNotificationOverlayMode,
  InAppNotificationPrivacyScope,
  NotificationSoundDuringMusicMode,
} from '../../types';
import { IconBadge } from '../common/IconBadge';
import { OverlayHotkeySettingsCard } from './OverlayHotkeySettingsCard';
import {
  notificationsApi,
  type NotificationHealthResponse,
  type PushSubscriptionSummary,
  type ServerNotificationsConfig,
  type ServerNotificationsConfigUpdate,
  type WatchEventRecord,
  type WatchTargetSummary,
} from '../../services/notificationsApi';
import { resolveApiUrl } from '../../services/apiBase';
import {
  hasAndroidNativeNotificationPermission,
  requestAndroidNativeNotificationPermission,
  showAndroidNativeNotification,
  useClientPlatform,
} from '../../services/clientPlatform';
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

function buildProxiedAvatarUrl(rawUrl?: string | null): string | null {
  const cleaned = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!cleaned) return null;
  if (/^data:image\//i.test(cleaned)) return cleaned;
  if (cleaned.startsWith('/api/proxy-image')) return resolveApiUrl(cleaned);
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.pathname === '/api/proxy-image') {
      const apiBase = resolveApiUrl('/api/proxy-image');
      const expectedOrigin = /^https?:\/\//i.test(apiBase)
        ? new URL(apiBase).origin
        : typeof window !== 'undefined'
          ? window.location.origin
          : '';
      if (expectedOrigin && parsed.origin === expectedOrigin) return cleaned;
    }
  } catch {
    return null;
  }
  return resolveApiUrl('/api/proxy-image?url=' + encodeURIComponent(cleaned));
}

const ProxiedTargetAvatar: React.FC<{
  name: string;
  rawUrl?: string | null;
  alt: string;
}> = ({ name, rawUrl, alt }) => {
  const [failed, setFailed] = useState(false);
  const proxiedUrl = buildProxiedAvatarUrl(rawUrl);

  useEffect(() => {
    setFailed(false);
  }, [rawUrl]);

  if (!proxiedUrl || failed) {
    const initials = (name || 'C').trim().charAt(0).toUpperCase() || 'C';
    return (
      <span
        role="img"
        aria-label={alt}
        className="w-9 h-9 rounded-full bg-gradient-to-br from-brand-500 to-indigo-600 text-white text-xs font-bold inline-flex items-center justify-center shrink-0 ring-1 ring-border mt-0.5"
      >
        {initials}
      </span>
    );
  }

  return (
    <img
      src={proxiedUrl}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-9 h-9 rounded-full object-cover shrink-0 bg-surface-elevated ring-1 ring-border mt-0.5"
    />
  );
};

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

interface NormalizedTarget {
  targetKey: string;
  urlOrId: string;
  displayName: string;
  source: string;
  adapter: string;
  avatarUrl: string | null;
  tier: string;
  paused: boolean;
  isNsfw: boolean;
  lastStatus: string;
  lastError: string | null;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  watchedSections: string[];
  errorStreak: number;
  consecutive304: number;
}

function normalizeTarget(raw: WatchTargetSummary): NormalizedTarget {
  const r = raw as unknown as Record<string, unknown>;
  const targetKey = String(r.targetKey ?? r.target_key ?? '');
  const urlOrId = String(r.url ?? r.urlOrId ?? r.url_or_id ?? targetKey);
  const displayName = String(r.displayName ?? r.display_name ?? urlOrId);
  const source = String(r.source ?? r.provider ?? '');
  const adapter = String(r.adapter ?? '');
  const avatarRaw = r.avatarUrl ?? r.avatar_url;
  const avatarUrl = typeof avatarRaw === 'string' && avatarRaw.trim() ? avatarRaw.trim() : null;
  const tier = String(r.tier ?? 'tier_b').toLowerCase();
  const paused = Boolean(r.paused);
  const isNsfw = Boolean(r.isNsfw ?? r.is_nsfw);
  const lastStatus = String(r.lastStatus ?? r.last_status ?? 'idle').toLowerCase();
  const lastErrRaw = r.lastError ?? r.last_error;
  const lastError = typeof lastErrRaw === 'string' && lastErrRaw.trim() ? lastErrRaw.trim() : null;
  const lastCheckedRaw = r.lastCheckedAt ?? r.last_checked_at;
  const lastCheckedAt = typeof lastCheckedRaw === 'string' && lastCheckedRaw ? lastCheckedRaw : null;
  const nextCheckRaw = r.nextCheckAt ?? r.next_check_at;
  const nextCheckAt = typeof nextCheckRaw === 'string' && nextCheckRaw ? nextCheckRaw : null;
  const sectionsRaw = r.watchedSections ?? r.watched_sections;
  const watchedSections = Array.isArray(sectionsRaw) ? sectionsRaw.map((s) => String(s)) : [];
  const errorStreak = Number(r.errorStreak ?? r.error_streak ?? 0);
  const consecutive304 = Number(r.consecutive304 ?? r.consecutive_304 ?? 0);
  return {
    targetKey,
    urlOrId,
    displayName,
    source,
    adapter,
    avatarUrl,
    tier,
    paused,
    isNsfw,
    lastStatus,
    lastError,
    lastCheckedAt,
    nextCheckAt,
    watchedSections,
    errorStreak,
    consecutive304,
  };
}

function formatPastRelative(iso: string | null | undefined, t: Record<string, string>, isEn: boolean): string {
  if (!iso) return t.neverChecked || (isEn ? 'Never checked' : 'Nunca verificado');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t.neverChecked || (isEn ? 'Never checked' : 'Nunca verificado');
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 60) return t.relativeJustNow || (isEn ? 'just now' : 'agora');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return (t.relativeMinutesAgo || (isEn ? '{count}m ago' : 'há {count} min')).replace('{count}', String(mins));
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return (t.relativeHoursAgo || (isEn ? '{count}h ago' : 'há {count} h')).replace('{count}', String(hrs));
  }
  const days = Math.floor(hrs / 24);
  return (t.relativeDaysAgo || (isEn ? '{count}d ago' : 'há {count} d')).replace('{count}', String(days));
}

function formatFutureRelative(iso: string | null | undefined, t: Record<string, string>, isEn: boolean): string {
  if (!iso) return t.relativeDueNow || (isEn ? 'due now' : 'em breve');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t.relativeDueNow || (isEn ? 'due now' : 'em breve');
  const diffSec = Math.round((ms - Date.now()) / 1000);
  if (diffSec <= 10) return t.relativeDueNow || (isEn ? 'due now' : 'em breve');
  if (diffSec < 60) {
    return (t.relativeInSeconds || (isEn ? 'in {count}s' : 'em {count} s')).replace('{count}', String(diffSec));
  }
  const mins = Math.round(diffSec / 60);
  if (mins < 60) {
    return (t.relativeInMinutes || (isEn ? 'in {count}m' : 'em {count} min')).replace('{count}', String(mins));
  }
  const hrs = Math.round(mins / 60);
  return (t.relativeInHours || (isEn ? 'in {count}h' : 'em {count} h')).replace('{count}', String(hrs));
}

function getTierBadge(tier: string, t: Record<string, string>, isEn: boolean): { label: string; classes: string } {
  if (tier === 'tier_a' || tier === 'a') {
    return {
      label: t.targetsTierA || (isEn ? 'Fast · Official Feed' : 'Rápido · Feed Oficial'),
      classes: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400',
    };
  }
  if (tier === 'tier_b' || tier === 'b') {
    return {
      label: t.targetsTierB || (isEn ? 'Watched · Polling' : 'Monitorado · Polling'),
      classes: 'bg-brand-500/10 border-brand-500/30 text-brand-400',
    };
  }
  return {
    label: t.targetsTierC || 'Experimental',
    classes: 'bg-amber-500/10 border-amber-500/30 text-amber-400',
  };
}

function getStatusPill(target: NormalizedTarget, t: Record<string, string>, isEn: boolean): { label: string; classes: string } {
  if (target.paused) {
    return {
      label: t.targetsStatusPaused || (isEn ? 'Paused' : 'Pausado'),
      classes: 'bg-surface border-border text-[var(--text-muted)]',
    };
  }
  const s = target.lastStatus;
  if (s === 'ok' || s === 'poll_ok' || s === 'new_item' || s === 'baseline_seeded') {
    return {
      label: t.targetsStatusOk || 'OK',
      classes: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400',
    };
  }
  if (s === '304' || s === 'poll_304' || s === 'not_modified') {
    return {
      label: t.targetsStatus304 || '304',
      classes: 'bg-sky-500/10 border-sky-500/30 text-sky-400',
    };
  }
  if (s === 'candidate_pending' || s === 'confirming' || s === 'pending_confirm') {
    return {
      label: t.targetsStatusPending || (isEn ? 'Confirming' : 'Confirmando'),
      classes: 'bg-violet-500/10 border-violet-500/30 text-violet-400',
    };
  }
  if (s === 'cooldown' || s === 'quota_skip' || s === 'backoff' || s === 'rate_limited') {
    return {
      label: t.targetsStatusCooldown || 'Cooldown',
      classes: 'bg-amber-500/10 border-amber-500/30 text-amber-400',
    };
  }
  if (s === 'auth_required' || s === 'login_required' || s === 'login') {
    return {
      label: t.targetsStatusAuth || 'Login',
      classes: 'bg-orange-500/10 border-orange-500/30 text-orange-400',
    };
  }
  if (s === 'channel_not_found') {
    return {
      label: t.targetsStatusNotFound || (isEn ? 'Not found' : 'Não encontrado'),
      classes: 'bg-amber-500/10 border-amber-500/30 text-amber-400',
    };
  }
  if (s === 'error' || s === 'poll_err' || s === 'drift_guard' || target.errorStreak > 0) {
    return {
      label: t.targetsStatusError || (isEn ? 'Error' : 'Erro'),
      classes: 'bg-rose-500/10 border-rose-500/30 text-rose-400',
    };
  }
  return {
    label: t.targetsStatusIdle || (isEn ? 'Idle' : 'Aguardando'),
    classes: 'bg-surface border-border text-[var(--text-secondary)]',
  };
}

function formatTargetError(lastError: string, t: Record<string, string>, isEn: boolean): string {
  const code = lastError.trim().toLowerCase();
  if (code === 'channel_lookup_http_404' || code === 'channel_not_found') {
    return t.targetsErrorChannelNotFound || (isEn ? 'Channel not found (HTTP 404)' : 'Canal não encontrado (HTTP 404)');
  }
  if (code === 'channel_lookup_http_410') {
    return t.targetsErrorChannelGone || (isEn ? 'Channel removed (HTTP 410)' : 'Canal removido (HTTP 410)');
  }
  return lastError;
}

export const NotificationsSettingsSection: React.FC = () => {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const triggerOverlayPreview = useAppStore((s) => s.triggerOverlayPreview);
  const settingsFocusSection = useAppStore((s) => s.settingsFocusSection);
  const setSettingsFocusSection = useAppStore((s) => s.setSettingsFocusSection);
  const syncServerNotifications = useAppStore((s) => s.syncServerNotifications);
  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);

  const t: any = translations[settings.language]?.notifications || translations['en-US'].notifications;
  const isEn = settings.language === 'en-US';
  const noAnim = Boolean(settings.disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(settings.animationSpeed);
  const pressCls = noAnim ? '' : `cute-press ${speedClass}`;
  const iconBtnCls = noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`;

  const platform = useClientPlatform();
  const sectionRef = useRef<HTMLElement>(null);
  const permRecheckTimerRef = useRef<number | null>(null);
  const [config, setConfig] = useState<ServerNotificationsConfig | null>(null);
  const [health, setHealth] = useState<NotificationHealthResponse | null>(null);
  const [bgConfig, setBgConfig] = useState<DesktopBackgroundConfig | null>(null);
  const [subscriptions, setSubscriptions] = useState<PushSubscriptionSummary[]>([]);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [ntfyServerUrl, setNtfyServerUrl] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');
  const [ntfyTokenInput, setNtfyTokenInput] = useState('');
  const [quietStart, setQuietStart] = useState('23:00');
  const [quietEnd, setQuietEnd] = useState('07:00');
  const [iosDiag, setIosDiag] = useState<IosNotificationDiagnostics | null>(null);
  const [androidPermGranted, setAndroidPermGranted] = useState<boolean>(() =>
    hasAndroidNativeNotificationPermission(),
  );
  const [osNotifEnabled, setOsNotifEnabled] = useState<boolean>(() => isOsNotificationsEnabled());
  const [targets, setTargets] = useState<NormalizedTarget[]>([]);
  const [xSession, setXSession] = useState<{ connected: boolean; hasSavedProfile: boolean; tier: string } | null>(null);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [targetsSearch, setTargetsSearch] = useState('');
  const [checkingTargetKey, setCheckingTargetKey] = useState<string | null>(null);
  const [mutatingTargetKey, setMutatingTargetKey] = useState<string | null>(null);
  const [targetFeedback, setTargetFeedback] = useState<Record<string, string>>({});
  const [expandedEventsKey, setExpandedEventsKey] = useState<string | null>(null);
  const [eventsByTarget, setEventsByTarget] = useState<Record<string, WatchEventRecord[]>>({});
  const [eventsLoadingKey, setEventsLoadingKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [savedPulse, setSavedPulse] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const pushSupport = detectPushSupport();

  const getPermissionUnblockHint = (): string => {
    if (platform.isAndroidApk) return t.notifUnblockAndroidApk || t.iosPermissionDeniedMsg;
    if (platform.isIos) return t.notifUnblockIosPwa || t.iosPermissionDeniedMsg;
    if (platform.browserFamily === 'chrome') return t.notifUnblockChrome || t.notifUnblockUnknown;
    if (platform.browserFamily === 'edge') return t.notifUnblockEdge || t.notifUnblockUnknown;
    if (platform.browserFamily === 'firefox') return t.notifUnblockFirefox || t.notifUnblockUnknown;
    if (platform.browserFamily === 'safari') return t.notifUnblockSafari || t.notifUnblockUnknown;
    return t.notifUnblockUnknown || t.iosPermissionDeniedMsg;
  };

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const schedulePermissionRecheck = () => {
      if (permRecheckTimerRef.current !== null) {
        window.clearTimeout(permRecheckTimerRef.current);
      }
      permRecheckTimerRef.current = window.setTimeout(() => {
        permRecheckTimerRef.current = null;
        if (platform.isAndroidApk) {
          setAndroidPermGranted(hasAndroidNativeNotificationPermission());
        } else if (!platform.isDesktopApp) {
          void getIosNotificationDiagnostics({
            serverEndpoints: subscriptions.map((s) => s.endpoint),
          })
            .then(setIosDiag)
            .catch(() => undefined);
        }
      }, 250);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        schedulePermissionRecheck();
      }
    };
    window.addEventListener('focus', schedulePermissionRecheck);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', schedulePermissionRecheck);
      document.removeEventListener('visibilitychange', onVisibility);
      if (permRecheckTimerRef.current !== null) {
        window.clearTimeout(permRecheckTimerRef.current);
      }
    };
  }, [platform.isAndroidApk, platform.isDesktopApp, subscriptions]);

  const triggerPulse = (msg?: string) => {
    setSavedPulse(true);
    if (msg) setStatusMessage(msg);
    window.setTimeout(() => setSavedPulse(false), 1600);
  };

  const refreshTargets = async () => {
    setTargetsLoading(true);
    setTargetsError(null);
    try {
      const res = await notificationsApi.getTargets();
      const rawTargets = Array.isArray(res?.targets) ? res.targets : [];
      setTargets(rawTargets.map(normalizeTarget));
      if (res?.xSession) {
        setXSession({
          connected: Boolean(res.xSession.connected),
          hasSavedProfile: Boolean(res.xSession.hasSavedProfile),
          tier: String(res.xSession.tier || 'tier_c'),
        });
      }
    } catch (err) {
      setTargetsError(err instanceof Error ? err.message : t.targetsErrorLoad);
    } finally {
      setTargetsLoading(false);
    }
  };

  const refreshState = async () => {
    try {
      const skipWebPushDiag = platform.isDesktopApp || platform.isAndroidApk;
      const [cfg, subs, endpoint, desktopBg, healthRes] = await Promise.all([
        notificationsApi.getConfig(),
        notificationsApi.listSubscriptions().catch(() => []),
        skipWebPushDiag ? Promise.resolve(null) : getCurrentPushEndpoint(),
        desktopBackgroundApi.getConfig().catch(() => null),
        notificationsApi.getHealth().catch(() => null),
      ]);
      const diag = skipWebPushDiag
        ? null
        : await getIosNotificationDiagnostics({
            serverEndpoints: subs.map((s) => s.endpoint),
          }).catch(() => null);
      setConfig(cfg);
      setQuietStart(cfg.quietHoursStart || '23:00');
      setQuietEnd(cfg.quietHoursEnd || '07:00');
      setHealth(healthRes);
      setBgConfig(desktopBg);
      setNtfyServerUrl(cfg.ntfyServerUrl || 'https://ntfy.sh');
      setNtfyTopic(cfg.ntfyTopic || '');
      setSubscriptions(subs);
      setCurrentEndpoint(endpoint);
      setIosDiag(diag);
      if (platform.isAndroidApk) {
        setAndroidPermGranted(hasAndroidNativeNotificationPermission());
      }
      void refreshTargets();
    } catch {
      if (!platform.isDesktopApp && !platform.isAndroidApk) {
        const diag = await getIosNotificationDiagnostics().catch(() => null);
        if (diag) setIosDiag(diag);
      }
      // Backend might be offline during isolated preview
    }
  };

  useEffect(() => {
    void refreshState();
  }, [safeModeEnabled]);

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
    const prevConfig = bgConfig;
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    if (prevConfig) {
      setBgConfig({ ...prevConfig, ...updates });
    }
    try {
      const updated = await desktopBackgroundApi.updateConfig(updates);
      setBgConfig(updated);
      triggerPulse(t.desktopBgSavedNotice);
    } catch (err) {
      if (prevConfig) setBgConfig(prevConfig);
      const fallbackErr =
        updates.desktopOsNotificationsEnabled !== undefined
          ? t.notifDesktopToggleError || t.desktopBgSaveError
          : t.desktopBgSaveError;
      setStatusMessage(err instanceof Error && err.message ? `${fallbackErr} (${err.message})` : fallbackErr);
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
          setStatusMessage(getPermissionUnblockHint());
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

  const handleAndroidNativeTest = () => {
    soundEffects.click(settings.soundEnabled);
    const permitted = hasAndroidNativeNotificationPermission();
    setAndroidPermGranted(permitted);
    if (!permitted) {
      requestAndroidNativeNotificationPermission();
      setStatusMessage(t.notifUnblockAndroidApk || t.iosPermissionDeniedMsg);
      return;
    }
    const isPt = settings.language !== 'en-US';
    const shown = showAndroidNativeNotification(
      isPt ? 'Teste do ImageX' : 'ImageX Test Alert',
      isPt
        ? 'Notificações nativas do Android funcionando corretamente.'
        : 'Native Android notifications are working properly.',
      'local',
      `imagex-android-test-${Date.now()}`,
      '/#/settings',
    );
    setStatusMessage(shown ? (t.notifTestAndroidNativeSent || t.testSentOk) : (t.notifUnblockAndroidApk || t.testSentFail));
  };

  const handleSendTest = async (channel: 'web_push' | 'ntfy' | 'desktop_os' | 'all') => {
    setBusy(true);
    soundEffects.click(settings.soundEnabled);
    try {
      let androidLocalShown = false;
      if (platform.isAndroidApk && channel === 'all') {
        if (hasAndroidNativeNotificationPermission()) {
          const isPt = settings.language !== 'en-US';
          androidLocalShown = showAndroidNativeNotification(
            isPt ? 'Teste do ImageX' : 'ImageX Test Alert',
            isPt
              ? 'Notificações nativas do Android funcionando corretamente.'
              : 'Native Android notifications are working properly.',
            'local',
            `imagex-android-test-${Date.now()}`,
            '/#/settings',
          );
        }
      }
      const res = await notificationsApi.sendTest(channel);
      const desktopSent = Boolean(res.desktopOsSent);
      const webSent = (res.webPushSent ?? 0) > 0;
      const ntfySent = Boolean(res.ntfySent);
      const delivered =
        channel === 'desktop_os'
          ? desktopSent
          : channel === 'web_push'
            ? webSent
            : channel === 'ntfy'
              ? ntfySent
              : desktopSent || webSent || ntfySent || androidLocalShown;
      if (delivered) {
        if (channel === 'desktop_os' || (desktopSent && !webSent && !ntfySent && !androidLocalShown)) {
          setStatusMessage(t.notifTestDesktopOsSent || t.testSentOk);
        } else if (androidLocalShown && !webSent && !ntfySent) {
          setStatusMessage(t.notifTestAndroidNativeSent || t.testSentOk);
        } else {
          setStatusMessage(t.testSentOk);
        }
      } else {
        setStatusMessage(res.errors?.[0] || t.testSentFail);
      }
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
    (config ? 1800 : null);

  const visibleTargets = targets.filter((item) => {
    if (safeModeEnabled && item.isNsfw) return false;
    const q = targetsSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      item.displayName.toLowerCase().includes(q) ||
      item.source.toLowerCase().includes(q) ||
      item.urlOrId.toLowerCase().includes(q) ||
      item.adapter.toLowerCase().includes(q)
    );
  });

  const handleCheckTargetNow = async (target: NormalizedTarget) => {
    if (checkingTargetKey) return;
    setCheckingTargetKey(target.targetKey);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.checkTargetNow(target.targetKey);
      if (res?.target) {
        const updated = normalizeTarget(res.target);
        setTargets((prev) => prev.map((it) => (it.targetKey === updated.targetKey ? updated : it)));
      } else {
        void refreshTargets();
      }
      const msg = String(t.targetsCheckDone || '{name}: {count} new ({status}).')
        .replace('{name}', target.displayName)
        .replace('{count}', String(res?.freshCount ?? 0))
        .replace('{status}', String(res?.status ?? 'ok'));
      setTargetFeedback((prev) => ({ ...prev, [target.targetKey]: msg }));
      void syncServerNotifications();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(t.testSentFail);
      const secMatch = rawMsg.match(/(\d+)\s*s/);
      const friendly = /429|cooldown|wait|aguarde/i.test(rawMsg)
        ? String(t.targetsCooldownHint || 'Wait {sec}s before checking again.').replace(
            '{sec}',
            secMatch ? secMatch[1] : '30',
          )
        : rawMsg;
      setTargetFeedback((prev) => ({ ...prev, [target.targetKey]: friendly }));
    } finally {
      setCheckingTargetKey(null);
    }
  };

  const handleToggleTargetPaused = async (target: NormalizedTarget) => {
    setMutatingTargetKey(target.targetKey);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.updateTarget({
        targetKey: target.targetKey,
        paused: !target.paused,
      });
      if (res?.target) {
        const updated = normalizeTarget(res.target);
        setTargets((prev) => prev.map((it) => (it.targetKey === updated.targetKey ? updated : it)));
      } else {
        void refreshTargets();
      }
      // Keep local config.mutedCreators snapshot synchronized with target pause state
      setConfig((prev) => {
        if (!prev) return prev;
        const canonKey = target.targetKey.replace(/^creator:/, '');
        const nextMuted = new Set(prev.mutedCreators || []);
        if (!target.paused) {
          nextMuted.add(canonKey || target.urlOrId);
        } else {
          nextMuted.delete(target.urlOrId);
          if (canonKey) nextMuted.delete(canonKey);
        }
        return { ...prev, mutedCreators: Array.from(nextMuted) };
      });
      triggerPulse();
    } catch (err) {
      setTargetFeedback((prev) => ({
        ...prev,
        [target.targetKey]: err instanceof Error ? err.message : String(t.testSentFail),
      }));
    } finally {
      setMutatingTargetKey(null);
    }
  };

  const handleResetTargetBaseline = async (target: NormalizedTarget) => {
    setMutatingTargetKey(target.targetKey);
    soundEffects.click(settings.soundEnabled);
    try {
      const res = await notificationsApi.updateTarget({
        targetKey: target.targetKey,
        resetBaseline: true,
      });
      if (res?.target) {
        const updated = normalizeTarget(res.target);
        setTargets((prev) => prev.map((it) => (it.targetKey === updated.targetKey ? updated : it)));
      } else {
        void refreshTargets();
      }
      const msg = String(t.targetsResetBaselineDone || 'Baseline reset for {name}.').replace(
        '{name}',
        target.displayName,
      );
      setTargetFeedback((prev) => ({ ...prev, [target.targetKey]: msg }));
    } catch (err) {
      setTargetFeedback((prev) => ({
        ...prev,
        [target.targetKey]: err instanceof Error ? err.message : String(t.testSentFail),
      }));
    } finally {
      setMutatingTargetKey(null);
    }
  };

  const handleToggleTargetEvents = async (targetKey: string) => {
    if (expandedEventsKey === targetKey) {
      setExpandedEventsKey(null);
      return;
    }
    setExpandedEventsKey(targetKey);
    setEventsLoadingKey(targetKey);
    try {
      const list = await notificationsApi.getWatchEvents(targetKey, 15);
      setEventsByTarget((prev) => ({ ...prev, [targetKey]: Array.isArray(list) ? list : [] }));
    } catch {
      setEventsByTarget((prev) => ({ ...prev, [targetKey]: [] }));
    } finally {
      setEventsLoadingKey(null);
    }
  };

  const bgConfigAny = bgConfig as (DesktopBackgroundConfig & { linuxSupported?: boolean; osFamily?: string }) | null;
  const isAndroidApkHost = platform.isAndroidApk;
  const isIosPwaHost = platform.id === 'ios_pwa';
  const isTailscaleHost = platform.networkContext === 'tailscale';
  const hostBadges: Array<{ id: string; label: string; active: boolean }> = [
    ...(platform.id === 'windows_desktop_app' ? [{ id: 'windows', label: t.healthHostWindows, active: Boolean(bgConfigAny?.desktopHostActive ?? true) }] : []),
    ...(platform.id === 'linux_desktop_app' ? [{ id: 'linux', label: t.healthHostLinux, active: Boolean(bgConfigAny?.desktopHostActive ?? true) }] : []),
    ...(isTailscaleHost ? [{ id: 'tailscale', label: t.healthHostTailscale, active: true }] : []),
    ...(isIosPwaHost ? [{ id: 'ios-pwa', label: t.healthHostIosPwa, active: Boolean(iosDiag?.hasActiveSubscription) }] : []),
    ...(isAndroidApkHost ? [{ id: 'android-apk', label: t.healthHostAndroidApk, active: androidPermGranted }] : []),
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
  const isIosDevice = platform.isIos;
  const diagTitle = isIosDevice ? t.iosDiagTitle : t.deviceDiagTitle;
  const diagDesc = isIosDevice ? t.iosDiagDesc : t.deviceDiagDesc;
  const diagEnableLabel = isSubscribedThisDevice || iosDiag?.hasActiveSubscription
    ? (isIosDevice ? t.iosEnabledBtn : t.deviceEnabledBtn)
    : (isIosDevice ? t.iosEnableBtn : t.deviceEnableBtn);
  const diagNtfyFallbackDesc = isIosDevice ? t.iosNtfyFallbackDesc : t.deviceNtfyFallbackDesc;
  const permStatusText =
    iosDiag?.permission === 'granted'
      ? (t.notifPermGranted || t.iosStatusOk)
      : iosDiag?.permission === 'denied'
        ? (t.notifPermDenied || t.iosStatusBlocked)
        : (t.notifPermDefault || t.iosStatusPending);
  const platformChecklist: Array<{ id: string; label: string; state: 'ok' | 'pending' | 'warn'; statusText?: string }> = [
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
      label: t.notifPermStatusLabel || (isIosDevice ? t.iosCheckPermission : t.deviceCheckPermission),
      state: (
        iosDiag?.permission === 'granted'
          ? 'ok'
          : iosDiag?.permission === 'denied'
            ? 'warn'
            : 'pending'
      ) as 'ok' | 'pending' | 'warn',
      statusText: permStatusText,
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

      {/* In-App Notification Overlay Controls (local per device, always usable offline) */}
      {(() => {
        const overlayMode: InAppNotificationOverlayMode = settings.inAppOverlayMode ?? 'full';
        const overlayScope: InAppNotificationPrivacyScope = settings.inAppOverlayPrivacyScope ?? 'sensitive';
        const soundMusicMode: NotificationSoundDuringMusicMode = settings.notificationSoundDuringMusic ?? 'soft';
        const lockDiscreet = Boolean(config?.discreetLockScreen);
        const appSummaryText =
          overlayMode === 'off'
            ? t.overlaySummaryOff
            : overlayMode === 'discreet'
              ? t.overlaySummaryProtected
              : t.overlaySummaryFull;
        const lockSummaryText = lockDiscreet ? t.overlaySummaryProtected : t.overlaySummaryFull;
        const modeOptions: Array<{
          id: InAppNotificationOverlayMode;
          label: string;
          desc: string;
          icon: React.ReactNode;
        }> = [
          { id: 'full', label: t.overlayModeFull, desc: t.overlayModeFullDesc, icon: <Eye size={14} aria-hidden="true" /> },
          { id: 'discreet', label: t.overlayModeDiscreet, desc: t.overlayModeDiscreetDesc, icon: <EyeOff size={14} aria-hidden="true" /> },
          { id: 'off', label: t.overlayModeOff, desc: t.overlayModeOffDesc, icon: <BellOff size={14} aria-hidden="true" /> },
        ];
        return (
          <div
            data-testid="in-app-overlay-settings-card"
            className="rounded-2xl safe-surface-card border border-border p-3.5 sm:p-4 space-y-3.5"
          >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <BellRing size={13} className="text-[var(--tl-accent-text,var(--accent-color))]" aria-hidden="true" />
                  <span>{t.overlaySettingsTitle}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.overlaySettingsDesc}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border bg-surface text-[10px] font-semibold text-[var(--text-secondary)] leading-tight">
                  <span>{t.overlaySummaryApp}:</span>
                  <span className="text-[var(--text-primary)]">{appSummaryText}</span>
                </span>
                <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border bg-surface text-[10px] font-semibold text-[var(--text-secondary)] leading-tight">
                  <span>{t.overlaySummaryLock}:</span>
                  <span className="text-[var(--text-primary)]">{lockSummaryText}</span>
                </span>
              </div>
            </div>

            <div
              role="radiogroup"
              aria-label={t.overlaySettingsTitle}
              className="grid grid-cols-1 min-[420px]:grid-cols-3 gap-2"
            >
              {modeOptions.map((opt) => {
                const selected = overlayMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`in-app-overlay-mode-${opt.id}`}
                    onClick={() => {
                      soundEffects.click(settings.soundEnabled);
                      updateSettings({ inAppOverlayMode: opt.id });
                    }}
                    className={`flex flex-col items-start justify-center gap-1 min-h-[44px] px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer ${
                      selected
                        ? 'bg-[var(--tl-accent-soft,rgba(37,99,235,0.14))] border-[var(--tl-accent-border,rgba(37,99,235,0.38))] text-[var(--text-primary)]'
                        : 'bg-surface border border-transparent text-[var(--text-secondary)] hover:bg-surface-elevated hover:text-[var(--text-primary)]'
                    } ${pressCls}`.trim()}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold leading-tight">
                      <span className={selected ? 'text-[var(--tl-accent-text,var(--accent-color))]' : ''}>
                        {opt.icon}
                      </span>
                      <span>{opt.label}</span>
                    </span>
                    <span className="text-[10.5px] leading-snug text-[var(--text-muted)]">
                      {opt.desc}
                    </span>
                  </button>
                );
              })}
            </div>

            {overlayMode === 'discreet' && (
              <div className="rounded-xl bg-surface/70 border border-border p-3 space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[var(--text-primary)]">
                    {t.overlayScopeLabel}
                  </span>
                  <div role="radiogroup" aria-label={t.overlayScopeLabel} className="grid grid-cols-2 gap-1.5 sm:w-auto">
                    {(['sensitive', 'all'] as const).map((sc) => {
                      const active = overlayScope === sc;
                      return (
                        <button
                          key={sc}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-testid={`in-app-overlay-scope-${sc}`}
                          onClick={() => {
                            soundEffects.click(settings.soundEnabled);
                            updateSettings({ inAppOverlayPrivacyScope: sc });
                          }}
                          className={`inline-flex items-center justify-center min-h-[44px] sm:min-h-[34px] sm:h-[34px] px-3 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer transition-colors ${
                            active
                              ? 'bg-[var(--tl-accent-soft,rgba(37,99,235,0.16))] border-[var(--tl-accent-border,rgba(37,99,235,0.4))] text-[var(--tl-accent-text,var(--accent-color))]'
                              : 'bg-surface-elevated border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          } ${pressCls}`.trim()}
                        >
                          {sc === 'sensitive' ? t.overlayScopeSensitive : t.overlayScopeAll}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                  {overlayScope === 'sensitive' ? t.overlayScopeHintSensitive : t.overlayScopeHintAll}
                </p>
              </div>
            )}

            {overlayMode === 'off' && (
              <div className="rounded-xl bg-surface/70 border border-border p-3 space-y-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-[11.5px] font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                      <Volume2 size={13} className="text-[var(--tl-accent-text,var(--accent-color))] shrink-0" aria-hidden="true" />
                      <span>{t.overlayOffSoundTitle}</span>
                    </div>
                    <p className="text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                      {t.overlayOffSoundDesc}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.soundEnabled !== false}
                    aria-label={t.overlayOffSoundTitle}
                    data-testid="in-app-overlay-sound-mirror-switch"
                    onClick={() => {
                      const next = settings.soundEnabled === false;
                      updateSettings({ soundEnabled: next });
                      if (next) soundEffects.click(true);
                    }}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-end shrink-0 cursor-pointer"
                  >
                    <span
                      className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                        settings.soundEnabled !== false
                          ? 'bg-brand-600 border-brand-500'
                          : 'bg-surface-elevated border-border'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                          settings.soundEnabled !== false ? 'translate-x-5' : 'translate-x-1'
                        }`}
                      />
                    </span>
                  </button>
                </div>
                <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                  {t.overlayOffHint}
                </p>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2.5 border-t border-border">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t.overlaySoundDuringMusicLabel}
              </span>
              <div role="radiogroup" aria-label={t.overlaySoundDuringMusicLabel} className="grid grid-cols-3 gap-1.5 sm:w-auto">
                {([
                  { id: 'play' as const, label: t.overlaySoundMusicPlay },
                  { id: 'soft' as const, label: t.overlaySoundMusicSoft },
                  { id: 'mute' as const, label: t.overlaySoundMusicMute },
                ]).map((opt) => {
                  const active = soundMusicMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`in-app-overlay-sound-music-${opt.id}`}
                      onClick={() => {
                        soundEffects.click(settings.soundEnabled);
                        updateSettings({ notificationSoundDuringMusic: opt.id });
                      }}
                      className={`inline-flex items-center justify-center min-h-[44px] sm:min-h-[34px] sm:h-[34px] px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer transition-colors ${
                        active
                          ? 'bg-[var(--tl-accent-soft,rgba(37,99,235,0.16))] border-[var(--tl-accent-border,rgba(37,99,235,0.4))] text-[var(--tl-accent-text,var(--accent-color))]'
                          : 'bg-surface border border-transparent text-[var(--text-secondary)] hover:bg-surface-elevated hover:text-[var(--text-primary)]'
                      } ${pressCls}`.trim()}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Live inline preview card (neutral sample data, zero external image requests) */}
            <div className="rounded-xl bg-surface/60 border border-border p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  {t.overlayPreviewLabel}
                </span>
                <button
                  type="button"
                  data-testid="in-app-overlay-test-btn"
                  onClick={() => triggerOverlayPreview()}
                  className={`inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-0 sm:h-9 px-3 rounded-xl border border-[var(--tl-accent-border,rgba(37,99,235,0.38))] bg-[var(--tl-accent-soft,rgba(37,99,235,0.14))] text-[11.5px] font-semibold leading-tight text-[var(--tl-accent-text,var(--accent-color))] cursor-pointer ${iconBtnCls}`.trim()}
                >
                  <Send size={12} aria-hidden="true" />
                  <span>{t.overlayTestBtn}</span>
                </button>
              </div>

              <div
                data-testid="in-app-overlay-preview-card"
                data-tone="info"
                className="imagex-toast-card relative overflow-hidden rounded-xl border p-2.5 pl-3.5 flex items-center gap-2.5"
              >
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-0 bottom-0 w-1"
                  style={{ backgroundColor: 'var(--toast-accent)' }}
                />
                {overlayMode === 'full' ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center text-xs font-bold text-white"
                      style={{ background: 'linear-gradient(135deg, var(--toast-accent), color-mix(in srgb, var(--toast-accent) 65%, #1e1b4b))' }}
                    >
                      C
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] font-semibold truncate" style={{ color: 'var(--toast-fg-muted)' }}>
                        {t.overlayPreviewCreator}
                      </div>
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--toast-fg)' }}>
                        {t.overlayPreviewItemTitle}
                      </div>
                    </div>
                  </>
                ) : overlayMode === 'discreet' ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center"
                      style={{ backgroundColor: 'var(--toast-chip-bg)', color: 'var(--toast-accent-text)' }}
                    >
                      <EyeOff size={14} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--toast-fg)' }}>
                        {t.discreetToastTitle}
                      </div>
                      <div className="text-[10.5px] truncate" style={{ color: 'var(--toast-fg-muted)' }}>
                        {t.discreetToastMessage}
                      </div>
                    </div>
                    <span
                      className="inline-flex items-center justify-center h-6 px-2 rounded-md border text-[10px] font-semibold shrink-0"
                      style={{ backgroundColor: 'var(--toast-chip-bg)', borderColor: 'var(--toast-chip-border)', color: 'var(--toast-accent-text)' }}
                    >
                      {t.discreetToastCta}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      aria-hidden="true"
                      className="w-8 h-8 rounded-full shrink-0 relative inline-flex items-center justify-center border"
                      style={{ borderColor: 'var(--toast-accent)', color: 'var(--toast-accent-text)' }}
                    >
                      <Bell size={15} />
                      <span
                        className="absolute top-1 right-1 w-2 h-2 rounded-full"
                        style={{ backgroundColor: 'var(--toast-accent)' }}
                      />
                    </span>
                    <p className="text-[11px] leading-snug min-w-0 flex-1" style={{ color: 'var(--toast-fg-muted)' }}>
                      {t.overlayOffHint}
                    </p>
                  </>
                )}
              </div>

              <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                {t.overlayDrawerHint}
              </p>
            </div>
          </div>
        );
      })()}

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
        </div>

        {/* Quiet Hours */}
        <div
          data-testid="notification-quiet-hours-card"
          className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <Moon size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.quietHoursTitle}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.quietHoursDesc}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(config?.quietHoursEnabled)}
              aria-label={t.quietHoursTitle}
              disabled={busy || !config}
              onClick={() =>
                void patchConfig({
                  quietHoursEnabled: !config?.quietHoursEnabled,
                  quietHoursStart: quietStart,
                  quietHoursEnd: quietEnd,
                })
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                config?.quietHoursEnabled ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
              } ${pressCls}`.trim()}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  config?.quietHoursEnabled ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {config?.quietHoursEnabled && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-border/70">
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>{t.quietHoursStartLabel}</span>
                  <input
                    type="time"
                    value={quietStart}
                    onChange={(e) => {
                      const val = e.target.value;
                      setQuietStart(val);
                      if (/^\d{2}:\d{2}$/.test(val)) {
                        void patchConfig({ quietHoursStart: val });
                      }
                    }}
                    className="h-9 px-2.5 rounded-lg bg-surface border border-border text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-brand-500"
                  />
                </label>
                <span className="text-[var(--text-muted)] text-xs">—</span>
                <label className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  <span>{t.quietHoursEndLabel}</span>
                  <input
                    type="time"
                    value={quietEnd}
                    onChange={(e) => {
                      const val = e.target.value;
                      setQuietEnd(val);
                      if (/^\d{2}:\d{2}$/.test(val)) {
                        void patchConfig({ quietHoursEnd: val });
                      }
                    }}
                    className="h-9 px-2.5 rounded-lg bg-surface border border-border text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-brand-500"
                  />
                </label>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">
                {String(t.quietHoursActiveHint || '')
                  .replace('{start}', quietStart)
                  .replace('{end}', quietEnd)}
              </span>
            </div>
          )}
        </div>

        {/* X (Twitter) Local Session Toggle */}
        <div
          data-testid="notification-x-session-card"
          className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-2"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                  <span>{t.xSessionTitle}</span>
                </span>
                <span
                  data-testid="x-session-honesty-badge"
                  className={`inline-flex items-center h-6 px-2 rounded-md border text-[10px] font-semibold leading-tight ${
                    xSession?.connected
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                      : 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                  }`}
                >
                  {xSession?.connected ? t.xSessionConnectedBadge : t.xSessionPublicBadge}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.xSessionDesc}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config?.xAuthenticatedWatchEnabled !== false}
              aria-label={t.xSessionTitle}
              disabled={busy || !config}
              onClick={() =>
                void patchConfig({
                  xAuthenticatedWatchEnabled: !(config?.xAuthenticatedWatchEnabled !== false),
                })
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                config?.xAuthenticatedWatchEnabled !== false ? 'bg-brand-600 border-brand-500' : 'bg-surface border-border'
              } ${pressCls}`.trim()}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  config?.xAuthenticatedWatchEnabled !== false ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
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

      {/* Live Watched Sources & Creators Control Panel */}
      <div
        data-testid="notification-targets-panel"
        className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5">
                <Radio size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                <span>{t.targetsPanelTitle}</span>
              </span>
              <span className="inline-flex items-center h-6 px-2 rounded-md bg-surface border border-border text-[10px] font-mono font-semibold text-[var(--text-secondary)] tabular-nums">
                {String(t.targetsCountBadge || '{count}').replace('{count}', String(visibleTargets.length))}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{t.targetsPanelDesc}</p>
          </div>
          <button
            type="button"
            disabled={targetsLoading}
            onClick={() => void refreshTargets()}
            className={`self-start sm:self-auto inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg bg-surface border border-border text-[11px] font-semibold leading-tight text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
          >
            <RefreshCw size={12} className={targetsLoading ? 'animate-spin text-brand-400' : 'text-brand-400'} />
            <span>{t.targetsRefreshBtn}</span>
          </button>
        </div>

        <div className="relative">
          <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="search"
            value={targetsSearch}
            onChange={(e) => setTargetsSearch(e.target.value)}
            placeholder={t.targetsSearchPlaceholder}
            aria-label={t.targetsSearchPlaceholder}
            className="w-full h-9 pl-8 pr-3 rounded-xl bg-surface border border-border text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-brand-500"
          />
        </div>

        {targetsError && (
          <div role="alert" className="text-[11px] text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2">
            {targetsError}
          </div>
        )}

        {visibleTargets.length === 0 ? (
          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
            {targets.length === 0 ? t.targetsEmpty : t.targetsEmptyFiltered}
          </div>
        ) : (
          <div className="space-y-2 max-h-[460px] overflow-y-auto pr-0.5">
            {visibleTargets.map((target) => {
              const tierBadge = getTierBadge(target.tier, t, isEn);
              const statusPill = getStatusPill(target, t, isEn);
              const isChecking = checkingTargetKey === target.targetKey;
              const isMutating = mutatingTargetKey === target.targetKey;
              const eventsExpanded = expandedEventsKey === target.targetKey;
              const eventsList = eventsByTarget[target.targetKey] || [];
              const feedback = targetFeedback[target.targetKey];

              return (
                <div
                  key={target.targetKey}
                  data-testid={`watch-target-row-${target.targetKey}`}
                  className="rounded-xl bg-surface border border-border p-3 space-y-2.5"
                >
                  <div className="flex items-start gap-2.5">
                    <ProxiedTargetAvatar
                      name={target.displayName}
                      rawUrl={target.avatarUrl}
                      alt={target.displayName}
                    />
                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-[var(--text-primary)] truncate max-w-[180px]">
                          {target.displayName}
                        </span>
                        {target.source && (
                          <span className="text-[10px] font-mono text-[var(--text-muted)] uppercase">
                            {target.source}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className={`inline-flex items-center h-6 px-2 rounded-md border text-[10px] font-semibold leading-tight ${tierBadge.classes}`}>
                          {tierBadge.label}
                        </span>
                        <span className={`inline-flex items-center h-6 px-2 rounded-md border text-[10px] font-semibold leading-tight ${statusPill.classes}`}>
                          {statusPill.label}
                        </span>
                        {target.watchedSections.length > 0 && (
                          <span className="inline-flex items-center h-6 px-2 rounded-md border border-border bg-surface-elevated text-[10px] font-medium text-[var(--text-secondary)]">
                            {String(t.targetsSectionCount || '{count}').replace('{count}', String(target.watchedSections.length))}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-3 flex-wrap text-[10.5px] text-[var(--text-muted)] font-mono tabular-nums">
                        <span>
                          {t.targetsLastCheck}: {formatPastRelative(target.lastCheckedAt, t, isEn)}
                        </span>
                        <span>
                          {t.targetsNextCheck}: {formatFutureRelative(target.nextCheckAt, t, isEn)}
                        </span>
                      </div>
                      {target.lastError && !target.paused && (
                        <p
                          className={`text-[10.5px] line-clamp-1 ${
                            target.lastStatus === 'channel_not_found' ? 'text-amber-400' : 'text-rose-400'
                          }`}
                        >
                          {formatTargetError(target.lastError, t, isEn)}
                        </p>
                      )}
                      {feedback && (
                        <p role="status" className="text-[10.5px] text-brand-400">
                          {feedback}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap pt-2 border-t border-border/60">
                    <button
                      type="button"
                      disabled={isChecking || isMutating}
                      onClick={() => void handleCheckTargetNow(target)}
                      className={`inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-lg border border-brand-500/35 bg-brand-500/10 hover:bg-brand-500/20 text-[11px] font-semibold leading-tight text-brand-400 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                    >
                      <RefreshCw size={12} className={isChecking ? 'animate-spin' : ''} />
                      <span>{isChecking ? t.targetsChecking : t.targetsCheckNow}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void handleToggleTargetPaused(target)}
                      className={`inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-lg border border-border bg-surface-elevated hover:border-brand-500/40 text-[11px] font-semibold leading-tight text-[var(--text-primary)] cursor-pointer disabled:opacity-50 ${pressCls}`.trim()}
                    >
                      {target.paused ? <Play size={11} /> : <Pause size={11} />}
                      <span>{target.paused ? t.targetsResume : t.targetsPause}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void handleResetTargetBaseline(target)}
                      className={`inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-lg border border-border bg-surface-elevated hover:border-amber-500/40 text-[11px] font-semibold leading-tight text-[var(--text-secondary)] hover:text-amber-400 cursor-pointer disabled:opacity-50 ${pressCls}`.trim()}
                    >
                      <RotateCcw size={11} />
                      <span>{t.targetsResetBaseline}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleToggleTargetEvents(target.targetKey)}
                      className={`ml-auto inline-flex items-center justify-center gap-1 h-8 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer ${
                        eventsExpanded
                          ? 'border-brand-500/40 bg-brand-500/10 text-brand-400'
                          : 'border-transparent bg-surface-elevated/60 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      } ${pressCls}`.trim()}
                    >
                      <History size={11} />
                      <span>{t.targetsEventsToggle}</span>
                      {eventsExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </button>
                  </div>

                  {eventsExpanded && (
                    <div className="rounded-lg bg-surface-elevated/60 border border-border/70 p-2.5 space-y-1.5">
                      {eventsLoadingKey === target.targetKey ? (
                        <div className="text-[11px] text-[var(--text-muted)] py-2 text-center">
                          {t.targetsEventsLoading}
                        </div>
                      ) : eventsList.length === 0 ? (
                        <div className="text-[11px] text-[var(--text-muted)] py-2 text-center">
                          {t.targetsEventsEmpty}
                        </div>
                      ) : (
                        <div className="space-y-1 max-h-48 overflow-y-auto">
                          {eventsList.map((ev) => (
                            <div
                              key={ev.id}
                              className="flex items-start justify-between gap-2 px-2 py-1 rounded bg-surface border border-border/60 text-[10.5px]"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-mono font-semibold text-[var(--text-primary)]">
                                    {ev.eventType}
                                  </span>
                                  {ev.section && (
                                    <span className="text-[var(--text-muted)]">· {ev.section}</span>
                                  )}
                                  {typeof ev.httpStatus === 'number' && (
                                    <span className="font-mono text-[var(--text-muted)]">
                                      HTTP {ev.httpStatus}
                                    </span>
                                  )}
                                  {ev.freshCount > 0 && (
                                    <span className="text-emerald-400 font-semibold">
                                      +{ev.freshCount}
                                    </span>
                                  )}
                                </div>
                                {ev.detail && (
                                  <p className="text-[var(--text-secondary)] truncate">{ev.detail}</p>
                                )}
                              </div>
                              <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0 tabular-nums">
                                {formatPastRelative(ev.createdAt, t, isEn)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* In-Game Desktop Overlay Shortcut & Mouse Keybind (Windows Desktop App ONLY) */}
      {platform.id === 'windows_desktop_app' && <OverlayHotkeySettingsCard />}

      {/* Cross-Platform Delivery Channels */}
      <div className="space-y-3">
        <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          {t.deliveryHeading}
        </div>

        {/* 1. Desktop App Native OS Notifications (Windows / Linux) — single authoritative switch, zero false WebView2 Blocked alarm */}
        {platform.isDesktopApp && (
          <div
            data-testid="desktop-native-notifications-card"
            className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Monitor size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                  <span>
                    {platform.id === 'linux_desktop_app'
                      ? (t.notifLinuxCardTitle || t.desktopBgOsNotifTitle)
                      : (t.notifDesktopCardTitle || t.desktopBgOsNotifTitle)}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.notifDesktopCardDesc || t.desktopBgOsNotifDesc}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSendTest('desktop_os')}
                className={`inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl bg-surface border border-border text-xs font-semibold leading-tight text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 transition-colors shrink-0 ${iconBtnCls}`.trim()}
              >
                <Send size={12} className="shrink-0" />
                <span>{t.iosSendTestBtn}</span>
              </button>
            </div>

            {bgConfig && (
              <NotificationSwitchRow
                icon={<BellRing size={13} />}
                label={platform.id === 'linux_desktop_app' ? (t.notifLinuxCardTitle || t.desktopBgOsNotifTitle) : (t.notifDesktopCardTitle || t.desktopBgOsNotifTitle)}
                description={t.desktopBgOsNotifDesc}
                checked={Boolean(bgConfig.desktopOsNotificationsEnabled)}
                disabled={busy}
                noAnim={noAnim}
                speedClass={speedClass}
                onToggle={(next) => void patchDesktopBg({ desktopOsNotificationsEnabled: next })}
              />
            )}

            {subscriptions.length > 0 && (
              <div className="pt-2 border-t border-border/70 space-y-1.5">
                <div className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                  {t.notifPushRemoteListTitle || t.subscribedDevicesTitle} ({subscriptions.length})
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
        )}

        {/* 2. Android Native APK Notifications Card */}
        {platform.isAndroidApk && (
          <div
            data-testid="android-native-notifications-card"
            className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Smartphone size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                  <span>{t.notifAndroidCardTitle || t.osNotifMasterTitle}</span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                      androidPermGranted
                        ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                        : 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                    }`}
                  >
                    {androidPermGranted ? (t.notifPermGranted || t.iosStatusOk) : (t.notifPermDenied || t.iosStatusBlocked)}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.notifAndroidCardDesc || t.osNotifMasterDesc}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {!androidPermGranted && (
                  <button
                    type="button"
                    onClick={() => {
                      requestAndroidNativeNotificationPermission();
                      setStatusMessage(t.notifUnblockAndroidApk || t.iosPermissionDeniedMsg);
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 rounded-xl bg-brand-600 hover:bg-brand-500 text-xs font-bold text-white shadow cursor-pointer ${iconBtnCls}`.trim()}
                  >
                    <BellRing size={13} className="shrink-0" />
                    <span>{t.deviceEnableBtn}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAndroidNativeTest}
                  className={`inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 rounded-xl bg-surface border border-border text-xs font-semibold text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                >
                  <Send size={12} className="shrink-0" />
                  <span>{t.iosSendTestBtn}</span>
                </button>
              </div>
            </div>

            {!androidPermGranted && (
              <p className="text-[11px] leading-relaxed text-amber-300/90">
                {t.notifUnblockAndroidApk}
              </p>
            )}

            {subscriptions.length > 0 && (
              <div className="pt-2 border-t border-border/70 space-y-1.5">
                <div className="text-[10.5px] font-semibold text-[var(--text-muted)]">
                  {t.notifPushRemoteListTitle || t.subscribedDevicesTitle} ({subscriptions.length})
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
        )}

        {/* 3. Built-in Browser / PWA Web Push (Desktop Browser, Android Web/PWA, iOS Safari/PWA) */}
        {!platform.isDesktopApp && !platform.isAndroidApk && (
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

            {platform.id !== 'ios_safari' && (
              <NotificationSwitchRow
                icon={<BellRing size={13} />}
                label={t.osNotifMasterTitle}
                description={t.osNotifMasterDesc}
                checked={osNotifEnabled}
                noAnim={noAnim}
                speedClass={speedClass}
                onToggle={handleToggleOsNotifMaster}
              />
            )}

            {!pushSupport.supported && !iosDiag?.needsNtfyFallback && (
              <p className="text-[11px] text-amber-400 leading-relaxed">
                {platform.id === 'ios_safari' || pushSupport.reason === 'ios_needs_homescreen'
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

                {platform.id !== 'ios_safari' && (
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
                )}
              </div>

              {iosDiag?.permission === 'denied' && (
                <p className="text-[11px] leading-relaxed text-amber-300/90">
                  {getPermissionUnblockHint()}
                </p>
              )}

              {platform.id !== 'ios_safari' && !osNotifEnabled && (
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
                      {item.statusText ||
                        (item.state === 'ok'
                          ? t.iosStatusOk
                          : item.state === 'warn'
                            ? t.iosStatusBlocked
                            : t.iosStatusPending)}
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
                  {subscriptions.map((sub) => {
                    const isCurrent = Boolean(currentEndpoint && sub.endpoint === currentEndpoint);
                    return (
                      <div
                        key={sub.endpoint}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-surface border border-border text-[11px]"
                      >
                        <span className="font-medium text-[var(--text-primary)] truncate inline-flex items-center gap-1.5 min-w-0">
                          <span className="truncate">{sub.deviceLabel || 'Browser'}</span>
                          {isCurrent && (
                            <span className="shrink-0 text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-brand-500/15 border border-brand-500/35 text-brand-300">
                              {t.notifPushThisDeviceBadge}
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRemoveSubscription(sub.endpoint)}
                          className={`inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)] hover:text-rose-400 cursor-pointer shrink-0 ${pressCls}`.trim()}
                        >
                          <Trash2 size={11} />
                          <span>{t.removeDevice}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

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

      {/* Windows Background Tray & Startup (Desktop App ONLY — never leaked to mobile/remote) */}
      {platform.isDesktopApp && bgConfig?.windowsSupported && (
        <div
          data-testid="windows-desktop-background-section"
          className="space-y-3 pt-2 border-t border-border/70"
        >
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
        </div>
      )}
    </section>
  );
};
