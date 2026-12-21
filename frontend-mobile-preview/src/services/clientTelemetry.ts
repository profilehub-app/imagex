import {
  isAndroidEmbeddedApp,
  isIosStandalonePwa,
  isServerConfigured,
  isStandalonePwa,
  resolveApiUrl,
} from './apiBase';
import { isDesktopApp } from './desktopService';
import { isIosWebKit } from './musicAudioGraph';

export type ClientTelemetryPlatform =
  | 'windows_desktop'
  | 'web_desktop'
  | 'android_apk'
  | 'android_pwa'
  | 'android_web'
  | 'ios_pwa'
  | 'ios_web';

export interface DetectClientPlatformOptions {
  userAgent?: string;
  desktopApp?: boolean;
  androidApp?: boolean;
  iosWebKit?: boolean;
  standalonePwa?: boolean;
  iosStandalonePwa?: boolean;
}

const CLIENT_ID_STORAGE_KEY = 'imagex_anon_client_id';
const LAST_PING_STORAGE_KEY = 'imagex_anon_client_ping_date';
const OFFLINE_USED_STORAGE_KEY = 'imagex_anon_offline_used_date';

function utcTodayStr(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function generateAnonymousUuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below
  }
  const part = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0');
  return `anon-${part()}-${part()}-${part()}`;
}

export function detectClientPlatform(
  opts?: DetectClientPlatformOptions,
): ClientTelemetryPlatform {
  const desktopApp = opts?.desktopApp ?? isDesktopApp();
  if (desktopApp) {
    return 'windows_desktop';
  }

  const androidApp = opts?.androidApp ?? isAndroidEmbeddedApp();
  if (androidApp) {
    return 'android_apk';
  }

  const ua =
    opts?.userAgent ??
    (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  const standalone = opts?.standalonePwa ?? isStandalonePwa();
  const ios = opts?.iosWebKit ?? isIosWebKit(opts?.userAgent);
  const iosPwa =
    opts?.iosStandalonePwa ??
    (opts?.userAgent !== undefined
      ? Boolean(ios && !androidApp && standalone)
      : isIosStandalonePwa());

  if (ios) {
    return iosPwa ? 'ios_pwa' : 'ios_web';
  }

  if (/Android/i.test(ua)) {
    return standalone ? 'android_pwa' : 'android_web';
  }

  return 'web_desktop';
}

export function getOrCreateAnonymousClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)?.trim() || '';
    if (/^[A-Za-z0-9_-]{8,64}$/.test(existing)) {
      return existing;
    }
    const created = generateAnonymousUuid();
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return generateAnonymousUuid();
  }
}

export function recordOfflineUsageToday(now?: Date): void {
  try {
    window.localStorage.setItem(OFFLINE_USED_STORAGE_KEY, utcTodayStr(now));
  } catch {
    // Ignore private/restricted storage errors
  }
}

export interface PingClientTelemetryOptions {
  /** Override wait timeout for late PyWebView bridge injection (ms). */
  pywebviewWaitMs?: number;
}

const PYWEBVIEW_HOST_WAIT_MS = 4000;
const PYWEBVIEW_PROBE_WAIT_MS = 250;

let inFlightPing: Promise<boolean> | null = null;
let sessionTelemetryDisabled = false;

function hasWebView2Host(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { chrome?: { webview?: unknown } }).chrome?.webview);
}

function waitForPyWebViewReady(timeoutMs: number): Promise<void> {
  if (typeof window === 'undefined' || isDesktopApp() || timeoutMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('pywebviewready', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    window.addEventListener('pywebviewready', finish);
  });
}

export function notifyTelemetryConfigChanged(enabled: boolean): void {
  sessionTelemetryDisabled = !enabled;
  if (enabled) {
    void pingClientTelemetryOncePerDay();
  }
}

export async function pingClientTelemetryOncePerDay(
  opts?: PingClientTelemetryOptions,
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (sessionTelemetryDisabled) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    recordOfflineUsageToday();
    return false;
  }
  if (isAndroidEmbeddedApp() && !isServerConfigured()) {
    return false;
  }

  if (inFlightPing) {
    return inFlightPing;
  }

  const run = async (): Promise<boolean> => {
    try {
      // PyWebView injects window.pywebview asynchronously after DOM load; avoid misclassifying
      // the Windows Desktop app as web_desktop before pywebviewready fires.
      let platform = detectClientPlatform();
      if (platform === 'web_desktop' && !isDesktopApp()) {
        const waitMs =
          opts?.pywebviewWaitMs ??
          (hasWebView2Host() ? PYWEBVIEW_HOST_WAIT_MS : PYWEBVIEW_PROBE_WAIT_MS);
        await waitForPyWebViewReady(waitMs);
        platform = detectClientPlatform();
      }

      if (sessionTelemetryDisabled) return false;

      const today = utcTodayStr();
      const marker = `${today}|${platform}`;
      try {
        if (window.localStorage.getItem(LAST_PING_STORAGE_KEY) === marker) {
          return false;
        }
      } catch {
        // Proceed even if storage is unavailable
      }

      let usedOffline = false;
      try {
        usedOffline = window.localStorage.getItem(OFFLINE_USED_STORAGE_KEY) === today;
      } catch {
        usedOffline = false;
      }

      const payload = {
        client_id: getOrCreateAnonymousClientId(),
        client_platform: platform,
        is_standalone: isAndroidEmbeddedApp() || isDesktopApp() || isStandalonePwa(),
        used_offline: usedOffline,
      };

      const res = await fetch(resolveApiUrl('/api/telemetry/client-ping'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      if (!res.ok) return false;

      const data = (await res.json().catch(() => null)) as {
        accepted?: boolean;
        enabled?: boolean;
      } | null;
      if (!data || data.accepted !== true) {
        if (data?.enabled === false) {
          sessionTelemetryDisabled = true;
        }
        return false;
      }

      sessionTelemetryDisabled = false;
      try {
        window.localStorage.setItem(LAST_PING_STORAGE_KEY, marker);
      } catch {
        // Ignore storage write errors
      }
      return true;
    } catch {
      return false;
    } finally {
      inFlightPing = null;
    }
  };

  inFlightPing = run();
  return inFlightPing;
}
