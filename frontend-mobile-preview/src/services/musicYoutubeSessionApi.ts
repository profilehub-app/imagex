/**
 * Typed client for the optional local YouTube session endpoints (/api/music/youtube/session/*).
 * Always routes via resolveApiUrl() and gracefully reports desktop-only unavailability on
 * Android APK, iOS Standalone PWA, and LAN clients without attempting POST /connect.
 */

import { isAndroidEmbeddedApp, isIosStandalonePwa, resolveApiUrl } from './apiBase';

export type YouTubeSessionBackendState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'stale_session'
  | 'unavailable'
  | 'error';

export type UiYouTubeSessionState = YouTubeSessionBackendState | 'loading';

export interface YouTubeSessionStatus {
  state: YouTubeSessionBackendState;
  available: boolean;
  enabled: boolean;
  connected: boolean;
  connecting: boolean;
  can_connect: boolean;
  is_loopback: boolean;
  platform_scope: 'desktop_host' | 'lan_client';
  safe_mode_blocked: boolean;
  browser_available: boolean;
  browser_mode: string | null;
  session_epoch: number;
  cookie_count: number;
  connected_at: string | null;
  stale_reason: string | null;
  error_code: string | null;
  js_runtime: string | null;
  js_runtime_ok: boolean;
  updated_at: string;
  anonymous_default: boolean;
}

const SESSION_BASE = '/api/music/youtube/session';

export function isLocalDesktopLoopbackSurface(): boolean {
  if (isAndroidEmbeddedApp() || isIosStandalonePwa()) return false;
  if (typeof window === 'undefined') return false;
  const host = (window.location.hostname || '').trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function buildDesktopOnlyUnavailableStatus(errorCode = 'desktop_host_required'): YouTubeSessionStatus {
  return {
    state: 'unavailable',
    available: false,
    enabled: true,
    connected: false,
    connecting: false,
    can_connect: false,
    is_loopback: false,
    platform_scope: 'lan_client',
    safe_mode_blocked: errorCode === 'safe_mode_blocked',
    browser_available: false,
    browser_mode: null,
    session_epoch: 0,
    cookie_count: 0,
    connected_at: null,
    stale_reason: null,
    error_code: errorCode,
    js_runtime: null,
    js_runtime_ok: false,
    updated_at: new Date().toISOString(),
    anonymous_default: true,
  };
}

async function sessionFetch(
  suffix: string,
  method: 'GET' | 'POST',
): Promise<YouTubeSessionStatus> {
  if (!isLocalDesktopLoopbackSurface()) {
    return buildDesktopOnlyUnavailableStatus('desktop_host_required');
  }

  const url = resolveApiUrl(`${SESSION_BASE}${suffix}`);
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
  });

  if (response.status === 403 || response.status === 404) {
    let detail = response.status === 404 ? 'desktop_host_required' : 'desktop_host_required';
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed.detail === 'string') detail = parsed.detail;
    } catch {
      // keep default detail
    }
    if (detail === 'safe_mode_blocked' || detail === 'desktop_host_required') {
      return buildDesktopOnlyUnavailableStatus(detail);
    }
    throw new Error(detail);
  }

  if (!response.ok) {
    let detail = `http_${response.status}`;
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed.detail === 'string') detail = parsed.detail;
    } catch {
      // keep status detail
    }
    throw new Error(detail);
  }

  return (await response.json()) as YouTubeSessionStatus;
}

export function fetchYouTubeSessionStatus(): Promise<YouTubeSessionStatus> {
  return sessionFetch('/status', 'GET');
}

export function startYouTubeSessionConnect(): Promise<YouTubeSessionStatus> {
  return sessionFetch('/connect', 'POST');
}

export function cancelYouTubeSessionConnect(): Promise<YouTubeSessionStatus> {
  return sessionFetch('/cancel', 'POST');
}

export function disconnectYouTubeSession(): Promise<YouTubeSessionStatus> {
  return sessionFetch('/disconnect', 'POST');
}
