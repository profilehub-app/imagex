/**
 * Standalone App Shell Service Worker registration (Stage S6 / A8).
 *
 * Registers /sw.js independently of Web Push notifications whenever the app runs
 * in a secure context (https:// or localhost), enabling offline PWA reopen for
 * the local libraries without altering push notification behavior.
 *
 * Also exposes a tiny framework-agnostic progress store receiving
 * `IMAGEX_SHELL_CACHE_PROGRESS` messages while the browser downloads the offline shell.
 */

import { isAndroidEmbeddedApp } from './apiBase';

export interface AppShellSwReadiness {
  isSecureContext: boolean;
  supported: boolean;
}

export type AppShellCachePhase = 'idle' | 'caching' | 'ready' | 'error';

export interface AppShellCacheProgress {
  phase: AppShellCachePhase;
  loaded: number;
  total: number;
  dismissed: boolean;
}

const PROGRESS_MESSAGE_TYPE = 'IMAGEX_SHELL_CACHE_PROGRESS';
let progressSnapshot: AppShellCacheProgress = {
  phase: 'idle',
  loaded: 0,
  total: 0,
  dismissed: false,
};
const progressListeners = new Set<() => void>();
let messageListenerAttached = false;
let autoClearTimer: number | null = null;

function emitProgress(): void {
  for (const listener of progressListeners) {
    listener();
  }
}

function clearAutoTimer(): void {
  if (autoClearTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(autoClearTimer);
    autoClearTimer = null;
  }
}

function updateProgress(next: AppShellCacheProgress): void {
  progressSnapshot = next;
  emitProgress();
  clearAutoTimer();
  if (typeof window !== 'undefined' && (next.phase === 'ready' || next.phase === 'error')) {
    const delay = next.phase === 'ready' ? 2800 : 6000;
    autoClearTimer = window.setTimeout(() => {
      progressSnapshot = { phase: 'idle', loaded: 0, total: 0, dismissed: false };
      autoClearTimer = null;
      emitProgress();
    }, delay);
  }
}

export function getAppShellCacheProgressSnapshot(): AppShellCacheProgress {
  return progressSnapshot;
}

export function subscribeAppShellCacheProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function dismissAppShellCacheProgress(): void {
  clearAutoTimer();
  if (progressSnapshot.phase === 'idle' && progressSnapshot.dismissed) return;
  progressSnapshot = { ...progressSnapshot, dismissed: true };
  emitProgress();
}

export function getAppShellOfflineReadiness(): AppShellSwReadiness {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { isSecureContext: false, supported: false };
  }
  const isSecureContext = Boolean(window.isSecureContext);
  const supported = isSecureContext && 'serviceWorker' in navigator;
  return { isSecureContext, supported };
}

export function registerAppShellServiceWorker(): void {
  // Embedded Android APK serves assets directly from WebViewAssetLoader / OTA storage.
  // Registering a Service Worker there can pin stale bundles across updates.
  if (isAndroidEmbeddedApp()) return;

  const { supported } = getAppShellOfflineReadiness();
  if (!supported) return;

  if (!messageListenerAttached) {
    messageListenerAttached = true;
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: string; phase?: AppShellCachePhase; loaded?: number; total?: number } | null;
      if (!data || data.type !== PROGRESS_MESSAGE_TYPE) return;
      const phase = data.phase;
      if (phase !== 'caching' && phase !== 'ready' && phase !== 'error') return;
      const total = typeof data.total === 'number' && Number.isFinite(data.total) ? Math.max(0, data.total) : 0;
      const loaded = typeof data.loaded === 'number' && Number.isFinite(data.loaded)
        ? Math.max(0, Math.min(total || data.loaded, data.loaded))
        : 0;
      updateProgress({
        phase,
        loaded,
        total,
        dismissed: false,
      });
    });
  }

  // External fonts and artwork can keep the load event pending.
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
}
