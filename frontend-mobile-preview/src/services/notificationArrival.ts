/**
 * Decoupled notification arrival event bus + real unoccluded bell visibility detector.
 *
 * Strictly zero store, sound, or haptic imports to avoid circular dependencies.
 * Separate from `BELL_IMPACT_EVENT` (`flyToBell.ts`) so notification chimes are never
 * doubled by `soundEffects.bellImpact`.
 */

export const NOTIFICATION_ARRIVAL_EVENT = 'imagex:notification-arrival';

export type NotificationArrivalTone = 'info' | 'success' | 'warning' | 'error';

export interface NotificationArrivalDetail {
  tone: NotificationArrivalTone;
  silent?: boolean;
  category?: string;
  count: number;
  isPreview?: boolean;
  ts: number;
}

let musicPlaybackStatusGetter: (() => boolean) | null = null;

export function registerMusicPlaybackStatusGetter(getter: (() => boolean) | null): void {
  musicPlaybackStatusGetter = getter;
}

export function isMusicPlaybackActive(): boolean {
  if (!musicPlaybackStatusGetter) return false;
  try {
    return Boolean(musicPlaybackStatusGetter());
  } catch {
    return false;
  }
}

export function dispatchNotificationArrival(detail: NotificationArrivalDetail): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent<NotificationArrivalDetail>(NOTIFICATION_ARRIVAL_EVENT, { detail }));
  } catch {
    // Non-browser test environments may stub window partially.
  }
}

const CLIPPING_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'auto', 'scroll']);

/**
 * Returns the first visible, unclipped, unoccluded `[data-notification-bell="true"]` button.
 * Handles collapsed headers (`TimelineMobileHeader` with `h-0 overflow-hidden`), fullscreen
 * elements, open `<dialog>` modals, and fixed overlays (`z-50`/`z-[999]`/`z-[9999]`).
 */
export function findVisibleNotificationBell(doc?: Document): HTMLElement | null {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) return null;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return null;

  if (targetDoc.fullscreenElement) return null;
  if (typeof targetDoc.querySelector === 'function' && targetDoc.querySelector('dialog[open]')) {
    return null;
  }
  if (typeof targetDoc.querySelectorAll !== 'function') return null;

  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (vw <= 0 || vh <= 0) return null;

  const candidates = targetDoc.querySelectorAll<HTMLElement>('[data-notification-bell="true"]');
  for (const el of candidates) {
    if (typeof el.getBoundingClientRect !== 'function') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 16) continue;
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) continue;

    let hiddenOrClipped = false;
    let cur: HTMLElement | null = el;
    while (cur && cur !== targetDoc.body && cur !== targetDoc.documentElement) {
      if (cur.hidden || cur.getAttribute?.('aria-hidden') === 'true') {
        hiddenOrClipped = true;
        break;
      }
      const style = window.getComputedStyle(cur);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity) === 0 ||
        style.pointerEvents === 'none'
      ) {
        hiddenOrClipped = true;
        break;
      }
      const clips =
        CLIPPING_OVERFLOW_VALUES.has(style.overflow) ||
        CLIPPING_OVERFLOW_VALUES.has(style.overflowX) ||
        CLIPPING_OVERFLOW_VALUES.has(style.overflowY);
      if (clips && cur !== el && typeof cur.getBoundingClientRect === 'function') {
        const curRect = cur.getBoundingClientRect();
        if (curRect.height < 16 || curRect.width < 16) {
          hiddenOrClipped = true;
          break;
        }
      }
      cur = cur.parentElement;
    }
    if (hiddenOrClipped) continue;

    if (typeof targetDoc.elementFromPoint === 'function') {
      const cx = Math.min(vw - 1, Math.max(0, rect.left + rect.width / 2));
      const cy = Math.min(vh - 1, Math.max(0, rect.top + rect.height / 2));
      const hit = targetDoc.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit))) {
        continue;
      }
    }

    return el;
  }

  return null;
}

export function hasVisibleNotificationBell(doc?: Document): boolean {
  return findVisibleNotificationBell(doc) !== null;
}
