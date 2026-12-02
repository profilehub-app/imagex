/**
 * Offline Music-Only Boot Policy (Stage S6 / A8).
 *
 * When the PC backend is unreachable (offline or timed out) and Safe Mode cannot
 * hydrate from /api/content-safety/status, App.tsx MUST NOT spin forever and MUST
 * NOT unlock any protected ImageX views (Gallery, Videos, Shorts, Timeline, Profile Hub,
 * Settings). It renders ONLY the isolated local Music Lab view backed by IndexedDB.
 */

export interface OfflineBootContext {
  safetyHydrated: boolean;
  isOnline: boolean;
  safetyTimeoutElapsed: boolean;
}

export const SAFETY_HYDRATION_OFFLINE_GRACE_MS = 2200;

export function shouldEnterOfflineMusicOnlyShell(ctx: OfflineBootContext): boolean {
  if (ctx.safetyHydrated) return false;
  return !ctx.isOnline || ctx.safetyTimeoutElapsed;
}
