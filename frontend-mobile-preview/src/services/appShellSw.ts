/**
 * Standalone App Shell Service Worker registration (Stage S6 / A8).
 *
 * Registers /sw.js independently of Web Push notifications whenever the app runs
 * in a secure context (https:// or localhost), enabling offline PWA reopen for
 * the local libraries without altering push notification behavior.
 */

export interface AppShellSwReadiness {
  isSecureContext: boolean;
  supported: boolean;
}

export function getAppShellOfflineReadiness(): AppShellSwReadiness {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { isSecureContext: false, supported: false };
  }
  const isSecureContext = Boolean(window.isSecureContext);
  const supported = isSecureContext && 'serviceWorker' in navigator;
  return { isSecureContext, supported };
}

import { isAndroidEmbeddedApp } from './apiBase';

export function registerAppShellServiceWorker(): void {
  // Embedded Android APK serves assets directly from WebViewAssetLoader / OTA storage.
  // Registering a Service Worker there can pin stale bundles across updates.
  if (isAndroidEmbeddedApp()) return;

  const { supported } = getAppShellOfflineReadiness();
  if (!supported) return;

  // External fonts and artwork can keep the load event pending.
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
}
