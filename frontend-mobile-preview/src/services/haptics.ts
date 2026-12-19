/**
 * Unified Haptics Adapter (Android Native Kotlin Bridge + Safe Fallback).
 *
 * - Validates haptic kinds strictly against `'tick' | 'confirm' | 'gesture_end'`.
 * - Honors `settings.hapticsEnabled` (default true).
 * - Applies per-kind cooldown throttling so 120Hz drags crossing a threshold never buzz rapidly.
 * - Feature-detects `window.ImageXAndroidBridge.performHaptic` so OTA bundles stay 100% safe
 *   on older APKs that do not yet expose the Kotlin method.
 */

import { useAppStore } from '../store/useAppStore';

export type HapticKind = 'tick' | 'confirm' | 'gesture_end';

const ALLOWED_KINDS = new Set<HapticKind>(['tick', 'confirm', 'gesture_end']);
const MIN_INTERVAL_MS: Record<HapticKind, number> = {
  tick: 55,
  confirm: 80,
  gesture_end: 65,
};
const FALLBACK_VIBRATE_MS: Record<HapticKind, number> = {
  tick: 8,
  confirm: 16,
  gesture_end: 10,
};

const GLOBAL_MIN_INTERVAL_MS = 25;
let lastGlobalFiredAt = -Infinity;

const lastFiredAt: Record<HapticKind, number> = {
  tick: -Infinity,
  confirm: -Infinity,
  gesture_end: -Infinity,
};

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function isHapticsEnabled(): boolean {
  try {
    const enabled = useAppStore.getState().settings.hapticsEnabled;
    return enabled !== false;
  } catch {
    return true;
  }
}

export function triggerHaptic(kind: HapticKind): void {
  if (!ALLOWED_KINDS.has(kind)) return;
  if (typeof window === 'undefined') return;
  if (!isHapticsEnabled()) return;

  const now = nowMs();
  if (now - lastGlobalFiredAt < GLOBAL_MIN_INTERVAL_MS) return;
  if (now - lastFiredAt[kind] < MIN_INTERVAL_MS[kind]) return;

  // 1. Prefer native Android HapticFeedbackConstants bridge when available.
  const bridge = window.ImageXAndroidBridge;
  if (bridge && typeof bridge.performHaptic === 'function') {
    try {
      bridge.performHaptic(kind);
      lastGlobalFiredAt = now;
      lastFiredAt[kind] = now;
      return;
    } catch {
      // Fall through silently if native bridge call fails.
    }
  }

  // 2. Gentle optional fallback for browsers / older APKs supporting Vibration API.
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(FALLBACK_VIBRATE_MS[kind]);
      lastGlobalFiredAt = now;
      lastFiredAt[kind] = now;
    } catch {
      // Ignore blocked vibrate calls (e.g., before user gesture).
    }
  }
}
