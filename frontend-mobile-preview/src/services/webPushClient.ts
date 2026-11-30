export type PushSupportReason =
  | 'supported'
  | 'insecure_http'
  | 'ios_needs_homescreen'
  | 'unsupported_webview';

export interface PushEnvironment {
  isSecureContext: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  userAgent: string;
  isStandalone: boolean;
}

export interface PushCapability {
  supported: boolean;
  reason: PushSupportReason;
  deviceLabel: string;
}

function readBrowserEnvironment(): PushEnvironment {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isSecureContext: false,
      hasServiceWorker: false,
      hasPushManager: false,
      hasNotification: false,
      userAgent: '',
      isStandalone: false,
    };
  }
  const nav = navigator as Navigator & { standalone?: boolean };
  const standaloneMedia =
    typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
  return {
    isSecureContext: Boolean(window.isSecureContext),
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    hasNotification: 'Notification' in window,
    userAgent: navigator.userAgent || '',
    isStandalone: Boolean(nav.standalone || standaloneMedia),
  };
}

function inferDeviceLabel(ua: string, isStandalone: boolean): string {
  if (/iPhone|iPad|iPod/i.test(ua)) return isStandalone ? 'iOS PWA' : 'iOS Safari';
  if (/Android/i.test(ua)) return /Chrome/i.test(ua) ? 'Android Chrome' : 'Android Browser';
  if (/Macintosh|Mac OS X/i.test(ua)) return /Safari/i.test(ua) && !/Chrome/i.test(ua) ? 'macOS Safari' : 'macOS Browser';
  if (/Linux/i.test(ua)) return 'Linux Browser';
  if (/Windows/i.test(ua)) return 'Windows Browser';
  return 'Browser';
}

export function detectPushSupport(env?: PushEnvironment): PushCapability {
  const active = env ?? readBrowserEnvironment();
  const ua = active.userAgent || '';
  const deviceLabel = inferDeviceLabel(ua, active.isStandalone);
  const isIos = /iPhone|iPad|iPod/i.test(ua);

  if (!active.isSecureContext) {
    return { supported: false, reason: 'insecure_http', deviceLabel };
  }
  if (isIos && !active.isStandalone && (!active.hasPushManager || !active.hasNotification)) {
    return { supported: false, reason: 'ios_needs_homescreen', deviceLabel };
  }
  if (!active.hasServiceWorker || !active.hasPushManager || !active.hasNotification) {
    return { supported: false, reason: 'unsupported_webview', deviceLabel };
  }
  return { supported: true, reason: 'supported', deviceLabel };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const cleaned = (base64String || '').trim();
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export async function getCurrentPushEndpoint(): Promise<string | null> {
  const cap = detectPushSupport();
  if (!cap.supported) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration) return null;
    const sub = await registration.pushManager.getSubscription();
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

export async function subscribeToWebPush(): Promise<{ ok: boolean; endpoint?: string; error?: string }> {
  const cap = detectPushSupport();
  if (!cap.supported) {
    return { ok: false, error: cap.reason };
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { ok: false, error: 'permission_denied' };
    }

    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      const keyRes = await fetch('/api/notifications/vapid-public-key', { cache: 'no-store' });
      if (!keyRes.ok) throw new Error(`HTTP ${keyRes.status}`);
      const { publicKey } = (await keyRes.json()) as { publicKey: string };
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }

    const saveRes = await fetch('/api/notifications/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: subscription.toJSON(),
        deviceLabel: cap.deviceLabel,
      }),
    });
    if (!saveRes.ok) throw new Error(`HTTP ${saveRes.status}`);
    return { ok: true, endpoint: subscription.endpoint };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'subscribe_failed' };
  }
}

export async function unsubscribeFromWebPush(): Promise<boolean> {
  const cap = detectPushSupport();
  if (!cap.supported) return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return true;
    const endpoint = subscription.endpoint;
    await subscription.unsubscribe();
    await fetch('/api/notifications/subscriptions', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    });
    return true;
  } catch {
    return false;
  }
}
