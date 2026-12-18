/**
 * Native-grade animated scroll-to-top utility modeled on iOS UIScrollView / Apple HIG physics.
 *
 * Motion profile:
 * - Curve: cubic-bezier(0.22, 1, 0.36, 1) — immediate responsive launch with long, silky
 *   asymptotic deceleration into y = 0 (matches iOS / Instagram / X / YouTube / Spotify).
 * - Duration: distance-scaled via clamp(280, 720, 260 + sqrt(distance) * 6.5) ms so short
 *   scrolls feel crisp (~320ms) and deep feeds glide fast without dragging (capped at 720ms).
 * - Interruptible: immediately yields to user touchstart, wheel, container pointerdown, or
 *   scroll keys so the animation never fights the user's finger.
 * - Double-tap safe: deduplicated per scroll container; a second tap while already gliding
 *   to top continues the active curve smoothly without jumping or restarting.
 */

export interface SmoothScrollToTopOptions {
  /** Minimum scrollTop (px) required to trigger scrolling. Default: 4. */
  threshold?: number;
  /** Optional callback fired when the scroll reaches y = 0 (not fired if interrupted). */
  onComplete?: () => void;
}

interface ActiveScrollJob {
  cancel: () => void;
}

const activeJobs = new WeakMap<HTMLElement, ActiveScrollJob>();

const SCROLL_INTERRUPT_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

/**
 * Exact solver for cubic-bezier(x1, y1, x2, y2) at normalized time t in [0, 1].
 * Uses Newton-Raphson with bisection fallback for sub-pixel accuracy across 60/120Hz displays.
 */
function sampleCurve(a: number, b: number, c: number, u: number): number {
  return ((a * u + b) * u + c) * u;
}

function sampleCurveDerivative(a: number, b: number, c: number, u: number): number {
  return (3 * a * u + 2 * b) * u + c;
}

function createCubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;

  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  return (t: number): number => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;

    let u = t;
    for (let i = 0; i < 6; i += 1) {
      const xErr = sampleCurve(ax, bx, cx, u) - t;
      if (Math.abs(xErr) < 1e-6) break;
      const dx = sampleCurveDerivative(ax, bx, cx, u);
      if (Math.abs(dx) < 1e-6) break;
      u -= xErr / dx;
    }

    if (u < 0 || u > 1 || Math.abs(sampleCurve(ax, bx, cx, u) - t) >= 1e-5) {
      let lo = 0;
      let hi = 1;
      u = t;
      for (let i = 0; i < 12; i += 1) {
        const x = sampleCurve(ax, bx, cx, u);
        if (Math.abs(x - t) < 1e-6) break;
        if (t > x) lo = u;
        else hi = u;
        u = (lo + hi) * 0.5;
      }
    }

    return sampleCurve(ay, by, cy, u);
  };
}

// Apple HIG / native mobile deceleration curve: fast initial launch, smooth glide to rest
export const easeOutExpoSoft = createCubicBezier(0.22, 1, 0.36, 1);

export function computeScrollToTopDuration(distancePx: number): number {
  const d = Math.max(0, distancePx);
  return Math.round(Math.min(720, Math.max(280, 260 + Math.sqrt(d) * 6.5)));
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.documentElement.getAttribute('data-disable-animations') === 'true') return true;
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Smoothly animates `container.scrollTop` to 0 using native mobile deceleration physics.
 * Returns `true` if a scroll animation was started or is already in progress, `false` if already at top.
 */
export function smoothScrollToTop(
  container: HTMLElement | null | undefined,
  options: SmoothScrollToTopOptions = {},
): boolean {
  if (!container || typeof window === 'undefined') return false;

  const threshold = options.threshold ?? 4;
  if (activeJobs.has(container)) {
    // Already smoothly gliding to top — ignore redundant rapid taps so we never jump or stutter
    return true;
  }

  const startY = container.scrollTop;
  if (startY <= threshold) {
    return false;
  }

  if (prefersReducedMotion()) {
    container.scrollTop = 0;
    options.onComplete?.();
    return true;
  }

  const duration = computeScrollToTopDuration(startY);
  const startTime = performance.now();
  let rafId = 0;
  let finished = false;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    container.removeEventListener('touchstart', onUserInterrupt);
    container.removeEventListener('wheel', onUserInterrupt);
    container.removeEventListener('pointerdown', onUserInterrupt);
    window.removeEventListener('keydown', onKeyInterrupt);
    activeJobs.delete(container);
  };

  const onUserInterrupt = () => {
    cleanup();
  };

  const onKeyInterrupt = (event: KeyboardEvent) => {
    if (SCROLL_INTERRUPT_KEYS.has(event.key)) {
      cleanup();
    }
  };

  container.addEventListener('touchstart', onUserInterrupt, { passive: true });
  container.addEventListener('wheel', onUserInterrupt, { passive: true });
  container.addEventListener('pointerdown', onUserInterrupt, { passive: true });
  window.addEventListener('keydown', onKeyInterrupt, { passive: true });

  activeJobs.set(container, { cancel: cleanup });

  const step = (now: number) => {
    if (finished) return;
    const elapsed = Math.max(0, now - startTime);
    const t = Math.min(1, elapsed / duration);
    const eased = easeOutExpoSoft(t);
    const nextY = startY * (1 - eased);

    container.scrollTop = t >= 1 || nextY < 0.5 ? 0 : nextY;

    if (t < 1 && container.scrollTop > 0) {
      rafId = window.requestAnimationFrame(step);
    } else {
      container.scrollTop = 0;
      cleanup();
      options.onComplete?.();
    }
  };

  rafId = window.requestAnimationFrame(step);
  return true;
}
