/**
 * Central API base URL and Android embedded APK bridge helper.
 *
 * On Desktop and normal Web/PWA browsers, `isAndroidEmbeddedApp()` is always `false`
 * and `getApiBaseUrl()` always returns `""` (zero behavior change / same-origin).
 *
 * Inside the Android APK (served via WebViewAssetLoader at https://appassets.androidplatform.net/),
 * this module resolves `/api/*` requests to the user-configured PC server URL stored via
 * `window.ImageXAndroidBridge` (with localStorage fallback for browser-based simulation tests).
 */

import { isIosWebKit } from './musicAudioGraph';
export { isIosWebKit };

export interface ImageXAndroidBridgeInterface {
  isAndroidApp: () => boolean;
  getServerUrl: () => string;
  setServerUrl: (url: string) => string;
  getInstalledWebVersion?: () => string;
  startQrScan?: () => void;
  applyWebUpdate?: (downloadUrl: string, targetVersion: string, mode: string) => void;
  applyWebUpdateWithSha256?: (
    downloadUrl: string,
    targetVersion: string,
    mode: string,
    expectedSha256: string,
  ) => void;
  reloadApp?: () => void;
  markBootHealthy?: () => void;
  performHaptic?: (kind: string) => void;
  setOverlayBackActive?: (active: boolean) => void;
}

export interface AndroidQrScanEventDetail {
  rawValue?: string;
  normalizedUrl?: string;
  cancelled?: boolean;
  error?: string;
}

export interface AndroidUpdateProgressEventDetail {
  status: 'in_progress' | 'completed' | 'error';
  progress: number;
  step: string;
  message: string;
  mode?: 'zip' | 'apk';
  version?: string;
}

export interface ServerConnectionTestResult {
  ok: boolean;
  normalizedUrl: string;
  version?: string;
  error?: string;
}

declare global {
  interface Window {
    __IMAGEX_ANDROID_APP__?: boolean;
    __onImageXQrResult?: (rawValue: string) => void;
    ImageXAndroidBridge?: ImageXAndroidBridgeInterface;
  }
}

export const ANDROID_SERVER_STORAGE_KEY = 'imagex_android_server_url';
export const ANDROID_SERVER_CHANGED_EVENT = 'imagex:android-server-changed';
export const ANDROID_QR_SCANNED_EVENT = 'imagex:android-qr-scanned';
export const ANDROID_UPDATE_PROGRESS_EVENT = 'imagex:android-update-progress';

const ANDROID_ASSET_ORIGIN = 'https://appassets.androidplatform.net';

let nativeFetchRef: typeof window.fetch | null = null;
let nativeEventSourceRef: typeof window.EventSource | null = null;
let interceptorInstalled = false;

export class ServerNotConfiguredError extends Error {
  readonly code = 'SERVER_NOT_CONFIGURED';

  constructor(message = 'PC server URL is not configured in the Android app.') {
    super(message);
    this.name = 'ServerNotConfiguredError';
  }
}

export function isServerNotConfiguredError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof ServerNotConfiguredError) return true;
  const e = err as { name?: string; code?: string };
  return e.name === 'ServerNotConfiguredError' || e.code === 'SERVER_NOT_CONFIGURED';
}

export function isAndroidEmbeddedApp(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.ImageXAndroidBridge && typeof window.ImageXAndroidBridge.isAndroidApp === 'function') {
      if (window.ImageXAndroidBridge.isAndroidApp()) return true;
    }
  } catch {
    // Ignore bridge invocation errors and check fallback flag.
  }
  return Boolean(window.__IMAGEX_ANDROID_APP__);
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return Boolean(nav.standalone || window.matchMedia?.('(display-mode: standalone)')?.matches);
}

export function isIosStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return !isAndroidEmbeddedApp() && isIosWebKit() && isStandalonePwa();
}

export function isIosInsecureHttp(): boolean {
  if (typeof window === 'undefined') return false;
  return !isAndroidEmbeddedApp() && isIosWebKit() && !window.isSecureContext;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';

  // Support QR payloads that wrap the URL inside text/query parameters.
  const embeddedMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  const candidate = embeddedMatch ? embeddedMatch[0] : trimmed;

  const withProtocol = /^https?:\/\//i.test(candidate) ? candidate : `http://${candidate}`;
  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function isValidServerUrl(raw: string): boolean {
  return Boolean(normalizeServerUrl(raw));
}

export function getApiBaseUrl(): string {
  if (!isAndroidEmbeddedApp()) return '';
  let stored = '';
  try {
    if (window.ImageXAndroidBridge && typeof window.ImageXAndroidBridge.getServerUrl === 'function') {
      stored = window.ImageXAndroidBridge.getServerUrl() || '';
    }
  } catch {
    stored = '';
  }
  if (!stored) {
    try {
      stored = window.localStorage.getItem(ANDROID_SERVER_STORAGE_KEY) || '';
    } catch {
      stored = '';
    }
  }
  return normalizeServerUrl(stored);
}

export function isServerConfigured(): boolean {
  if (!isAndroidEmbeddedApp()) return true;
  return Boolean(getApiBaseUrl());
}

export function setAndroidServerUrl(rawUrl: string): string {
  const normalized = rawUrl.trim() ? normalizeServerUrl(rawUrl) : '';
  let saved = normalized;
  if (typeof window !== 'undefined') {
    try {
      if (window.ImageXAndroidBridge && typeof window.ImageXAndroidBridge.setServerUrl === 'function') {
        saved = normalizeServerUrl(window.ImageXAndroidBridge.setServerUrl(normalized) || '');
      }
    } catch {
      // Fallback to localStorage only.
    }
    try {
      if (saved) {
        window.localStorage.setItem(ANDROID_SERVER_STORAGE_KEY, saved);
      } else {
        window.localStorage.removeItem(ANDROID_SERVER_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
    window.dispatchEvent(
      new CustomEvent(ANDROID_SERVER_CHANGED_EVENT, {
        detail: { serverUrl: saved },
      }),
    );
  }
  return saved;
}

export function getInstalledAndroidWebVersion(fallbackVersion: string): string {
  if (!isAndroidEmbeddedApp()) return fallbackVersion;
  try {
    const v = window.ImageXAndroidBridge?.getInstalledWebVersion?.();
    if (v && v.trim()) return v.trim();
  } catch {
    // Fallback below.
  }
  return fallbackVersion;
}

function extractApiPath(urlStr: string): string | null {
  if (!urlStr) return null;
  if (urlStr.startsWith('/api/') || urlStr === '/api') return urlStr;
  if (urlStr.startsWith(`${ANDROID_ASSET_ORIGIN}/api/`) || urlStr === `${ANDROID_ASSET_ORIGIN}/api`) {
    return urlStr.slice(ANDROID_ASSET_ORIGIN.length);
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    const originApi = `${window.location.origin}/api/`;
    if (urlStr.startsWith(originApi) || urlStr === `${window.location.origin}/api`) {
      return urlStr.slice(window.location.origin.length);
    }
  }
  return null;
}

export function resolveApiUrl(path: string): string {
  if (!path || !isAndroidEmbeddedApp()) return path;
  const apiPath = extractApiPath(path);
  if (!apiPath) return path;
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) return path;
  return `${baseUrl}${apiPath}`;
}

export function getNativeFetch(): typeof window.fetch {
  if (nativeFetchRef) return nativeFetchRef;
  return window.fetch.bind(window);
}

export async function testServerConnection(
  rawUrl: string,
  timeoutMs = 4500,
): Promise<ServerConnectionTestResult> {
  const normalizedUrl = normalizeServerUrl(rawUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      normalizedUrl: '',
      error: 'Invalid server URL',
    };
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await getNativeFetch()(`${normalizedUrl}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        normalizedUrl,
        error: `HTTP ${res.status}`,
      };
    }
    let version: string | undefined;
    try {
      const data = (await res.json()) as { version?: string; status?: string };
      if (data && typeof data.version === 'string') {
        version = data.version;
      }
    } catch {
      // Health endpoint responded 200 without JSON body.
    }
    return {
      ok: true,
      normalizedUrl,
      version,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Connection timed out'
          : err.message
        : 'Network error';
    return {
      ok: false,
      normalizedUrl,
      error: message,
    };
  } finally {
    window.clearTimeout(timer);
  }
}

class InertEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly readyState = 2;
  readonly url: string;
  readonly withCredentials = false;
  onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;

  constructor(url: string) {
    super();
    this.url = url;
  }

  close(): void {
    // Already closed.
  }
}

/**
 * Installs lightweight window.fetch and window.EventSource interceptors ONLY
 * when running inside the embedded Android APK. No-op on Desktop/Web/PWA.
 */
export function installAndroidFetchInterceptor(): void {
  if (typeof window === 'undefined' || interceptorInstalled) return;
  if (!isAndroidEmbeddedApp()) return;

  interceptorInstalled = true;
  nativeFetchRef = window.fetch.bind(window);
  nativeEventSourceRef = window.EventSource;

  // Keep global callback alias compatible if native side calls it directly.
  window.__onImageXQrResult = (rawValue: string) => {
    const normalizedUrl = normalizeServerUrl(rawValue || '');
    window.dispatchEvent(
      new CustomEvent<AndroidQrScanEventDetail>(ANDROID_QR_SCANNED_EVENT, {
        detail: { rawValue: rawValue || '', normalizedUrl },
      }),
    );
  };

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const apiPath = extractApiPath(rawUrl);
    if (!apiPath) {
      return nativeFetchRef!(input, init);
    }

    const baseUrl = getApiBaseUrl();
    if (!baseUrl) {
      return Promise.reject(new ServerNotConfiguredError());
    }

    const targetUrl = `${baseUrl}${apiPath}`;
    if (typeof input === 'string' || input instanceof URL) {
      return nativeFetchRef!(targetUrl, init);
    }
    const cloned = new Request(targetUrl, input);
    return nativeFetchRef!(cloned, init);
  };

  if (nativeEventSourceRef) {
    const OriginalEventSource = nativeEventSourceRef;
    const WrappedEventSource = function (
      this: unknown,
      url: string | URL,
      eventSourceInitDict?: EventSourceInit,
    ) {
      const rawUrl = typeof url === 'string' ? url : url.toString();
      const apiPath = extractApiPath(rawUrl);
      if (!apiPath) {
        return new OriginalEventSource(url, eventSourceInitDict);
      }
      const baseUrl = getApiBaseUrl();
      if (!baseUrl) {
        return new InertEventSource(rawUrl) as unknown as EventSource;
      }
      return new OriginalEventSource(`${baseUrl}${apiPath}`, eventSourceInitDict);
    } as unknown as typeof EventSource;

    Object.defineProperties(WrappedEventSource, {
      CONNECTING: { value: 0 },
      OPEN: { value: 1 },
      CLOSED: { value: 2 },
    });
    WrappedEventSource.prototype = OriginalEventSource.prototype;
    window.EventSource = WrappedEventSource;
  }
}
