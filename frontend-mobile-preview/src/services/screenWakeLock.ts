/**
 * Token-based Screen Wake Lock manager for active offline downloads.
 *
 * Keeps `hold(token)`, `release(token)`, and `reacquireIfHeld()` cleanly separated
 * so unlock/visibility bursts never leak refcounts. Silently degrades in insecure
 * contexts, unsupported browsers, or iOS Low Power Mode.
 */

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

const activeTokens = new Set<string>();
let currentSentinel: WakeLockSentinelLike | null = null;
let acquireInFlight: Promise<void> | null = null;

function canUseWakeLock(): boolean {
  if (typeof window === 'undefined' || !window.isSecureContext) return false;
  if (typeof navigator === 'undefined') return false;
  const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
  if (!wl || typeof wl.request !== 'function') return false;
  return true;
}

function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState !== 'hidden';
}

function clearSentinel(target?: WakeLockSentinelLike | null): void {
  if (!target || currentSentinel === target) {
    currentSentinel = null;
  }
}

async function releaseSentinelQuietly(): Promise<void> {
  const sentinel = currentSentinel;
  currentSentinel = null;
  if (!sentinel) return;
  try {
    if (!sentinel.released) {
      await sentinel.release();
    }
  } catch {
    // Ignore already-released or platform errors.
  }
}

export function reacquireIfHeld(): Promise<void> {
  if (activeTokens.size === 0) return Promise.resolve();
  if (!canUseWakeLock() || !isDocumentVisible()) return Promise.resolve();
  if (currentSentinel && !currentSentinel.released) return Promise.resolve();
  if (acquireInFlight) return acquireInFlight;

  const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
  if (!wl) return Promise.resolve();

  const attempt = wl
    .request('screen')
    .then((sentinel) => {
      if (activeTokens.size === 0 || !isDocumentVisible()) {
        void sentinel.release().catch(() => undefined);
        return;
      }
      currentSentinel = sentinel;
      const onRelease = () => clearSentinel(sentinel);
      sentinel.addEventListener?.('release', onRelease, { once: true });
    })
    .catch(() => {
      // Silent degradation (e.g., iOS Low Power Mode / NotAllowedError).
    })
    .finally(() => {
      if (acquireInFlight === attempt) {
        acquireInFlight = null;
      }
    });

  acquireInFlight = attempt;
  return attempt;
}

export function hold(token: string): void {
  const key = (token || '').trim();
  if (!key) return;
  const wasAlreadyHeld = activeTokens.has(key);
  activeTokens.add(key);
  if (!wasAlreadyHeld || !currentSentinel || currentSentinel.released) {
    void reacquireIfHeld();
  }
}

export function release(token: string): void {
  const key = (token || '').trim();
  if (!key) return;
  if (!activeTokens.delete(key)) return;
  if (activeTokens.size === 0) {
    void releaseSentinelQuietly();
  }
}

export function isScreenWakeLockHeld(): boolean {
  return activeTokens.size > 0;
}
