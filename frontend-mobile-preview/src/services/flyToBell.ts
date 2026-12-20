/**
 * Compositor-only "Fly-to-Bell" launch animation for offline saves.
 *
 * Spawns a lightweight fixed token at the clicked control, flies it along a smooth
 * quadratic Bezier arc directly into the currently visible Notification Center bell
 * (`[data-notification-bell="true"]`), cleans up the DOM node unconditionally, and
 * emits `BELL_IMPACT_EVENT` so the bell performs a subtle top-pivoted swing/ring pop.
 *
 * Always respects `prefers-reduced-motion: reduce`, `data-disable-animations="true"`,
 * and `data-music-motion="off"` (skipping spatial travel cleanly).
 */

export type FlyToBellKind = 'photo_album' | 'music_collection' | 'video_offline';

export const BELL_IMPACT_EVENT = 'imagex:notification-bell-impact';

import { soundEffects } from './soundEffects';
import { triggerHaptic } from './haptics';
import { useAppStore } from '../store/useAppStore';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';

type FlyOrigin = Element | DOMRect | { x: number; y: number } | null | undefined;

const KIND_STYLES: Record<FlyToBellKind, { color: string; glow: string; svg: string }> = {
  photo_album: {
    color: '#38bdf8',
    glow: 'rgba(56, 189, 248, 0.45)',
    svg: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/></svg>',
  },
  music_collection: {
    color: '#a78bfa',
    glow: 'rgba(167, 139, 250, 0.48)',
    svg: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>',
  },
  video_offline: {
    color: '#22d3ee',
    glow: 'rgba(34, 211, 238, 0.45)',
    svg: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="m10 9 5 3-5 3V9Z"/></svg>',
  },
};

function isMotionDisabled(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
  const root = document.documentElement;
  if (root.getAttribute('data-disable-animations') === 'true') return true;
  if (root.getAttribute('data-music-motion') === 'off') return true;
  return false;
}

function findVisibleBellButton(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const candidates = document.querySelectorAll<HTMLElement>('[data-notification-bell="true"]');
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      continue;
    }
    return el;
  }
  return null;
}

function resolveOriginPoint(origin: FlyOrigin): { x: number; y: number } {
  if (origin && typeof Element !== 'undefined' && origin instanceof Element) {
    const r = origin.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
  }
  if (origin && typeof DOMRect !== 'undefined' && origin instanceof DOMRect) {
    return { x: origin.left + origin.width / 2, y: origin.top + origin.height / 2 };
  }
  if (origin && typeof origin === 'object' && 'left' in origin && 'width' in origin) {
    const r = origin as DOMRect;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  if (origin && typeof origin === 'object' && 'x' in origin && 'y' in origin) {
    const pt = origin as { x: number; y: number };
    if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return { x: pt.x, y: pt.y };
    }
  }
  return {
    x: window.innerWidth * 0.5,
    y: window.innerHeight * 0.52,
  };
}

export function dispatchBellImpact(kind: FlyToBellKind): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(BELL_IMPACT_EVENT, { detail: { kind } }));
  try {
    triggerHaptic('tick');
    // Golden rule (AGENTS.md §5): auto-silence UI sounds while music is playing.
    const musicStatus = useMusicPlayerStore.getState().status;
    const isMusicPlaying =
      musicStatus === 'playing' || musicStatus === 'buffering' || musicStatus === 'resolving';
    const soundEnabled = useAppStore.getState().settings?.soundEnabled !== false;
    if (!isMusicPlaying && soundEnabled) {
      soundEffects.bellImpact(true);
    }
  } catch {
    // Feedback audio/haptics must never disrupt offline saving.
  }
}

export function launchFlyToBell(origin: FlyOrigin, kind: FlyToBellKind): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (isMotionDisabled()) return false;

  const bell = findVisibleBellButton();
  if (!bell) return false;

  const start = resolveOriginPoint(origin);
  const bellRect = bell.getBoundingClientRect();
  const end = {
    x: bellRect.left + bellRect.width / 2,
    y: bellRect.top + bellRect.height / 2,
  };

  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  if (distance < 12) {
    dispatchBellImpact(kind);
    return true;
  }

  const durationMs = Math.round(Math.max(460, Math.min(640, 380 + distance * 0.24)));
  const tokenSize = 30;
  const half = tokenSize / 2;

  // Lift the Bezier control point smoothly above the straight chord so the launch arcs gracefully.
  const arcLift = Math.min(115, Math.max(44, distance * 0.22));
  const controlX = start.x + (end.x - start.x) * 0.36;
  const controlY = Math.min(start.y, end.y) - arcLift;

  const cfg = KIND_STYLES[kind];
  const token = document.createElement('div');
  token.className = 'imagex-fly-token';
  token.setAttribute('aria-hidden', 'true');
  token.setAttribute('data-fly-kind', kind);
  token.style.cssText = [
    'position:fixed',
    'left:0',
    'top:0',
    `width:${tokenSize}px`,
    `height:${tokenSize}px`,
    'border-radius:9999px',
    'display:inline-flex',
    'align-items:center',
    'justify-content:center',
    'pointer-events:none',
    'z-index:9999',
    `color:${cfg.color}`,
    'background:rgba(15, 23, 42, 0.92)',
    `border:1.5px solid ${cfg.color}`,
    `box-shadow:0 8px 20px -4px rgba(0,0,0,0.45), 0 0 16px -2px ${cfg.glow}`,
    'will-change:transform,opacity',
    `transform:translate3d(${(start.x - half).toFixed(1)}px, ${(start.y - half).toFixed(1)}px, 0) scale(0.7)`,
    'opacity:0',
  ].join(';');
  token.innerHTML = cfg.svg;
  document.body.appendChild(token);

  const steps = 12;
  const keyframes: Keyframe[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const inv = 1 - t;
    const x = inv * inv * start.x + 2 * inv * t * controlX + t * t * end.x;
    const y = inv * inv * start.y + 2 * inv * t * controlY + t * t * end.y;
    const scale =
      t < 0.14
        ? 0.7 + (t / 0.14) * 0.44
        : 1.14 - ((t - 0.14) / 0.86) * 0.68;
    const tilt =
      t < 0.25
        ? -10 + (t / 0.25) * 10
        : t < 0.75
          ? ((t - 0.25) / 0.5) * 14
          : 14 * (1 - (t - 0.75) / 0.25);
    const opacity =
      t < 0.12
        ? t / 0.12
        : t > 0.84
          ? Math.max(0.15, 1 - ((t - 0.84) / 0.16) * 0.85)
          : 1;
    keyframes.push({
      offset: t,
      transform: `translate3d(${(x - half).toFixed(1)}px, ${(y - half).toFixed(1)}px, 0) scale(${scale.toFixed(3)}) rotate(${tilt.toFixed(1)}deg)`,
      opacity: Number(opacity.toFixed(3)),
    });
  }

  let cleaned = false;
  let impacted = false;
  const triggerImpact = () => {
    if (impacted) return;
    impacted = true;
    dispatchBellImpact(kind);
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    token.remove();
  };

  if (typeof token.animate !== 'function') {
    cleanup();
    triggerImpact();
    return true;
  }

  const impactTimer = window.setTimeout(triggerImpact, Math.round(durationMs * 0.88));
  const fallbackTimer = window.setTimeout(() => {
    window.clearTimeout(impactTimer);
    triggerImpact();
    cleanup();
  }, durationMs + 180);

  const anim = token.animate(keyframes, {
    duration: durationMs,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    fill: 'forwards',
  });
  anim.finished
    .then(() => {
      window.clearTimeout(impactTimer);
      window.clearTimeout(fallbackTimer);
      triggerImpact();
      cleanup();
    })
    .catch(() => {
      window.clearTimeout(impactTimer);
      window.clearTimeout(fallbackTimer);
      cleanup();
    });

  return true;
}
