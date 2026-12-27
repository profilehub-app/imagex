/**
 * iOS & Cross-Platform Native OS Notification Bridge.
 *
 * Reuses `webPushClient.ts`, `appShellSw.ts`, `apiBase.ts`, and `notificationsApi.ts`
 * to expose iOS Home Screen PWA diagnostics, user-gesture Web Push activation, and
 * deduplicated foreground/background OS notification dispatch.
 */

import type { NotificationCategory, ViewId } from '../types';
import {
  isIosStandalonePwa as detectIosStandalonePwa,
} from './apiBase';
import { getAppShellOfflineReadiness } from './appShellSw';
import {
  getClientPlatform,
  showAndroidNativeNotification,
} from './clientPlatform';
import { notificationsApi, type DispatchClientEventPayload } from './notificationsApi';
import { isSafeModeLocked, SAFE_MODE_SENSITIVE_VIEWS } from './safeModeRuntime';
import {
  detectPushSupport,
  getCurrentPushEndpoint,
  subscribeToWebPush,
  type PushSupportReason,
} from './webPushClient';

export interface IosNotificationDiagnostics {
  isIos: boolean;
  isStandalonePwa: boolean;
  isSecureContext: boolean;
  permission: NotificationPermission | 'unsupported';
  swRegistered: boolean;
  hasActiveSubscription: boolean;
  needsNtfyFallback: boolean;
  pushReason: PushSupportReason;
  deviceLabel: string;
}

export interface ImageXAndroidNotificationsBridge {
  showNotification?: (
    title: string,
    body: string,
    category: string,
    tag: string,
    targetUrl: string,
  ) => boolean | void;
  hasPermission?: () => boolean;
  requestPermission?: () => void;
  setServerUrl?: (url: string) => string | void;
}

declare global {
  interface Window {
    ImageXAndroidNotifications?: ImageXAndroidNotificationsBridge;
  }
}

export interface OsNotificationEvent {
  title: string;
  message: string;
  type?: 'info' | 'success' | 'warning' | 'error';
  category?: NotificationCategory;
  tag?: string;
  linkViewId?: ViewId | string;
  musicRoute?: string;
  targetUrl?: string;
  offlineKind?: 'photo_album' | 'video_offline' | 'music_collection';
  isNsfw?: boolean;
  silent?: boolean;
  /** When true, also dispatch via server push channels (Web Push / ntfy). */
  forceExternal?: boolean;
  persistFeed?: boolean;
  channel?: DispatchClientEventPayload['channel'];
}

export interface EnableIosNotificationsResult {
  ok: boolean;
  endpoint?: string;
  error?: string;
  diagnostics: IosNotificationDiagnostics;
}

export const OS_NOTIFICATIONS_ENABLED_KEY = 'imagex_os_notifications_enabled_v1';
const DEDUPE_WINDOW_MS = 1500;
const MAX_DEDUPE_ENTRIES = 128;
const recentTagTimestamps = new Map<string, number>();

export function isOsNotificationsEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    return localStorage.getItem(OS_NOTIFICATIONS_ENABLED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setOsNotificationsEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(OS_NOTIFICATIONS_ENABLED_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

export function isIosStandalonePwa(): boolean {
  return detectIosStandalonePwa();
}

function detectIsIosDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return getClientPlatform().isIos;
}

function stableHashHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeNotificationTag(event: Pick<OsNotificationEvent, 'tag' | 'category' | 'title' | 'message' | 'linkViewId'>): string {
  const explicit = typeof event.tag === 'string' ? event.tag.trim() : '';
  if (explicit) return explicit;
  const category = event.category || 'local';
  const digest = stableHashHex(`${category}|${event.title || ''}|${event.message || ''}|${event.linkViewId || ''}`);
  return `imagex-${category}-${digest}`;
}

function shouldSuppressDuplicateTag(tag: string): boolean {
  const now = Date.now();
  const prev = recentTagTimestamps.get(tag);
  if (prev !== undefined && now - prev < DEDUPE_WINDOW_MS) {
    return true;
  }
  if (recentTagTimestamps.size >= MAX_DEDUPE_ENTRIES) {
    const cutoff = now - DEDUPE_WINDOW_MS;
    for (const [key, ts] of recentTagTimestamps.entries()) {
      if (ts < cutoff) recentTagTimestamps.delete(key);
    }
    if (recentTagTimestamps.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = recentTagTimestamps.keys().next().value;
      if (oldest !== undefined) recentTagTimestamps.delete(oldest);
    }
  }
  recentTagTimestamps.set(tag, now);
  return false;
}

function buildTargetUrl(
  linkViewId?: string,
  safeModeLocked = false,
  options?: { musicRoute?: string; targetUrl?: string; offlineKind?: OsNotificationEvent['offlineKind'] },
): string {
  if (options?.targetUrl && typeof options.targetUrl === 'string') {
    const raw = options.targetUrl.trim();
    if (raw && (!safeModeLocked || !raw.includes('profile-hub'))) {
      return raw.startsWith('/#/') ? raw : raw.startsWith('#/') ? `/${raw}` : raw;
    }
  }
  if (options?.musicRoute && typeof options.musicRoute === 'string') {
    const mr = options.musicRoute.trim();
    if (mr && !safeModeLocked) {
      return mr.startsWith('/#/') ? mr : mr.startsWith('#/') ? `/${mr}` : `/#/${mr.replace(/^\/+/, '')}`;
    }
  }
  const view = typeof linkViewId === 'string' ? linkViewId.trim() : '';
  if (!view) {
    if (options?.offlineKind === 'photo_album') return '/#/gallery';
    if (options?.offlineKind === 'video_offline') return '/#/videos';
    if (options?.offlineKind === 'music_collection' && !safeModeLocked) return '/#/music-lab';
    return '/#/';
  }
  if (safeModeLocked && SAFE_MODE_SENSITIVE_VIEWS.has(view)) return '/#/';
  if (safeModeLocked && view === 'album-detail') return '/#/';
  return `/#/${view}`;
}

export async function getIosNotificationDiagnostics(options?: {
  serverEndpoints?: string[];
}): Promise<IosNotificationDiagnostics> {
  const hasBrowser = typeof window !== 'undefined' && typeof navigator !== 'undefined';
  const platform = getClientPlatform();
  const isIos = platform.isIos;
  const standalone = platform.isStandalonePwa;
  const readiness = getAppShellOfflineReadiness();
  const isSecureContext = readiness.isSecureContext;
  const pushSupport = detectPushSupport();
  const permission: NotificationPermission | 'unsupported' =
    platform.isDesktopApp || platform.isAndroidApk
      ? 'unsupported'
      : hasBrowser && 'Notification' in window
        ? Notification.permission
        : 'unsupported';

  let swRegistered = false;
  let currentEndpoint: string | null = null;
  if (hasBrowser && readiness.supported) {
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      swRegistered = Boolean(reg);
    } catch {
      swRegistered = false;
    }
    try {
      currentEndpoint = await getCurrentPushEndpoint();
    } catch {
      currentEndpoint = null;
    }
  }

  const serverEndpoints = options?.serverEndpoints;
  const hasActiveSubscription = Array.isArray(serverEndpoints)
    ? Boolean(currentEndpoint && serverEndpoints.includes(currentEndpoint))
    : Boolean(currentEndpoint);

  return {
    isIos,
    isStandalonePwa: standalone,
    isSecureContext,
    permission,
    swRegistered,
    hasActiveSubscription,
    needsNtfyFallback: !isSecureContext,
    pushReason: pushSupport.reason,
    deviceLabel: pushSupport.deviceLabel,
  };
}

/**
 * Must be triggered directly from a user gesture (click/tap) on iOS Safari PWA.
 * Reuses `subscribeToWebPush()` to request permission, ensure `/sw.js`, fetch
 * VAPID public key, subscribe via PushManager, and register on the backend.
 */
export async function enableIosNotifications(): Promise<EnableIosNotificationsResult> {
  const res = await subscribeToWebPush();
  if (res.ok) {
    setOsNotificationsEnabled(true);
  }
  const diagnostics = await getIosNotificationDiagnostics();
  return {
    ok: res.ok,
    endpoint: res.endpoint,
    error: res.error,
    diagnostics,
  };
}

/**
 * Dispatches an in-app event to OS notifications cleanly:
 * - Foreground (`visibilityState === 'visible'`): local ServiceWorker `showNotification`
 * - Background (`visibilityState !== 'visible'`) or `forceExternal`: backend Web Push / ntfy
 * Uses a deterministic `tag` and short dedupe window to avoid duplicates.
 * Never throws or disrupts caller execution.
 */
export async function dispatchOsNotification(event: OsNotificationEvent): Promise<void> {
  try {
    if (!event || event.silent) return;
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return;

    const platform = getClientPlatform();

    // On Desktop App (PyWebView/WebView2), native OS notifications are governed solely
    // by the Python backend (`desktopOsNotificationsEnabled`) — never let legacy
    // browser `localStorage` (`osNotifEnabled`) silence them or fire duplicate Web API toasts.
    if (!platform.isDesktopApp && !isOsNotificationsEnabled()) return;

    const safeLocked = isSafeModeLocked();
    if (safeLocked && event.isNsfw) return;

    const title = String(event.title || '').trim();
    if (!title) return;
    const message = String(event.message || '');
    const category: NotificationCategory =
      event.category || (event.offlineKind === 'music_collection' ? 'music' : 'local');
    const tag = computeNotificationTag({
      tag: event.tag || (event.offlineKind ? `imagex-offline-${event.offlineKind}-${stableHashHex(`${title}|${message}`)}` : undefined),
      category,
      title,
      message,
      linkViewId: event.linkViewId,
    });

    if (shouldSuppressDuplicateTag(tag)) return;

    const targetUrl = buildTargetUrl(event.linkViewId, safeLocked, {
      musicRoute: event.musicRoute,
      targetUrl: event.targetUrl,
      offlineKind: event.offlineKind,
    });

    // Android APK native bridge takes priority (synchronous @JavascriptInterface).
    if (platform.isAndroidApk || platform.hasAndroidNotifBridge) {
      showAndroidNativeNotification(title, message, category, tag, targetUrl);
      if (!event.forceExternal) return;
    }

    const isVisible =
      typeof document === 'undefined' || document.visibilityState === 'visible';
    const isOfflineSave = Boolean(event.offlineKind);
    // In Desktop App, skip local browser Notification API completely; only forward
    // explicit `forceExternal` events to the backend dispatcher.
    const shouldDispatchExternal = platform.isDesktopApp
      ? Boolean(event.forceExternal)
      : !isVisible || Boolean(event.forceExternal);

    if (!platform.isDesktopApp && !platform.isAndroidApk && isVisible && !event.forceExternal) {
      const hasPermission = 'Notification' in window && Notification.permission === 'granted';
      if (hasPermission && window.isSecureContext && 'serviceWorker' in navigator) {
        try {
          const registration = await navigator.serviceWorker.getRegistration('/');
          if (registration && typeof registration.showNotification === 'function') {
            await registration.showNotification(title, {
              body: message,
              icon: '/icon-192.png',
              badge: '/icon-192.png',
              tag,
              data: { url: targetUrl },
            });
          }
        } catch {
          // Swallow local notification errors so app operations never break.
        }
      }
    }

    if (shouldDispatchExternal) {
      try {
        const safeLinkViewId =
          safeLocked && event.linkViewId && SAFE_MODE_SENSITIVE_VIEWS.has(String(event.linkViewId))
            ? undefined
            : event.linkViewId
              ? String(event.linkViewId).slice(0, 120)
              : isOfflineSave
                ? event.offlineKind === 'photo_album'
                  ? 'gallery'
                  : event.offlineKind === 'video_offline'
                    ? 'videos'
                    : !safeLocked
                      ? 'music-lab'
                      : undefined
                : undefined;
        await notificationsApi.dispatchClientEvent({
          title: title.slice(0, 200),
          message: message.slice(0, 1000),
          type: event.type || 'info',
          category,
          tag: tag.slice(0, 120),
          linkViewId: safeLinkViewId,
          isNsfw: Boolean(event.isNsfw),
          persistFeed: isOfflineSave ? false : Boolean(event.persistFeed),
          channel: event.channel || 'all',
        });
      } catch {
        // Swallow network/backend errors silently.
      }
    }
  } catch {
    // Notification delivery must never disrupt app operations.
  }
}
