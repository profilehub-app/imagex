/**
 * IMAGEX 120Hz Gesture & Physics Kernel
 *
 * Refresh-rate-independent (60Hz / 90Hz / 120Hz / VRR) pure primitives:
 * - Hyperbolic rubber-banding resistance (`rubberBand`)
 * - Sliding-window velocity estimator with pause-reset (`VelocityTracker`)
 * - Substepped semi-implicit Euler spring solver with mid-flight interruption (`SpringController`)
 * - Axis lock, edge-back guard, and nested interactive/scrollable yield checks
 * - Zero React re-renders during drag; respects `disableAllAnimations` & `prefers-reduced-motion`
 */

import { isIosWebKit } from './musicAudioGraph';

export type GestureAxis = 'x' | 'y';

export interface SpringConfig {
  stiffness: number;
  damping: number;
  mass?: number;
  restDelta?: number;
  restVelocity?: number;
}

export const SPRING_PRESETS = {
  sheet: { stiffness: 320, damping: 32, mass: 1, restDelta: 0.5, restVelocity: 0.02 },
  carousel: { stiffness: 300, damping: 30, mass: 1, restDelta: 0.5, restVelocity: 0.02 },
  drawer: { stiffness: 340, damping: 34, mass: 1, restDelta: 0.5, restVelocity: 0.02 },
  pull: { stiffness: 260, damping: 28, mass: 1, restDelta: 0.4, restVelocity: 0.015 },
  bouncy: { stiffness: 360, damping: 24, mass: 1, restDelta: 0.5, restVelocity: 0.02 },
} as const satisfies Record<string, SpringConfig>;

export const EDGE_BACK_GUARD_PX = 24;
export const IOS_EDGE_BACK_GUARD_PX = 28;

export function getEdgeBackGuardPx(): number {
  return isIosWebKit() ? IOS_EDGE_BACK_GUARD_PX : EDGE_BACK_GUARD_PX;
}
export const MAX_VELOCITY_PX_PER_MS = 4.0;
const MAX_FRAME_DT_MS = 32;
const FIXED_SUBSTEP_MS = 4;

/**
 * Checks whether reduced/disabled motion is currently active.
 * Safe in headless/Node environments without DOM.
 */
export function isGlobalMotionDisabled(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof document !== 'undefined' && document.documentElement) {
    const root = document.documentElement;
    if (root.getAttribute('data-music-motion') === 'off') return true;
    if (root.getAttribute('data-disable-animations') === 'true') return true;
  }
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Smooth hyperbolic rubber-band resistance (asymptotically bounded by `dimensionPx`).
 */
export function rubberBand(distancePx: number, dimensionPx: number, coefficient = 0.55): number {
  if (!Number.isFinite(distancePx) || distancePx === 0) return 0;
  const safeDim = Math.max(40, Math.abs(dimensionPx || 0));
  const safeCoeff = Math.max(0.05, coefficient);
  const abs = Math.abs(distancePx);
  const damped = (abs * safeDim * safeCoeff) / (safeDim + safeCoeff * abs);
  return Math.sign(distancePx) * damped;
}

export interface VelocitySample {
  position: number;
  timeMs: number;
}

/**
 * Sliding-window pointer velocity estimator in `px/ms`.
 * Discards stale samples beyond `windowMs`, zeroes velocity if finger paused > `pauseResetMs`,
 * and clamps outliers so glitches never cause violent overshoots.
 */
export class VelocityTracker {
  private samples: VelocitySample[] = [];
  private readonly windowMs: number;
  private readonly pauseResetMs: number;
  private readonly maxSamples: number;

  constructor(windowMs = 100, pauseResetMs = 80, maxSamples = 12) {
    this.windowMs = windowMs;
    this.pauseResetMs = pauseResetMs;
    this.maxSamples = maxSamples;
  }

  reset(): void {
    this.samples.length = 0;
  }

  add(position: number, timeMs: number): void {
    if (!Number.isFinite(position) || !Number.isFinite(timeMs)) return;
    if (this.samples.length > 0 && timeMs < this.samples[this.samples.length - 1].timeMs) {
      // Non-monotonic timestamp: restart window cleanly.
      this.samples.length = 0;
    }
    this.samples.push({ position, timeMs });
    this.prune(timeMs);
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples);
    }
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 1 && this.samples[0].timeMs < cutoff) {
      this.samples.shift();
    }
  }

  /**
   * Computes smoothed velocity (`px/ms`) across the active trailing window.
   */
  getVelocity(releaseTimeMs?: number): number {
    if (this.samples.length < 2) return 0;
    const latest = this.samples[this.samples.length - 1];
    const refTime = typeof releaseTimeMs === 'number' && Number.isFinite(releaseTimeMs)
      ? releaseTimeMs
      : latest.timeMs;

    if (refTime - latest.timeMs > this.pauseResetMs) {
      return 0;
    }

    this.prune(refTime);
    if (this.samples.length < 2) return 0;

    const first = this.samples[0];
    const dt = latest.timeMs - first.timeMs;
    if (dt < 4) return 0;

    const raw = (latest.position - first.position) / dt;
    return Math.max(-MAX_VELOCITY_PX_PER_MS, Math.min(MAX_VELOCITY_PX_PER_MS, raw));
  }
}

/**
 * Pure single-step spring integrator using fixed substeps (<= 4ms) so the exact
 * same physical feel is preserved across 60Hz, 90Hz, 120Hz, 144Hz, and VRR panels.
 */
export function stepSpring(
  position: number,
  velocityPxPerMs: number,
  target: number,
  dtMs: number,
  config: SpringConfig,
): { position: number; velocity: number; settled: boolean } {
  const mass = config.mass ?? 1;
  const restDelta = config.restDelta ?? 0.5;
  const restVelocity = config.restVelocity ?? 0.02;
  const stiffness = config.stiffness;
  const damping = config.damping;

  const clampedDtMs = Math.max(0, Math.min(MAX_FRAME_DT_MS, dtMs));
  if (clampedDtMs === 0) {
    const settled = Math.abs(target - position) <= restDelta && Math.abs(velocityPxPerMs) <= restVelocity;
    return { position, velocity: velocityPxPerMs, settled };
  }

  let x = position;
  let vSec = velocityPxPerMs * 1000; // Convert px/ms -> px/s for standard spring constants.
  let remainingMs = clampedDtMs;

  while (remainingMs > 0) {
    const stepMs = Math.min(FIXED_SUBSTEP_MS, remainingMs);
    const dtSec = stepMs / 1000;
    const displacement = x - target;
    const springForce = -stiffness * displacement;
    const dampingForce = -damping * vSec;
    const accel = (springForce + dampingForce) / mass;
    vSec += accel * dtSec;
    x += vSec * dtSec;
    remainingMs -= stepMs;
  }

  const vMs = vSec / 1000;
  const settled = Math.abs(target - x) <= restDelta && Math.abs(vMs) <= restVelocity;
  if (settled) {
    return { position: target, velocity: 0, settled: true };
  }
  return { position: x, velocity: vMs, settled: false };
}

/**
 * Imperative rAF spring driver supporting instant mid-flight interruption.
 */
export class SpringController {
  private position: number;
  private velocity = 0;
  private target: number;
  private rafId: number | null = null;
  private gen = 0;
  private lastTs = 0;
  private activeConfig: SpringConfig = SPRING_PRESETS.sheet;
  private onUpdate: (value: number) => void;
  private onRest: (() => void) | null = null;
  private isDisabled: () => boolean;

  constructor(
    initialValue: number,
    onUpdate: (value: number) => void,
    isDisabled: () => boolean = isGlobalMotionDisabled,
  ) {
    this.position = initialValue;
    this.target = initialValue;
    this.onUpdate = onUpdate;
    this.isDisabled = isDisabled;
  }

  getValue(): number {
    return this.position;
  }

  getVelocity(): number {
    return this.velocity;
  }

  getTarget(): number {
    return this.target;
  }

  isAnimating(): boolean {
    return this.rafId !== null;
  }

  stop(): void {
    this.gen += 1;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    this.lastTs = 0;
    this.onRest = null;
  }

  /**
   * Immediately updates the value and cancels any in-flight spring (for 1:1 finger tracking).
   */
  set(value: number, velocityPxPerMs = 0): void {
    this.stop();
    this.position = value;
    this.target = value;
    this.velocity = velocityPxPerMs;
    this.onUpdate(value);
  }

  /**
   * Starts (or smoothly retargets mid-flight) a spring animation toward `target`.
   */
  animateTo(
    target: number,
    options?: {
      from?: number;
      velocity?: number;
      config?: SpringConfig;
      onRest?: () => void;
    },
  ): void {
    this.stop();
    if (typeof options?.from === 'number' && Number.isFinite(options.from)) {
      this.position = options.from;
    }
    this.target = target;
    if (typeof options?.velocity === 'number' && Number.isFinite(options.velocity)) {
      this.velocity = Math.max(-MAX_VELOCITY_PX_PER_MS, Math.min(MAX_VELOCITY_PX_PER_MS, options.velocity));
    } else {
      this.velocity = 0;
    }
    this.activeConfig = options?.config ?? SPRING_PRESETS.sheet;
    this.onRest = options?.onRest ?? null;
    const myGen = this.gen;

    if (this.isDisabled() || typeof requestAnimationFrame !== 'function') {
      const done = this.onRest;
      this.position = target;
      this.velocity = 0;
      this.onRest = null;
      this.onUpdate(target);
      if (this.gen === myGen) {
        done?.();
      }
      return;
    }

    const tick = (nowTs: number) => {
      if (this.gen !== myGen || this.rafId === null) return;
      const dtMs = this.lastTs > 0 ? nowTs - this.lastTs : 8.33;
      this.lastTs = nowTs;
      const next = stepSpring(this.position, this.velocity, this.target, dtMs, this.activeConfig);
      this.position = next.position;
      this.velocity = next.velocity;
      this.onUpdate(this.position);

      // Reentrancy guard: if onUpdate called stop() or animateTo(), exit cleanly.
      if (this.gen !== myGen) return;

      if (next.settled) {
        const done = this.onRest;
        this.rafId = null;
        this.lastTs = 0;
        this.onRest = null;
        done?.();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };

    this.lastTs = 0;
    this.rafId = requestAnimationFrame(tick);
  }
}

export function isEdgeBackZone(clientX: number, guardPx = getEdgeBackGuardPx(), viewportWidth?: number): boolean {
  if (clientX < guardPx) return true;
  const width =
    typeof viewportWidth === 'number' && Number.isFinite(viewportWidth)
      ? viewportWidth
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 0;
  if (width > guardPx * 4 && clientX > width - guardPx) return true;
  return false;
}

export function decideDragCommit(input: {
  distancePx: number;
  velocityPxPerMs: number;
  distanceThresholdPx: number;
  flickDistancePx?: number;
  flickVelocityPxPerMs?: number;
}): boolean {
  const flickDist = input.flickDistancePx ?? 28;
  const flickVel = input.flickVelocityPxPerMs ?? 0.45;
  return (
    input.distancePx >= input.distanceThresholdPx ||
    (input.distancePx >= flickDist && input.velocityPxPerMs >= flickVel)
  );
}

/**
 * Checks whether an event originated inside an interactive control, slider, iframe,
 * explicit swipe-ignore region, or scrollable ancestor along the requested axis.
 */
export function shouldYieldToNestedGesture(
  target: EventTarget | null,
  boundary?: Element | null,
  axis?: GestureAxis,
): boolean {
  let current: Element | null =
    target && typeof (target as Element).closest === 'function' ? (target as Element) : null;

  while (current && current !== boundary) {
    const tag = current.tagName?.toUpperCase?.() || '';
    if (tag === 'IFRAME' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') return true;
    if (current.getAttribute('contenteditable') === 'true') return true;
    if (current.getAttribute('role') === 'slider') return true;
    if (
      current.getAttribute('data-swipe-ignore') === 'true' ||
      current.getAttribute('data-no-dest-swipe') === 'true' ||
      current.getAttribute('data-uvp-zoomed') === 'true' ||
      current.hasAttribute('data-player-control') ||
      current.hasAttribute('data-player-scrubber')
    ) {
      return true;
    }

    if (axis === 'x' || axis === undefined) {
      const clientW = (current as HTMLElement).clientWidth || 0;
      const scrollW = (current as HTMLElement).scrollWidth || 0;
      if (scrollW > clientW + 4 && clientW > 0) {
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
          const ox = window.getComputedStyle(current).overflowX;
          if (ox === 'auto' || ox === 'scroll') return true;
        } else {
          return true;
        }
      }
    }

    if (axis === 'y') {
      const el = current as HTMLElement;
      if (el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 0 && el.scrollTop > 1) {
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
          const oy = window.getComputedStyle(current).overflowY;
          if (oy === 'auto' || oy === 'scroll') return true;
        } else {
          return true;
        }
      }
    }

    current = current.parentElement;
  }
  return false;
}
