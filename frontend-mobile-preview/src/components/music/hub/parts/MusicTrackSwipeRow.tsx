/**
 * Mobile horizontal swipe row wrapper (Plan 3 §3.3 & §7.4).
 *
 * - Keeps `touch-action: pan-y` so vertical scrolling stays 100% native.
 * - Ignores touches starting within < 24px of left screen edge (preserves iOS Safari Swipe Back).
 * - Right swipe (+72px) triggers `onSwipeRight` (Play next).
 * - Left swipe (-72px) triggers `onSwipeLeft` (Like / Unlike / Remove).
 * - Automatically disabled during batch selection mode.
 */

import React, { useRef, useState } from 'react';
import { Heart, ListEnd, Trash2 } from 'lucide-react';

export interface MusicTrackSwipeRowProps {
  disabled?: boolean;
  leftActionKind?: 'like' | 'remove';
  onSwipeRight?: () => void;
  onSwipeLeft?: () => void;
  children: React.ReactNode;
}

const SWIPE_THRESHOLD_PX = 72;

export const MusicTrackSwipeRow: React.FC<MusicTrackSwipeRowProps> = ({
  disabled = false,
  leftActionKind = 'like',
  onSwipeRight,
  onSwipeLeft,
  children,
}) => {
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const lockedHorizontal = useRef(false);
  const [offsetX, setOffsetX] = useState(0);

  if (disabled || (!onSwipeRight && !onSwipeLeft)) {
    return <>{children}</>;
  }

  return (
    <div className="relative overflow-hidden rounded-xl" style={{ touchAction: 'pan-y' }}>
      {/* Background swipe cues */}
      {offsetX > 8 && (
        <div
          aria-hidden="true"
          className="absolute inset-y-0 left-0 w-24 flex items-center pl-4 bg-[var(--tl-accent,#38bdf8)]/25 text-[var(--music-accent-strong)]"
        >
          <ListEnd size={18} />
        </div>
      )}
      {offsetX < -8 && (
        <div
          aria-hidden="true"
          className={`absolute inset-y-0 right-0 w-24 flex items-center justify-end pr-4 ${
            leftActionKind === 'remove'
              ? 'bg-rose-500/25 text-rose-300'
              : 'bg-pink-500/25 text-pink-300'
          }`}
        >
          {leftActionKind === 'remove' ? <Trash2 size={18} /> : <Heart size={18} />}
        </div>
      )}

      <div
        style={{
          transform: offsetX !== 0 ? `translate3d(${offsetX}px, 0, 0)` : undefined,
          transition: startX.current === null ? 'transform 180ms ease-out' : 'none',
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) return;
          const t = e.touches[0];
          // Preserve iOS Safari edge swipe-back (< 24px from left edge)
          if (t.clientX < 24) return;
          startX.current = t.clientX;
          startY.current = t.clientY;
          lockedHorizontal.current = false;
        }}
        onTouchMove={(e) => {
          if (startX.current === null || startY.current === null || e.touches.length !== 1) return;
          const t = e.touches[0];
          const dx = t.clientX - startX.current;
          const dy = t.clientY - startY.current;
          if (!lockedHorizontal.current) {
            if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
              startX.current = null;
              return;
            }
            if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.3) {
              lockedHorizontal.current = true;
            }
          }
          if (lockedHorizontal.current) {
            const clamped = Math.max(onSwipeLeft ? -96 : 0, Math.min(onSwipeRight ? 96 : 0, dx));
            setOffsetX(clamped);
          }
        }}
        onTouchEnd={() => {
          const finalOffset = offsetX;
          startX.current = null;
          startY.current = null;
          lockedHorizontal.current = false;
          setOffsetX(0);
          if (finalOffset >= SWIPE_THRESHOLD_PX && onSwipeRight) {
            onSwipeRight();
          } else if (finalOffset <= -SWIPE_THRESHOLD_PX && onSwipeLeft) {
            onSwipeLeft();
          }
        }}
        onTouchCancel={() => {
          startX.current = null;
          startY.current = null;
          lockedHorizontal.current = false;
          setOffsetX(0);
        }}
      >
        {children}
      </div>
    </div>
  );
};
