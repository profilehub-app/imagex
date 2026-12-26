/**
 * Mobile horizontal swipe row wrapper (Plan 3 §3.3 & §7.4) — 120Hz zero-re-render edition.
 *
 * - Declares `data-swipe-ignore="true"` so outer gestures never compete.
 * - Uses `SpringController` + `rubberBand` + haptic `'tick'` directly via refs (zero React re-renders in move).
 * - Keeps `touch-action: pan-y` so vertical scrolling stays 100% native.
 * - Ignores touches starting within < 24px of left screen edge (preserves iOS/Android Back).
 * - Right swipe (+72px) triggers `onSwipeRight` (Play next).
 * - Left swipe (-72px) triggers `onSwipeLeft` (Like / Unlike / Remove).
 */

import React, { useEffect, useRef } from 'react';
import { Heart, ListEnd, ListPlus, Trash2 } from 'lucide-react';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  isEdgeBackZone,
  rubberBand,
} from '../../../../services/motionGestures';
import { triggerHaptic } from '../../../../services/haptics';

export interface MusicTrackSwipeRowProps {
  disabled?: boolean;
  leftActionKind?: 'like' | 'remove' | 'playlist';
  onSwipeRight?: () => void;
  onSwipeLeft?: () => void;
  children: React.ReactNode;
}

const SWIPE_THRESHOLD_PX = 72;
const MAX_OFFSET_PX = 104;

export const MusicTrackSwipeRow: React.FC<MusicTrackSwipeRowProps> = ({
  disabled = false,
  leftActionKind = 'like',
  onSwipeRight,
  onSwipeLeft,
  children,
}) => {
  const rowRef = useRef<HTMLDivElement>(null);
  const rightCueRef = useRef<HTMLDivElement>(null);
  const leftCueRef = useRef<HTMLDivElement>(null);
  const onSwipeRightRef = useRef(onSwipeRight);
  onSwipeRightRef.current = onSwipeRight;
  const onSwipeLeftRef = useRef(onSwipeLeft);
  onSwipeLeftRef.current = onSwipeLeft;

  const hasRight = Boolean(onSwipeRight);
  const hasLeft = Boolean(onSwipeLeft);

  useEffect(() => {
    if (disabled || (!hasRight && !hasLeft)) return;
    const row = rowRef.current;
    if (!row) return;
    const velocity = new VelocityTracker(100, 80);
    let suppressClickUntil = 0;

    const applyOffset = (px: number) => {
      row.style.transform = px === 0 ? '' : `translate3d(${px.toFixed(2)}px, 0, 0)`;
      if (rightCueRef.current) {
        const show = px > 6;
        rightCueRef.current.style.opacity = show ? String(Math.min(1, px / SWIPE_THRESHOLD_PX)) : '0';
      }
      if (leftCueRef.current) {
        const show = px < -6;
        leftCueRef.current.style.opacity = show ? String(Math.min(1, -px / SWIPE_THRESHOLD_PX)) : '0';
      }
    };

    const spring = new SpringController(0, applyOffset);

    let activeTouchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lockedHorizontal = false;
    let axisRejected = false;
    let armedDir: -1 | 0 | 1 = 0;
    let rawDx = 0;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      const targetEl = e.target as Element | null;
      if (targetEl?.closest?.('button, a, input, .music-slot-wrap')) return;
      if (spring.isAnimating()) spring.stop();
      activeTouchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      lockedHorizontal = false;
      axisRejected = false;
      armedDir = 0;
      rawDx = 0;
      velocity.reset();
      velocity.add(t.clientX, e.timeStamp);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (activeTouchId === null || e.touches.length !== 1) {
        if (activeTouchId !== null && e.touches.length > 1) {
          activeTouchId = null;
          spring.animateTo(0, { config: SPRING_PRESETS.bouncy });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== activeTouchId) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!lockedHorizontal) {
        if (axisRejected) return;
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
          axisRejected = true;
          return;
        }
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          lockedHorizontal = true;
        } else {
          return;
        }
      }

      rawDx = dx;
      velocity.add(t.clientX, e.timeStamp);
      const canRight = Boolean(onSwipeRightRef.current);
      const canLeft = Boolean(onSwipeLeftRef.current);
      const allowedDx = dx > 0 ? (canRight ? dx : 0) : canLeft ? dx : 0;
      const damped = allowedDx === 0 ? rubberBand(dx, 28, 0.35) : rubberBand(allowedDx, MAX_OFFSET_PX, 0.72);
      spring.set(damped);

      const nextDir: -1 | 0 | 1 =
        canRight && rawDx >= SWIPE_THRESHOLD_PX
          ? 1
          : canLeft && rawDx <= -SWIPE_THRESHOLD_PX
            ? -1
            : 0;
      if (nextDir !== 0 && nextDir !== armedDir) {
        triggerHaptic('tick');
      }
      armedDir = nextDir;
    };

    const finish = (ts: number, cancelled: boolean) => {
      if (activeTouchId === null) return;
      const wasLocked = lockedHorizontal;
      const fireDir = !cancelled && wasLocked ? armedDir : 0;
      const vx = cancelled ? 0 : velocity.getVelocity(ts);
      activeTouchId = null;
      lockedHorizontal = false;
      axisRejected = false;
      armedDir = 0;
      rawDx = 0;
      if (wasLocked) suppressClickUntil = performance.now() + 400;

      spring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.bouncy });
      if (fireDir === 1 && onSwipeRightRef.current) {
        triggerHaptic('confirm');
        onSwipeRightRef.current();
      } else if (fireDir === -1 && onSwipeLeftRef.current) {
        triggerHaptic('confirm');
        onSwipeLeftRef.current();
      }
    };

    const onClickCapture = (e: MouseEvent) => {
      if (e.detail !== 0 && performance.now() < suppressClickUntil) {
        suppressClickUntil = 0;
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onTouchEnd = (e: TouchEvent) => finish(e.timeStamp, false);
    const onTouchCancel = (e: TouchEvent) => finish(e.timeStamp, true);

    row.addEventListener('touchstart', onTouchStart, { passive: true });
    row.addEventListener('touchmove', onTouchMove, { passive: true });
    row.addEventListener('touchend', onTouchEnd, { passive: true });
    row.addEventListener('touchcancel', onTouchCancel, { passive: true });
    row.addEventListener('click', onClickCapture, true);

    return () => {
      spring.stop();
      if (rightCueRef.current) rightCueRef.current.style.opacity = '0';
      if (leftCueRef.current) leftCueRef.current.style.opacity = '0';
      row.removeEventListener('touchstart', onTouchStart);
      row.removeEventListener('touchmove', onTouchMove);
      row.removeEventListener('touchend', onTouchEnd);
      row.removeEventListener('touchcancel', onTouchCancel);
      row.removeEventListener('click', onClickCapture, true);
    };
  }, [disabled, hasRight, hasLeft]);

  if (disabled || (!onSwipeRight && !onSwipeLeft)) {
    return <>{children}</>;
  }

  return (
    <div
      data-swipe-ignore="true"
      className="relative overflow-hidden rounded-xl"
      style={{ touchAction: 'pan-y' }}
    >
      <div
        ref={rightCueRef}
        aria-hidden="true"
        style={{ opacity: 0 }}
        className="absolute inset-y-0 left-0 w-24 flex items-center pl-4 bg-[var(--tl-accent,#38bdf8)]/25 text-[var(--music-accent-strong)] pointer-events-none"
      >
        <ListEnd size={18} />
      </div>
      <div
        ref={leftCueRef}
        aria-hidden="true"
        style={{ opacity: 0 }}
        className={`absolute inset-y-0 right-0 w-24 flex items-center justify-end pr-4 pointer-events-none ${
          leftActionKind === 'remove'
            ? 'bg-rose-500/25 text-rose-300'
            : leftActionKind === 'playlist'
              ? 'bg-[var(--tl-accent,#38bdf8)]/25 text-[var(--music-accent-strong)]'
              : 'bg-pink-500/25 text-pink-300'
        }`}
      >
        {leftActionKind === 'remove' ? (
          <Trash2 size={18} />
        ) : leftActionKind === 'playlist' ? (
          <ListPlus size={18} />
        ) : (
          <Heart size={18} />
        )}
      </div>
      <div ref={rowRef} className="will-change-transform">
        {children}
      </div>
    </div>
  );
};
