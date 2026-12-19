/**
 * Zero-re-render 120Hz Pull-to-Refresh Hook & Floating GPU Pill Indicator.
 *
 * - Attaches passive pointer/touch tracking to the real scroll container without mutating
 *   `height` or `VirtualCollection` root layout (prevents `getBoundingClientRect` feedback loops).
 * - Animates purely via `transform: translate3d(...)` and `opacity` through `SpringController`.
 * - Fires haptic `'tick'` when arming (with hysteresis) and `'confirm'` on release.
 * - Supports mid-flight interruption and honors `disableAllAnimations` / `prefers-reduced-motion`.
 */

import React, { useEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  SPRING_PRESETS,
  SpringController,
  isEdgeBackZone,
  isGlobalMotionDisabled,
  rubberBand,
  shouldYieldToNestedGesture,
} from '../../services/motionGestures';
import { triggerHaptic } from '../../services/haptics';

export interface PullToRefreshLabels {
  pull: string;
  release: string;
  refreshing: string;
}

export interface UsePullToRefreshOptions {
  enabled: boolean;
  getScrollContainer: () => HTMLElement | null;
  boundaryRef?: React.RefObject<HTMLElement | null>;
  onRefresh: () => void | Promise<unknown>;
  labels: PullToRefreshLabels;
  thresholdPx?: number;
  maxPullPx?: number;
}

export interface PullToRefreshBindings {
  indicatorRef: React.RefObject<HTMLDivElement>;
  iconRef: React.RefObject<HTMLDivElement>;
  labelRef: React.RefObject<HTMLSpanElement>;
}

const DEFAULT_THRESHOLD_PX = 76;
const HYSTERESIS_PX = 18;
const MAX_PULL_PX = 112;
const RESTING_OFFSET_Y = -56;
const REFRESHING_HOLD_Y = 18;

export function usePullToRefresh({
  enabled,
  getScrollContainer,
  boundaryRef,
  onRefresh,
  labels,
  thresholdPx = DEFAULT_THRESHOLD_PX,
  maxPullPx = MAX_PULL_PX,
}: UsePullToRefreshOptions): PullToRefreshBindings {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const iconRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const getScrollRef = useRef(getScrollContainer);
  getScrollRef.current = getScrollContainer;
  const labelsRef = useRef(labels);
  labelsRef.current = labels;

  useEffect(() => {
    if (!enabled) return;

    const applyVisual = (pullY: number, refreshing: boolean, armed: boolean) => {
      const pill = indicatorRef.current;
      const icon = iconRef.current;
      const label = labelRef.current;
      if (!pill) return;

      const progress = Math.min(1, Math.max(0, pullY / thresholdPx));
      if (pullY <= 0.5 && !refreshing) {
        pill.style.opacity = '0';
        pill.style.transform = `translate3d(-50%, ${RESTING_OFFSET_Y}px, 0) scale(0.92)`;
        pill.style.pointerEvents = 'none';
        pill.dataset.armed = 'false';
        pill.dataset.refreshing = 'false';
        if (icon) {
          icon.classList.remove('animate-spin');
          icon.style.transform = '';
        }
        return;
      }

      const visualY = Math.min(maxPullPx, RESTING_OFFSET_Y + pullY * 1.15);
      const scale = refreshing ? 1 : 0.92 + progress * 0.08;
      pill.style.opacity = String(refreshing ? 1 : Math.min(1, progress * 1.35));
      pill.style.transform = `translate3d(-50%, ${visualY.toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
      pill.dataset.armed = armed ? 'true' : 'false';
      pill.dataset.refreshing = refreshing ? 'true' : 'false';

      if (icon) {
        if (refreshing && !isGlobalMotionDisabled()) {
          icon.classList.add('animate-spin');
          icon.style.transform = '';
        } else {
          icon.classList.remove('animate-spin');
          icon.style.transform = `rotate(${(progress * 270).toFixed(1)}deg)`;
        }
      }
      if (label) {
        const nextText = refreshing
          ? labelsRef.current.refreshing
          : armed
            ? labelsRef.current.release
            : labelsRef.current.pull;
        if (label.textContent !== nextText) {
          label.textContent = nextText;
        }
      }
    };

    let activeTouchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let startScrollTop = 0;
    let tracking = false;
    let axisRejected = false;
    let currentRawPull = 0;
    let armed = false;
    let refreshing = false;
    let disposed = false;
    let finishTimer: number | null = null;
    let safetyTimer: number | null = null;

    const spring = new SpringController(0, (value) => {
      applyVisual(value, refreshing, armed);
    });

    const host = boundaryRef?.current ?? getScrollRef.current();
    if (!host) return;

    let moveAttached = false;
    const detachMove = () => {
      if (!moveAttached) return;
      moveAttached = false;
      host.removeEventListener('touchmove', onTouchMove);
    };
    const attachMove = () => {
      if (moveAttached) return;
      moveAttached = true;
      host.addEventListener('touchmove', onTouchMove, { passive: false });
    };

    const resetVisual = () => {
      detachMove();
      tracking = false;
      activeTouchId = null;
      axisRejected = false;
      currentRawPull = 0;
      armed = false;
      if (!refreshing) {
        spring.animateTo(0, { config: SPRING_PRESETS.pull });
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (refreshing) return;
      if (e.touches.length !== 1) {
        resetVisual();
        return;
      }
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      if (shouldYieldToNestedGesture(e.target, host, 'y')) return;

      const scroller = getScrollRef.current();
      const scrollTop = scroller ? scroller.scrollTop : window.scrollY;
      if (scrollTop > 1) return;

      activeTouchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      startScrollTop = scrollTop;
      tracking = false;
      axisRejected = false;
      currentRawPull = 0;
      armed = false;
      // Dynamically attach non-passive touchmove ONLY when touch starts at scrollTop <= 1.
      attachMove();
      // Mid-flight interruption: freeze spring immediately if user catches it.
      if (spring.isAnimating()) {
        spring.stop();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (activeTouchId === null || refreshing || e.touches.length !== 1) {
        if (activeTouchId !== null && e.touches.length > 1) resetVisual();
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== activeTouchId) return;

      const scroller = getScrollRef.current();
      const liveScrollTop = scroller ? scroller.scrollTop : window.scrollY;
      if (liveScrollTop > 1 || startScrollTop > 1) {
        resetVisual();
        return;
      }

      const dy = t.clientY - startY;
      const dx = t.clientX - startX;

      if (!tracking) {
        if (axisRejected) return;
        // Cancel native iOS rubber-banding early on initial downward pull at top before 8px commit deadzone.
        if (dy > 2 && Math.abs(dx) <= dy && e.cancelable) {
          e.preventDefault();
        }
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (dy <= 0 || Math.abs(dx) * 1.15 >= dy) {
          axisRejected = true;
          detachMove();
          return;
        }
        tracking = true;
      }

      if (dy <= 0) {
        currentRawPull = 0;
        armed = false;
        spring.set(0);
        return;
      }

      if (e.cancelable) {
        e.preventDefault();
      }

      const damped = rubberBand(dy, maxPullPx, 0.58);
      currentRawPull = dy;

      const wasArmed = armed;
      if (!armed && dy >= thresholdPx) {
        armed = true;
        triggerHaptic('tick');
      } else if (armed && dy < thresholdPx - HYSTERESIS_PX) {
        armed = false;
      }

      if (wasArmed !== armed || tracking) {
        spring.set(damped);
      }
    };

    const onTouchEnd = () => {
      detachMove();
      if (activeTouchId === null) return;
      const shouldRefresh = tracking && armed && !refreshing && currentRawPull >= thresholdPx;
      activeTouchId = null;
      tracking = false;
      axisRejected = false;

      if (!shouldRefresh) {
        armed = false;
        currentRawPull = 0;
        spring.animateTo(0, { config: SPRING_PRESETS.pull });
        return;
      }

      refreshing = true;
      armed = false;
      currentRawPull = 0;
      triggerHaptic('confirm');
      spring.animateTo(Math.max(56, REFRESHING_HOLD_Y - RESTING_OFFSET_Y), { config: SPRING_PRESETS.pull });

      const startedAt = performance.now();
      let settled = false;
      const finish = () => {
        if (disposed || settled) return;
        settled = true;
        if (safetyTimer !== null) {
          window.clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        const elapsed = performance.now() - startedAt;
        const minHoldMs = 380;
        const complete = () => {
          finishTimer = null;
          if (disposed) return;
          refreshing = false;
          triggerHaptic('gesture_end');
          spring.animateTo(0, { config: SPRING_PRESETS.pull });
        };
        if (elapsed < minHoldMs) {
          finishTimer = window.setTimeout(complete, minHoldMs - elapsed);
        } else {
          complete();
        }
      };

      // Safety cap so a hung network request never traps the spinner forever.
      safetyTimer = window.setTimeout(finish, 12_000);

      try {
        const result = onRefreshRef.current();
        if (result && typeof (result as Promise<unknown>).finally === 'function') {
          void (result as Promise<unknown>).finally(finish);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    };

    const matchesActiveTouch = (e: TouchEvent) =>
      activeTouchId !== null && Array.from(e.changedTouches).some((item) => item.identifier === activeTouchId);

    const onTouchEndGuarded = (e: TouchEvent) => {
      if (!matchesActiveTouch(e)) return;
      onTouchEnd();
    };

    const onTouchCancel = (e: TouchEvent) => {
      if (!matchesActiveTouch(e)) return;
      resetVisual();
    };

    host.addEventListener('touchstart', onTouchStart, { passive: true });
    host.addEventListener('touchend', onTouchEndGuarded, { passive: true });
    host.addEventListener('touchcancel', onTouchCancel, { passive: true });

    applyVisual(0, false, false);

    return () => {
      disposed = true;
      if (finishTimer !== null) window.clearTimeout(finishTimer);
      if (safetyTimer !== null) window.clearTimeout(safetyTimer);
      spring.stop();
      applyVisual(0, false, false);
      detachMove();
      host.removeEventListener('touchstart', onTouchStart);
      host.removeEventListener('touchend', onTouchEndGuarded);
      host.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [enabled, boundaryRef, maxPullPx, thresholdPx]);

  return { indicatorRef, iconRef, labelRef };
}

export const PullToRefreshPill: React.FC<{
  bindings: PullToRefreshBindings;
  initialLabel: string;
  className?: string;
}> = ({ bindings, initialLabel, className = '' }) => (
  <div
    ref={bindings.indicatorRef}
    aria-hidden="true"
    style={{
      opacity: 0,
      transform: `translate3d(-50%, ${RESTING_OFFSET_Y}px, 0) scale(0.92)`,
      pointerEvents: 'none',
    }}
    className={`fixed top-[calc(var(--safe-top-compact,env(safe-area-inset-top,0px))+10px)] left-1/2 z-40 inline-flex items-center gap-2 rounded-full bg-[var(--tl-surface-elevated,#151e30)]/95 border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] px-3.5 py-2 text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] shadow-xl will-change-transform ${className}`}
  >
    <div ref={bindings.iconRef} className="inline-flex items-center justify-center motion-reduce:!animate-none">
      <RefreshCw size={14} className="text-[var(--tl-accent-text,#38bdf8)]" />
    </div>
    <span ref={bindings.labelRef} className="leading-tight whitespace-nowrap">
      {initialLabel}
    </span>
  </div>
);
