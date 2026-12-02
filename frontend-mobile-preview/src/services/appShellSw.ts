/**
 * Standalone App Shell Service Worker registration (Stage S6 / A8).
 *
 * Registers /sw.js independently of Web Push notifications whenever the app runs
 * in a secure context (https:// or localhost), enabling offline PWA reopen for
 * Music Library Lab without altering push notification behavior.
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

export function registerAppShellServiceWorker(): void {
  const { supported } = getAppShellOfflineReadiness();
  if (!supported) return;

  const register = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Never block app boot if SW registration fails
    });
  };

  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}
