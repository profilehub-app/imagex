/**
 * Lightweight overlay back-navigation stack synchronized with Android's BackHandler.
 *
 * When any dismissible overlay (Sidebar, MusicNowPlaying, PhotoLightboxModal, LightboxModal,
 * Watch View) is open, registering its close handler here tells `MainActivity.kt` to invoke
 * `window.__imagexHandleBack()` before falling back to `webView.goBack()`.
 */

type BackEntry = {
  id: symbol;
  handler: () => boolean | void;
};

const stack: BackEntry[] = [];

function notifyAndroidBridge(): void {
  if (typeof window === 'undefined') return;
  const bridge = window.ImageXAndroidBridge;
  if (bridge && typeof bridge.setOverlayBackActive === 'function') {
    try {
      bridge.setOverlayBackActive(stack.length > 0);
    } catch {
      // Older APK without setOverlayBackActive
    }
  }
}

export function handleGlobalOverlayBack(): boolean {
  if (stack.length === 0) return false;
  const snapshot = [...stack];
  for (let i = snapshot.length - 1; i >= 0; i -= 1) {
    const entry = snapshot[i];
    if (!stack.some((item) => item.id === entry.id)) continue;
    try {
      const handled = entry.handler();
      if (handled !== false) {
        return true;
      }
    } catch {
      // Never allow one faulty overlay handler to lock Android Back navigation.
    }
  }
  return false;
}

if (typeof window !== 'undefined') {
  (window as unknown as { __imagexHandleBack?: () => boolean }).__imagexHandleBack =
    handleGlobalOverlayBack;
}

export function registerOverlayBack(handler: () => boolean | void): () => void {
  const id = Symbol('overlay-back');
  stack.push({ id, handler });
  notifyAndroidBridge();
  return () => {
    const idx = stack.findIndex((entry) => entry.id === id);
    if (idx !== -1) {
      stack.splice(idx, 1);
      notifyAndroidBridge();
    }
  };
}
