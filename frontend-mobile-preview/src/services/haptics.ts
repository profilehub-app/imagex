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
import { isAndroidEmbeddedApp } from './apiBase';
import { isIosWebKit } from './musicAudioGraph';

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

let iosSwitchLabel: HTMLLabelElement | null = null;

function isIos18OrLater(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (typeof HTMLInputElement === 'undefined' || !('switch' in HTMLInputElement.prototype)) {
    return false;
  }
  const ua = navigator.userAgent || '';
  const osMatch = ua.match(/OS (\d+)_/i);
  if (osMatch) {
    return Number(osMatch[1]) >= 18;
  }
  // iPadOS desktop-mode UA omits `OS <ver>_` and exposes `Version/<major>`.
  const versionMatch = ua.match(/Version\/(\d+)/i);
  if (versionMatch) {
    return Number(versionMatch[1]) >= 18;
  }
  return false;
}

function stopSyntheticEventPropagation(e: Event): void {
  e.stopPropagation();
}

function bindSyntheticIsolation(input: HTMLInputElement, label: HTMLLabelElement): void {
  label.addEventListener('click', stopSyntheticEventPropagation);
  input.addEventListener('click', stopSyntheticEventPropagation);
  input.addEventListener('input', stopSyntheticEventPropagation);
  input.addEventListener('change', stopSyntheticEventPropagation);
}

function triggerIosSwitchHaptic(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  if (!isIos18OrLater()) return false;
  if (!iosSwitchLabel || !iosSwitchLabel.isConnected || !document.getElementById('imagex-ios-haptic-switch')) {
    const existingInput = document.getElementById('imagex-ios-haptic-switch') as HTMLInputElement | null;
    const existingLabel = document.querySelector<HTMLLabelElement>('label[for="imagex-ios-haptic-switch"]');
    if (existingInput && existingLabel) {
      iosSwitchLabel = existingLabel;
    } else {
      existingLabel?.remove();
      existingInput?.remove();
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.id = 'imagex-ios-haptic-switch';
      input.setAttribute('switch', '');
      input.setAttribute('aria-hidden', 'true');
      input.tabIndex = -1;
      input.style.cssText =
        'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;margin:0;padding:0;border:0;';

      const label = document.createElement('label');
      label.htmlFor = input.id;
      label.setAttribute('aria-hidden', 'true');
      label.style.cssText =
        'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;margin:0;padding:0;';

      bindSyntheticIsolation(input, label);
      document.body.appendChild(input);
      document.body.appendChild(label);
      iosSwitchLabel = label;
    }
  }
  iosSwitchLabel.click();
  return true;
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

  // 2. Best-effort iOS 18+ Taptic Engine trigger via hidden `<input type="checkbox" switch>`.
  //    Never runs on Desktop or Android APK; skips navigator.vibrate on WebKit (unsupported).
  if (isIosWebKit() && !isAndroidEmbeddedApp()) {
    try {
      if (triggerIosSwitchHaptic()) {
        lastGlobalFiredAt = now;
        lastFiredAt[kind] = now;
      }
    } catch {
      // Ignore WebKit click/activation restrictions silently.
    }
    return;
  }

  // 3. Gentle optional fallback for browsers / older APKs supporting Vibration API.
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
