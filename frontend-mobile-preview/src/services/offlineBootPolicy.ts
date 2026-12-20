export type SafetyConnection = 'checking' | 'ready' | 'unavailable' | 'denied';
export type LocalRoute = 'home' | 'gallery' | 'music-lab';

export const SAFETY_HYDRATION_OFFLINE_GRACE_MS = 2200;
const accessKey = 'imagex_offline_safety_v1';

export function readOfflineAuthorization(): boolean {
  try { return localStorage.getItem(accessKey) === 'allowed'; } catch { return false; }
}

export function isOfflineAuthorizationExplicitlyDenied(): boolean {
  try { return localStorage.getItem(accessKey) === 'denied'; } catch { return false; }
}

export function isOfflineSafeModeLocked(): boolean {
  try { return localStorage.getItem(accessKey) === 'safe-locked'; } catch { return false; }
}

export function rememberOfflineAuthorization(allowed: boolean): void {
  try { localStorage.setItem(accessKey, allowed ? 'allowed' : 'denied'); } catch { /* Storage unavailable. */ }
}

export function rememberOfflineSafeModeLocked(): void {
  try { localStorage.setItem(accessKey, 'safe-locked'); } catch { /* Storage unavailable. */ }
}

export function resolveBootSurface(connection: SafetyConnection, online: boolean, graceElapsed: boolean) {
  if (connection === 'ready') return 'app';
  if (connection === 'denied') return 'denied';
  if (connection === 'unavailable' || !online) return 'offline';
  return graceElapsed ? 'checking-local' : 'waiting';
}

export function getLocalRoute(hash: string): LocalRoute {
  const view = hash.replace(/^#\/?/, '').split('?')[0].toLowerCase();
  if (view === 'music-lab') return 'music-lab';
  if (view === 'gallery' || view === 'album-detail') return 'gallery';
  return 'home';
}
