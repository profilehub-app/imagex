/**
 * Adaptive top-layer primitive (Plan 3 §3.5 & §7.3).
 *
 * - Mobile (< 768px or coarse pointer < 960px): draggable Bottom Sheet with snap points,
 *   rAF GPU drag (--sheet-drag-y), velocity dismiss (> 0.65 px/ms or > 35% height),
 *   keyboard-offset compensation (`containsInput`), and < 24px iOS swipe-back guard.
 * - Desktop: centered Dialog or compact Popover card in native `<dialog>` top-layer.
 */

import React, { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  isEdgeBackZone,
  rubberBand,
} from '../../../../services/motionGestures';
import { triggerHaptic } from '../../../../services/haptics';
import { registerOverlayBack } from '../../../../services/overlayBackStack';

export interface MusicBottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  headerSlot?: React.ReactNode;
  desktopPresentation?: 'dialog' | 'popover';
  desktopMaxWidth?: number;
  containsInput?: boolean;
  dragHandleLabel?: string;
  closeLabel?: string;
  children: React.ReactNode;
}

function useIsSheetMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.innerWidth < 768 ||
      (window.matchMedia('(pointer: coarse)').matches && window.innerWidth < 960)
    );
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => {
      setIsMobile(
        window.innerWidth < 768 ||
          (window.matchMedia('(pointer: coarse)').matches && window.innerWidth < 960),
      );
    };
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return isMobile;
}

export const MusicBottomSheet: React.FC<MusicBottomSheetProps> = ({
  open,
  onClose,
  title,
  headerSlot,
  desktopPresentation = 'dialog',
  desktopMaxWidth = 480,
  containsInput = false,
  dragHandleLabel = 'Drag sheet',
  closeLabel = 'Close',
  children,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const isMobile = useIsSheetMobile();

  const dragStartY = useRef(0);
  const currentDragY = useRef(0);
  const dragging = useRef(false);
  const rafId = useRef<number | null>(null);
  const velocityRef = useRef(new VelocityTracker(100, 80));
  const springRef = useRef<SpringController | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const doc = dialog.ownerDocument;
    const previousFocus = doc.activeElement;
    let unregisterBack: (() => void) | null = null;
    if (open) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          // Fallback if already open
        }
      }
      if (panelRef.current) {
        panelRef.current.style.setProperty('--sheet-drag-y', '0px');
        panelRef.current.removeAttribute('data-dragging');
      }
      unregisterBack = registerOverlayBack(() => {
        onClose();
        return true;
      });
    } else {
      springRef.current?.stop();
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      if (dialog.open) dialog.close();
    }
    return () => {
      unregisterBack?.();
      springRef.current?.stop();
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      if (dialog.open) dialog.close();
      requestAnimationFrame(() => {
        if (
          previousFocus instanceof HTMLElement && previousFocus.isConnected &&
          doc.activeElement === doc.body && !doc.querySelector('dialog[open]')
        ) {
          previousFocus.focus({ preventScroll: true });
        }
      });
    };
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      if (rafId.current !== null) cancelAnimationFrame(rafId.current);
    };
  }, []);

  if (!open) return null;

  const setDragOffset = (px: number) => {
    currentDragY.current = px;
    if (rafId.current !== null) return;
    rafId.current = requestAnimationFrame(() => {
      rafId.current = null;
      if (panelRef.current) {
        panelRef.current.style.setProperty('--sheet-drag-y', `${currentDragY.current.toFixed(2)}px`);
      }
    });
  };

  const cancelPendingRaf = () => {
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isMobile || !e.isPrimary || e.button !== 0) return;
    // Preserve Android/iOS edge swipe-back gesture (24px default / 28px iOS + right edge).
    if (isEdgeBackZone(e.clientX)) return;
    cancelPendingRaf();
    const midFlight = springRef.current ? springRef.current.getValue() : 0;
    springRef.current?.stop();
    dragging.current = true;
    dragStartY.current = e.clientY - Math.max(0, midFlight);
    currentDragY.current = Math.max(0, midFlight);
    velocityRef.current.reset();
    velocityRef.current.add(e.clientY, e.timeStamp);
    panelRef.current?.setAttribute('data-dragging', 'true');
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    velocityRef.current.add(e.clientY, e.timeStamp);
    const dy = e.clientY - dragStartY.current;
    setDragOffset(dy < 0 ? rubberBand(dy, 28, 0.3) : dy);
  };

  const resetDrag = () => {
    if (!dragging.current) return;
    dragging.current = false;
    cancelPendingRaf();
    panelRef.current?.removeAttribute('data-dragging');
    const panel = panelRef.current;
    if (!panel) return;
    const spring = new SpringController(currentDragY.current, (v) => {
      currentDragY.current = v;
      panel.style.setProperty('--sheet-drag-y', `${v.toFixed(2)}px`);
    });
    springRef.current = spring;
    spring.animateTo(0, { config: SPRING_PRESETS.sheet });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    cancelPendingRaf();
    const distance = Math.max(0, currentDragY.current);
    const velocityY = velocityRef.current.getVelocity(e.timeStamp);
    const panelH = panelRef.current?.getBoundingClientRect().height || 400;
    dragging.current = false;
    panelRef.current?.removeAttribute('data-dragging');

    if (decideDragCommit({
      distancePx: distance,
      velocityPxPerMs: velocityY,
      distanceThresholdPx: panelH * 0.32,
      flickDistancePx: 28,
      flickVelocityPxPerMs: 0.45,
    })) {
      triggerHaptic('gesture_end');
      const panel = panelRef.current;
      if (panel) {
        const spring = new SpringController(distance, (v) => {
          panel.style.setProperty('--sheet-drag-y', `${v.toFixed(2)}px`);
        });
        springRef.current = spring;
        spring.animateTo(panelH, {
          velocity: velocityY,
          config: SPRING_PRESETS.sheet,
          onRest: () => onClose(),
        });
      } else {
        onClose();
      }
    } else {
      const panel = panelRef.current;
      if (panel) {
        const spring = new SpringController(distance, (v) => {
          currentDragY.current = v;
          panel.style.setProperty('--sheet-drag-y', `${v.toFixed(2)}px`);
        });
        springRef.current = spring;
        spring.animateTo(0, { velocity: velocityY, config: SPRING_PRESETS.sheet });
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="music-sheet-dialog"
      aria-labelledby={title ? titleId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div
        className={`w-full h-full flex ${
          isMobile
            ? 'items-end justify-center'
            : desktopPresentation === 'popover'
              ? 'items-center justify-center p-4'
              : 'items-center justify-center p-6'
        }`}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          ref={panelRef}
          className={`music-sheet-panel flex flex-col overflow-hidden shadow-2xl ${
            isMobile
              ? 'w-full rounded-t-2xl pb-[env(safe-area-inset-bottom)]'
              : 'w-full rounded-2xl'
          }`}
          style={{
            maxWidth: isMobile ? '100%' : `${desktopMaxWidth}px`,
            maxHeight: isMobile
              ? containsInput
                ? 'calc(100dvh - var(--music-kb-offset, 0px) - 24px)'
                : '85dvh'
              : 'min(85dvh, 720px)',
          }}
        >
          {isMobile && (
            <div
              role="presentation"
              aria-label={dragHandleLabel}
              className="flex items-center justify-center min-h-[44px] w-full shrink-0 touch-none cursor-grab active:cursor-grabbing"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={resetDrag}
              onLostPointerCapture={resetDrag}
            >
              <span className="w-9 h-1 rounded-full bg-slate-500/60" />
            </div>
          )}

          {(title || headerSlot) && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[var(--tl-border,rgba(148,163,184,0.16))] shrink-0">
              <div className="min-w-0 flex-1">
                {headerSlot || (
                  <h2
                    id={titleId}
                    className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate"
                  >
                    {title}
                  </h2>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={closeLabel}
                className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
              >
                <X size={18} />
              </button>
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">{children}</div>
        </div>
      </div>
    </dialog>
  );
};
