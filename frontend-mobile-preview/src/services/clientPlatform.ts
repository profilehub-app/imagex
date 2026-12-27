/**
 * Single Source of Truth for deterministic client platform detection (INV-029).
 *
 * Strictly separates `clientPlatform` (the device/runtime currently rendering the UI)
 * from `serverHost` (the OS/capabilities of the backend server).
 *
 * Supports all 6+ environments:
 * - Windows Desktop App (PyWebView / WebView2)
 * - Linux Desktop App (PyWebView)
 * - macOS Desktop App (PyWebView)
 * - Desktop Browser (loopback vs remote)
 * - Android Native APK (WebViewAssetLoader + JS bridges)
 * - Android Web / PWA
 * - iOS / iPadOS 13+ Safari (browser tab) & Home Screen PWA
 */

import { useEffect, useState } from 'react';

export type ClientPlatformId =
  | 'windows_desktop_app'
  | 'linux_desktop_app'
  | 'macos_desktop_app'
  | 'android_apk'
  | 'android_pwa'
  | 'android_web'
  | 'ios_pwa'
  | 'ios_safari'
  | 'desktop_browser';

export type OsFamily = 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'unknown';

export type BrowserFamily =
  | 'chrome'
  | 'edge'
  | 'firefox'
  | 'safari'
  | 'webview2'
  | 'android_webview'
  | 'unknown';

export type NetworkContext =
  | 'loopback'
  | 'apk_origin'
  | 'tailscale'
  | 'lan_http'
  | 'remote_https';

export interface ImageXHostGlobal {
  platform: 'desktop';
  os: 'windows' | 'linux' | 'macos';
  windowRole: 'main' | 'overlay';
  hostVersion?: string;
  source?: 'pywebview_inject' | 'url_query' | 'session_storage' | 'pywebview_fallback';
}

export interface ClientPlatformInfo {
  id: ClientPlatformId;
  os: OsFamily;
  browserFamily: BrowserFamily;
  isDesktopApp: boolean;
  isMobile: boolean;
  isTouchPrimary: boolean;
  isAndroidApk: boolean;
  isIos: boolean;
  isStandalonePwa: boolean;
  isSecureContext: boolean;
  desktopWindowRole: 'main' | 'overlay' | null;
  networkContext: NetworkContext;
  hasAndroidNotifBridge: boolean;
}

export interface ClientPlatformProbeEnv {
  hostGlobal?: ImageXHostGlobal | null;
  sessionHost?: ImageXHostGlobal | null;
  inMemoryHost?: ImageXHostGlobal | null;
  hasPyWebViewApi?: boolean;
  href?: string;
  origin?: string;
  protocol?: string;
  hostname?: string;
  hash?: string;
  userAgent?: string;
  userAgentDataPlatform?: string;
  maxTouchPoints?: number;
  navigatorStandalone?: boolean;
  displayModeStandalone?: boolean;
  pointerCoarse?: boolean;
  isSecureContext?: boolean;
  androidBridgeIsApp?: boolean;
  androidAppFlag?: boolean;
  hasAndroidNotifBridge?: boolean;
}

declare global {
  interface Window {
    __IMAGEX_HOST__?: ImageXHostGlobal;
    pywebview?: {
      api?: Record<string, unknown>;
    };
  }
}

export const DESKTOP_HOST_SESSION_KEY = 'imagex_desktop_host';
export const ANDROID_ASSET_ORIGIN = 'https://appassets.androidplatform.net';

let inMemoryHostCache: ImageXHostGlobal | null = null;
let didAttemptUrlCleanup = false;

function normalizeDesktopOs(raw: unknown): 'windows' | 'linux' | 'macos' | null {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'windows' || val === 'win32' || val === 'win') return 'windows';
  if (val === 'linux') return 'linux';
  if (val === 'macos' || val === 'darwin' || val === 'mac') return 'macos';
  return null;
}

function normalizeWindowRole(raw: unknown): 'main' | 'overlay' {
  return String(raw ?? '').trim().toLowerCase() === 'overlay' ? 'overlay' : 'main';
}

function normalizeHostRecord(raw: unknown, fallbackSource?: ImageXHostGlobal['source']): ImageXHostGlobal | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.platform !== 'desktop') return null;
  const os = normalizeDesktopOs(obj.os);
  if (!os) return null;
  return {
    platform: 'desktop',
    os,
    windowRole: normalizeWindowRole(obj.windowRole),
    hostVersion: typeof obj.hostVersion === 'string' && obj.hostVersion.trim() ? obj.hostVersion.trim() : undefined,
    source:
      obj.source === 'pywebview_inject' ||
      obj.source === 'url_query' ||
      obj.source === 'session_storage' ||
      obj.source === 'pywebview_fallback'
        ? obj.source
        : fallbackSource,
  };
}

function safeGetSessionHost(): ImageXHostGlobal | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(DESKTOP_HOST_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return normalizeHostRecord(parsed, 'session_storage');
  } catch {
    return null;
  }
}

function safeSetSessionHost(host: ImageXHostGlobal): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(DESKTOP_HOST_SESSION_KEY, JSON.stringify(host));
  } catch {
    // Private browsing or restricted storage: rely on inMemoryHostCache.
  }
}

function parseDesktopHostFromHref(href: string): ImageXHostGlobal | null {
  if (!href) return null;
  try {
    const parsed = new URL(href);
    const desktopParam = parsed.searchParams.get('imagex_desktop');
    if (!desktopParam) return null;
    const os = normalizeDesktopOs(desktopParam);
    if (!os) return null;
    const roleParam = parsed.searchParams.get('imagex_role');
    const inferredRole: 'main' | 'overlay' =
      roleParam !== null
        ? normalizeWindowRole(roleParam)
        : parsed.hash.startsWith('#/overlay-notifications')
          ? 'overlay'
          : 'main';
    return {
      platform: 'desktop',
      os,
      windowRole: inferredRole,
      source: 'url_query',
    };
  } catch {
    return null;
  }
}

/**
 * Strips only `imagex_desktop` and `imagex_role` from the URL bar after persisting
 * them to `inMemoryHostCache` and `sessionStorage`.
 * Preserves all other query params (including `?role=`) and never mutates history on
 * the dedicated `#/overlay-notifications` window.
 */
export function stripDesktopParamsFromUrl(): void {
  if (typeof window === 'undefined' || !window.location?.href || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    if (url.hash.startsWith('#/overlay-notifications')) return;
    const hasDesktop = url.searchParams.has('imagex_desktop');
    const hasRole = url.searchParams.has('imagex_role');
    if (!hasDesktop && !hasRole) return;
    url.searchParams.delete('imagex_desktop');
    url.searchParams.delete('imagex_role');
    const search = url.searchParams.toString();
    const nextUrl = `${url.pathname}${search ? `?${search}` : ''}${url.hash}`;
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

/**
 * Checks if an IPv4 hostname is inside Tailscale's CGNAT range 100.64.0.0/10
 * (100.64.0.0 .. 100.127.255.255).
 */
export function isTailscaleCgnatIp(hostname: string): boolean {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '');
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 100 && b >= 64 && b <= 127;
}

function isPrivateLanHost(hostname: string): boolean {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return true;
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function resolveNetworkContext(
  origin: string,
  protocol: string,
  hostname: string,
): NetworkContext {
  const normOrigin = String(origin || '').trim().toLowerCase();
  const normProto = String(protocol || '').trim().toLowerCase();
  const normHost = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');

  if (!normOrigin && !normProto && !normHost) return 'loopback';
  if (normOrigin === ANDROID_ASSET_ORIGIN) return 'apk_origin';
  if (normHost === 'localhost' || normHost === '127.0.0.1' || normHost === '::1') return 'loopback';
  if (normHost.endsWith('.ts.net') || isTailscaleCgnatIp(normHost)) return 'tailscale';
  if (normProto === 'https:') return 'remote_https';
  if (normProto === 'http:' && isPrivateLanHost(normHost)) return 'lan_http';
  return normProto === 'https:' ? 'remote_https' : 'lan_http';
}

function inferOsFromUa(ua: string, uaPlatform?: string): OsFamily {
  const p = String(uaPlatform || '').toLowerCase();
  if (p.includes('win')) return 'windows';
  if (p.includes('mac')) return 'macos';
  if (p.includes('linux')) return 'linux';
  if (p.includes('android')) return 'android';
  if (p.includes('ios')) return 'ios';

  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows|Win32|Win64/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macos';
  if (/Linux|X11/i.test(ua)) return 'linux';
  return 'unknown';
}

function inferBrowserFamily(
  ua: string,
  opts: { isDesktopApp: boolean; desktopOs: OsFamily; isAndroidApk: boolean },
): BrowserFamily {
  if (opts.isDesktopApp && opts.desktopOs === 'windows') return 'webview2';
  if (opts.isAndroidApk || /;\s*wv\)/i.test(ua)) return 'android_webview';
  if (/Edg\/|EdgA\/|EdgiOS\//i.test(ua)) return 'edge';
  if (/Firefox\/|FxiOS\//i.test(ua)) return 'firefox';
  if (/Chrome\/|CriOS\//i.test(ua) && !/OPR\/|Opera/i.test(ua)) return 'chrome';
  if (/Safari\//i.test(ua) && !/Chrome\/|CriOS\/|Edg\/|EdgA\/|EdgiOS\/|OPR\/|Opera/i.test(ua)) {
    return 'safari';
  }
  return 'unknown';
}

export function resolveClientPlatform(env: ClientPlatformProbeEnv): ClientPlatformInfo {
  const ua = String(env.userAgent || '');
  const maxTouchPoints = Number(env.maxTouchPoints || 0);
  const pointerCoarse = Boolean(env.pointerCoarse);
  const isStandalone = Boolean(env.navigatorStandalone || env.displayModeStandalone);
  const isSecureContext = Boolean(env.isSecureContext);
  const hasAndroidNotifBridge = Boolean(env.hasAndroidNotifBridge);

  const origin = String(env.origin || '');
  const protocol = String(env.protocol || '');
  const hostname = String(env.hostname || '');
  const networkContext = resolveNetworkContext(origin, protocol, hostname);

  // 1. Deterministic Desktop Host (highest priority)
  const queryHost = parseDesktopHostFromHref(String(env.href || ''));
  let desktopHost: ImageXHostGlobal | null =
    normalizeHostRecord(env.hostGlobal, 'pywebview_inject') ||
    queryHost ||
    normalizeHostRecord(env.inMemoryHost) ||
    normalizeHostRecord(env.sessionHost, 'session_storage');

  if (!desktopHost && env.hasPyWebViewApi) {
    const inferred = inferOsFromUa(ua, env.userAgentDataPlatform);
    const desktopOs: 'windows' | 'linux' | 'macos' =
      inferred === 'linux' ? 'linux' : inferred === 'macos' ? 'macos' : 'windows';
    const hashStr = String(env.hash || '');
    desktopHost = {
      platform: 'desktop',
      os: desktopOs,
      windowRole: hashStr.startsWith('#/overlay-notifications') ? 'overlay' : 'main',
      source: 'pywebview_fallback',
    };
  }

  if (desktopHost) {
    const id: ClientPlatformId =
      desktopHost.os === 'linux'
        ? 'linux_desktop_app'
        : desktopHost.os === 'macos'
          ? 'macos_desktop_app'
          : 'windows_desktop_app';
    return {
      id,
      os: desktopHost.os,
      browserFamily: inferBrowserFamily(ua, {
        isDesktopApp: true,
        desktopOs: desktopHost.os,
        isAndroidApk: false,
      }),
      isDesktopApp: true,
      isMobile: false,
      isTouchPrimary: false,
      isAndroidApk: false,
      isIos: false,
      isStandalonePwa: false,
      isSecureContext,
      desktopWindowRole: desktopHost.windowRole,
      networkContext,
      hasAndroidNotifBridge: false,
    };
  }

  // 2. Android Native APK
  const isAndroidApk = Boolean(
    env.androidBridgeIsApp ||
      env.androidAppFlag ||
      hasAndroidNotifBridge ||
      origin.toLowerCase() === ANDROID_ASSET_ORIGIN,
  );
  if (isAndroidApk) {
    return {
      id: 'android_apk',
      os: 'android',
      browserFamily: 'android_webview',
      isDesktopApp: false,
      isMobile: true,
      isTouchPrimary: true,
      isAndroidApk: true,
      isIos: false,
      isStandalonePwa: true,
      isSecureContext,
      desktopWindowRole: null,
      networkContext,
      hasAndroidNotifBridge,
    };
  }

  // 3. iOS / iPadOS 13+
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  if (isIos) {
    return {
      id: isStandalone ? 'ios_pwa' : 'ios_safari',
      os: 'ios',
      browserFamily: inferBrowserFamily(ua, {
        isDesktopApp: false,
        desktopOs: 'ios',
        isAndroidApk: false,
      }),
      isDesktopApp: false,
      isMobile: true,
      isTouchPrimary: true,
      isAndroidApk: false,
      isIos: true,
      isStandalonePwa: isStandalone,
      isSecureContext,
      desktopWindowRole: null,
      networkContext,
      hasAndroidNotifBridge: false,
    };
  }

  // 4. Android Web / PWA
  if (/Android/i.test(ua)) {
    return {
      id: isStandalone ? 'android_pwa' : 'android_web',
      os: 'android',
      browserFamily: inferBrowserFamily(ua, {
        isDesktopApp: false,
        desktopOs: 'android',
        isAndroidApk: false,
      }),
      isDesktopApp: false,
      isMobile: true,
      isTouchPrimary: true,
      isAndroidApk: false,
      isIos: false,
      isStandalonePwa: isStandalone,
      isSecureContext,
      desktopWindowRole: null,
      networkContext,
      hasAndroidNotifBridge: false,
    };
  }

  // 5. Fallback: Desktop Browser
  const os = inferOsFromUa(ua, env.userAgentDataPlatform);
  return {
    id: 'desktop_browser',
    os,
    browserFamily: inferBrowserFamily(ua, {
      isDesktopApp: false,
      desktopOs: os,
      isAndroidApk: false,
    }),
    isDesktopApp: false,
    isMobile: false,
    isTouchPrimary: pointerCoarse,
    isAndroidApk: false,
    isIos: false,
    isStandalonePwa: isStandalone,
    isSecureContext,
    desktopWindowRole: null,
    networkContext,
    hasAndroidNotifBridge: false,
  };
}

function readLiveProbeEnv(): ClientPlatformProbeEnv {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {};
  }

  const hostGlobal = normalizeHostRecord(window.__IMAGEX_HOST__, 'pywebview_inject');
  const queryHost = parseDesktopHostFromHref(window.location?.href || '');
  const sessionHost = safeGetSessionHost();

  const resolvedHost = hostGlobal || queryHost || inMemoryHostCache || sessionHost;
  if (resolvedHost) {
    inMemoryHostCache = resolvedHost;
    safeSetSessionHost(resolvedHost);
  }

  let androidBridgeIsApp = false;
  try {
    if (window.ImageXAndroidBridge && typeof window.ImageXAndroidBridge.isAndroidApp === 'function') {
      androidBridgeIsApp = Boolean(window.ImageXAndroidBridge.isAndroidApp());
    }
  } catch {
    androidBridgeIsApp = false;
  }

  const nav = navigator as Navigator & {
    standalone?: boolean;
    userAgentData?: { platform?: string };
  };

  let displayModeStandalone = false;
  let pointerCoarse = false;
  try {
    if (typeof window.matchMedia === 'function') {
      displayModeStandalone = Boolean(
        window.matchMedia('(display-mode: standalone)').matches ||
          window.matchMedia('(display-mode: fullscreen)').matches ||
          window.matchMedia('(display-mode: minimal-ui)').matches,
      );
      pointerCoarse = Boolean(window.matchMedia('(pointer: coarse)').matches);
    }
  } catch {
    // Ignore matchMedia errors.
  }

  return {
    hostGlobal,
    sessionHost,
    inMemoryHost: inMemoryHostCache,
    hasPyWebViewApi: Boolean(window.pywebview?.api),
    href: window.location?.href || '',
    origin: window.location?.origin || '',
    protocol: window.location?.protocol || '',
    hostname: window.location?.hostname || '',
    hash: window.location?.hash || '',
    userAgent: navigator.userAgent || '',
    userAgentDataPlatform: nav.userAgentData?.platform || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    navigatorStandalone: Boolean(nav.standalone),
    displayModeStandalone,
    pointerCoarse,
    isSecureContext: Boolean(window.isSecureContext),
    androidBridgeIsApp,
    androidAppFlag: Boolean(window.__IMAGEX_ANDROID_APP__),
    hasAndroidNotifBridge: Boolean(window.ImageXAndroidNotifications),
  };
}

export function getClientPlatform(): ClientPlatformInfo {
  const env = readLiveProbeEnv();
  const info = resolveClientPlatform(env);
  if (!didAttemptUrlCleanup && info.isDesktopApp && env.href) {
    didAttemptUrlCleanup = true;
    stripDesktopParamsFromUrl();
  }
  return info;
}

export function arePlatformInfosEqual(a: ClientPlatformInfo, b: ClientPlatformInfo): boolean {
  return (
    a.id === b.id &&
    a.os === b.os &&
    a.browserFamily === b.browserFamily &&
    a.isDesktopApp === b.isDesktopApp &&
    a.isMobile === b.isMobile &&
    a.isTouchPrimary === b.isTouchPrimary &&
    a.isAndroidApk === b.isAndroidApk &&
    a.isIos === b.isIos &&
    a.isStandalonePwa === b.isStandalonePwa &&
    a.isSecureContext === b.isSecureContext &&
    a.desktopWindowRole === b.desktopWindowRole &&
    a.networkContext === b.networkContext &&
    a.hasAndroidNotifBridge === b.hasAndroidNotifBridge
  );
}

/**
 * Reactive React hook returning the current `ClientPlatformInfo`.
 * Listens for `imagex:host-ready`, `pywebviewready`, pointer coarse changes,
 * and standalone PWA display-mode transitions.
 */
export function useClientPlatform(): ClientPlatformInfo {
  const [info, setInfo] = useState<ClientPlatformInfo>(() => getClientPlatform());

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const refresh = () => {
      const next = getClientPlatform();
      setInfo((prev) => (arePlatformInfosEqual(prev, next) ? prev : next));
    };

    window.addEventListener('imagex:host-ready', refresh);
    window.addEventListener('pywebviewready', refresh);

    const mediaQueries: MediaQueryList[] = [];
    if (typeof window.matchMedia === 'function') {
      for (const query of ['(pointer: coarse)', '(display-mode: standalone)']) {
        try {
          const mql = window.matchMedia(query);
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', refresh);
            mediaQueries.push(mql);
          } else if (typeof (mql as MediaQueryList & { addListener?: (fn: () => void) => void }).addListener === 'function') {
            (mql as MediaQueryList & { addListener: (fn: () => void) => void }).addListener(refresh);
            mediaQueries.push(mql);
          }
        } catch {
          // Ignore unsupported media queries.
        }
      }
    }

    // Re-sync once on mount in case host-ready fired between initial render and effect.
    refresh();

    return () => {
      window.removeEventListener('imagex:host-ready', refresh);
      window.removeEventListener('pywebviewready', refresh);
      for (const mql of mediaQueries) {
        try {
          if (typeof mql.removeEventListener === 'function') {
            mql.removeEventListener('change', refresh);
          } else if (typeof (mql as MediaQueryList & { removeListener?: (fn: () => void) => void }).removeListener === 'function') {
            (mql as MediaQueryList & { removeListener: (fn: () => void) => void }).removeListener(refresh);
          }
        } catch {
          // Ignore cleanup errors.
        }
      }
    };
  }, []);

  return info;
}

/**
 * Helper: true when the client is mobile or a remote desktop browser (not loopback, not desktop app),
 * meaning PC-host controls should be tucked inside "Advanced: PC Server".
 */
export function shouldCollapsePcServerControls(platform: ClientPlatformInfo): boolean {
  return (
    platform.isMobile ||
    (platform.id === 'desktop_browser' && platform.networkContext !== 'loopback')
  );
}

/**
 * Helper: true when keyboard shortcuts UI should be hidden (touch-primary or mobile).
 */
export function shouldHideKeyboardShortcuts(platform: ClientPlatformInfo): boolean {
  return platform.isMobile || platform.isTouchPrimary;
}

/**
 * Synchronous, defensive wrappers around Android `@JavascriptInterface` (`ImageXAndroidNotifications`).
 * Never uses `await` and swallows bridge errors if WebView is tearing down.
 */
export function hasAndroidNativeNotificationPermission(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const bridge = window.ImageXAndroidNotifications;
    if (bridge && typeof bridge.hasPermission === 'function') {
      return Boolean(bridge.hasPermission());
    }
  } catch {
    return false;
  }
  return false;
}

export function requestAndroidNativeNotificationPermission(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const bridge = window.ImageXAndroidNotifications;
    if (bridge && typeof bridge.requestPermission === 'function') {
      bridge.requestPermission();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function showAndroidNativeNotification(
  title: string,
  body: string,
  category = 'local',
  tag = 'imagex-local',
  targetUrl = '/#/',
): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const bridge = window.ImageXAndroidNotifications;
    if (bridge && typeof bridge.showNotification === 'function') {
      const result = bridge.showNotification(title, body, category, tag, targetUrl);
      return result === undefined ? true : Boolean(result);
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Test-only helper to reset module-level caches between unit tests.
 */
export function _resetClientPlatformCacheForTests(): void {
  inMemoryHostCache = null;
  didAttemptUrlCleanup = false;
}
