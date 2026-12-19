/**
 * Zero-re-render 120Hz Pinch-to-Zoom & Pan Hook (Photos, GIFs, and live Videos).
 *
 * - Supports 2-finger pinch zoom (1x..4x, rubber-banded 0.85x..4.8x while pinching).
 * - Single-finger pan ONLY when zoomed (> 1.02x), clamped to element bounds.
 * - Optional double-tap toggle (1x <-> 2.2x) with spring settle + haptic tick.
 * - Exposes `getScale()` so outer swipe/dismiss gestures cleanly yield while zoomed.
 * - Never writes React state during touchmove (pure GPU `translate3d` + `scale`).
 */

import React, { useEffect, useMemo, useRef } from 'react';
import { SPRING_PRESETS, SpringController } from '../../services/motionGestures';
import { triggerHaptic } from '../../services/haptics';

export interface UsePinchZoomOptions {
  enabled?: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  targetRef: React.RefObject<HTMLElement | null>;
  minScale?: number;
  maxScale?: number;
  doubleTapScale?: number;
  enableDoubleTap?: boolean;
  resetKey?: string | number | null;
  onScaleChange?: (scale: number) => void;
}

export interface PinchZoomHandle {
  getScale: () => number;
  isInteracting: () => boolean;
  reset: (immediate?: boolean) => void;
}

function getTouchDistance(t1: Touch, t2: Touch): number {
  const dx = t2.clientX - t1.clientX;
  const dy = t2.clientY - t1.clientY;
  return Math.hypot(dx, dy);
}

export function usePinchZoom({
  enabled = true,
  containerRef,
  targetRef,
  minScale = 1,
  maxScale = 4,
  doubleTapScale = 2.2,
  enableDoubleTap = true,
  resetKey,
  onScaleChange,
}: UsePinchZoomOptions): PinchZoomHandle {
  const scaleRef = useRef(1);
  const panXRef = useRef(0);
  const panYRef = useRef(0);
  const interactingRef = useRef(false);
  const springsRef = useRef<{
    scale: SpringController;
    x: SpringController;
    y: SpringController;
  } | null>(null);
  const onScaleChangeRef = useRef(onScaleChange);
  onScaleChangeRef.current = onScaleChange;

  const applyTransform = () => {
    const el = targetRef.current;
    const container = containerRef.current;
    const s = scaleRef.current;
    const x = panXRef.current;
    const y = panYRef.current;
    const zoomed = s > 1.02;
    if (container) {
      if (zoomed) {
        container.setAttribute('data-uvp-zoomed', 'true');
      } else {
        container.removeAttribute('data-uvp-zoomed');
      }
    }
    if (!el) return;
    if (Math.abs(s - 1) < 0.002 && Math.abs(x) < 0.5 && Math.abs(y) < 0.5) {
      el.style.transform = '';
      el.style.transformOrigin = 'center center';
    } else {
      el.style.transformOrigin = 'center center';
      el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
    }
  };

  useEffect(() => {
    if (!enabled) {
      scaleRef.current = 1;
      panXRef.current = 0;
      panYRef.current = 0;
      interactingRef.current = false;
      applyTransform();
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    const scaleSpring = new SpringController(1, (v) => {
      scaleRef.current = v;
      applyTransform();
      onScaleChangeRef.current?.(v);
    });
    const xSpring = new SpringController(0, (v) => {
      panXRef.current = v;
      applyTransform();
    });
    const ySpring = new SpringController(0, (v) => {
      panYRef.current = v;
      applyTransform();
    });
    springsRef.current = { scale: scaleSpring, x: xSpring, y: ySpring };

    const clampPan = (x: number, y: number, scale: number) => {
      const rect = container.getBoundingClientRect();
      const maxX = Math.max(0, ((scale - 1) * rect.width) / 2);
      const maxY = Math.max(0, ((scale - 1) * rect.height) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    };

    let pinching = false;
    let panning = false;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let panStartX = 0;
    let panStartY = 0;
    let panOriginX = 0;
    let panOriginY = 0;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const stopSprings = () => {
      scaleSpring.stop();
      xSpring.stop();
      ySpring.stop();
    };

    const onTouchStart = (e: TouchEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.('[data-player-control], [data-player-scrubber], [data-uvp-scrubber], button, input[type="range"]')) {
        return;
      }

      if (e.touches.length === 2) {
        stopSprings();
        lastTapAt = 0;
        pinching = true;
        panning = false;
        interactingRef.current = true;
        pinchStartDist = Math.max(10, getTouchDistance(e.touches[0], e.touches[1]));
        pinchStartScale = scaleRef.current;
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        if (scaleRef.current > 1.02) {
          stopSprings();
          panning = true;
          interactingRef.current = true;
          panStartX = t.clientX;
          panStartY = t.clientY;
          panOriginX = panXRef.current;
          panOriginY = panYRef.current;
        } else {
          panning = false;
        }

        if (enableDoubleTap) {
          const now = performance.now();
          const dt = now - lastTapAt;
          const dist = Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY);
          if (dt > 40 && dt < 280 && dist < 36) {
            lastTapAt = 0;
            triggerHaptic('tick');
            if (scaleRef.current > 1.2) {
              scaleSpring.animateTo(minScale, { config: SPRING_PRESETS.sheet });
              xSpring.animateTo(0, { config: SPRING_PRESETS.sheet });
              ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
            } else {
              const targetScale = Math.min(maxScale, doubleTapScale);
              scaleSpring.animateTo(targetScale, { config: SPRING_PRESETS.sheet });
              xSpring.animateTo(0, { config: SPRING_PRESETS.sheet });
              ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
            }
          } else {
            lastTapAt = now;
            lastTapX = t.clientX;
            lastTapY = t.clientY;
          }
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const webkitScale = (e as TouchEvent & { scale?: number }).scale;
      // Always block two-finger WebKit page zoom regardless of target (including split pinch over controls).
      if (e.touches.length >= 2 || (typeof webkitScale === 'number' && webkitScale !== 1)) {
        if (e.cancelable) e.preventDefault();
      }

      if (pinching && e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        const dist = getTouchDistance(e.touches[0], e.touches[1]);
        const ratio = dist / pinchStartDist;
        const rawScale = pinchStartScale * ratio;
        // Soft rubber-band outside [minScale, maxScale] while fingers remain down.
        const dampedScale =
          rawScale < minScale
            ? Math.max(0.82, minScale - (minScale - rawScale) * 0.35)
            : rawScale > maxScale
              ? Math.min(maxScale + 0.8, maxScale + (rawScale - maxScale) * 0.35)
              : rawScale;
        scaleSpring.set(dampedScale);
        const clamped = clampPan(panXRef.current, panYRef.current, dampedScale);
        xSpring.set(clamped.x);
        ySpring.set(clamped.y);
        return;
      }

      if (panning && e.touches.length === 1 && scaleRef.current > 1.02) {
        if (e.cancelable) e.preventDefault();
        const t = e.touches[0];
        const nextX = panOriginX + (t.clientX - panStartX);
        const nextY = panOriginY + (t.clientY - panStartY);
        const clamped = clampPan(nextX, nextY, scaleRef.current);
        xSpring.set(clamped.x);
        ySpring.set(clamped.y);
      }
    };

    const settle = () => {
      if (!pinching && !panning && !interactingRef.current) return;
      const wasPinching = pinching;
      pinching = false;
      panning = false;
      interactingRef.current = false;

      const s = scaleRef.current;
      const targetScale = Math.max(minScale, Math.min(maxScale, s));
      if (Math.abs(targetScale - s) > 0.005 || wasPinching) {
        scaleSpring.animateTo(targetScale, { config: SPRING_PRESETS.sheet });
      }
      if (targetScale <= 1.02) {
        xSpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
      } else {
        const clamped = clampPan(panXRef.current, panYRef.current, targetScale);
        xSpring.animateTo(clamped.x, { config: SPRING_PRESETS.sheet });
        ySpring.animateTo(clamped.y, { config: SPRING_PRESETS.sheet });
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 1 && pinching) {
        pinching = false;
        if (scaleRef.current > 1.02) {
          panning = true;
          panStartX = e.touches[0].clientX;
          panStartY = e.touches[0].clientY;
          panOriginX = panXRef.current;
          panOriginY = panYRef.current;
        } else {
          // Keep scale returning cleanly to minScale if user lifted one finger while rubber-banded below 1x.
          interactingRef.current = false;
          if (scaleRef.current < minScale - 0.005) {
            scaleSpring.animateTo(minScale, { config: SPRING_PRESETS.sheet });
            xSpring.animateTo(0, { config: SPRING_PRESETS.sheet });
            ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
          }
        }
        return;
      }
      if (e.touches.length === 0) {
        settle();
      }
    };

    const onWebKitGesture = (e: Event) => {
      if (e.cancelable) e.preventDefault();
    };

    container.addEventListener('touchstart', onTouchStart, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: false });
    container.addEventListener('touchend', onTouchEnd, { passive: true });
    container.addEventListener('touchcancel', settle, { passive: true });
    container.addEventListener('gesturestart', onWebKitGesture, { passive: false });
    container.addEventListener('gesturechange', onWebKitGesture, { passive: false });

    return () => {
      stopSprings();
      springsRef.current = null;
      interactingRef.current = false;
      container.removeAttribute('data-uvp-zoomed');
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('touchcancel', settle);
      container.removeEventListener('gesturestart', onWebKitGesture);
      container.removeEventListener('gesturechange', onWebKitGesture);
    };
  }, [enabled, containerRef, targetRef, minScale, maxScale, doubleTapScale, enableDoubleTap]);

  useEffect(() => {
    if (resetKey === undefined) return;
    const springs = springsRef.current;
    if (springs) {
      springs.scale.set(1);
      springs.x.set(0);
      springs.y.set(0);
    } else {
      scaleRef.current = 1;
      panXRef.current = 0;
      panYRef.current = 0;
      applyTransform();
    }
  }, [resetKey]);

  return useMemo<PinchZoomHandle>(
    () => ({
      getScale: () => scaleRef.current,
      isInteracting: () => interactingRef.current,
      reset: (immediate = false) => {
        const springs = springsRef.current;
        if (!springs || immediate) {
          springs?.scale.set(1);
          springs?.x.set(0);
          springs?.y.set(0);
          scaleRef.current = 1;
          panXRef.current = 0;
          panYRef.current = 0;
          applyTransform();
        } else {
          springs.scale.animateTo(1, { config: SPRING_PRESETS.sheet });
          springs.x.animateTo(0, { config: SPRING_PRESETS.sheet });
          springs.y.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
      },
    }),
    [],
  );
}
