/**
 * Unified mobile touch/swipe decision helpers for Timeline Hub:
 * - Pull-to-refresh at scrollTop === 0 (72px arming threshold + pinned camera)
 * - Left-edge back swipe (startX <= 24px) for Watch / Creator / Portal modes
 * - Horizontal destination swipe across primary timeline tabs (respecting carousels)
 * - 1:1 bottom-sheet swipe-down dismissal
 */

export interface PullToRefreshInput {
  scrollTop: number;
  deltaY: number;
  deltaX: number;
  threshold?: number;
}

export interface PullToRefreshState {
  active: boolean;
  pullPx: number;
  progress: number;
  armed: boolean;
}

export function evaluatePullToRefresh({
  scrollTop,
  deltaY,
  deltaX,
  threshold = 72,
}: PullToRefreshInput): PullToRefreshState {
  if (scrollTop > 1 || deltaY <= 0) {
    return { active: false, pullPx: 0, progress: 0, armed: false };
  }
  if (deltaY <= Math.abs(deltaX) * 1.25) {
    return { active: false, pullPx: 0, progress: 0, armed: false };
  }
  const safeThreshold = Math.max(24, threshold);
  const clampedDelta = Math.min(safeThreshold * 2.2, deltaY);
  const pullPx = Math.round(clampedDelta * 0.55);
  const progress = Math.min(1, deltaY / safeThreshold);
  return {
    active: true,
    pullPx,
    progress,
    armed: deltaY >= safeThreshold,
  };
}

export interface HorizontalDestinationSwipeInput<T extends string> {
  startX: number;
  deltaX: number;
  deltaY: number;
  durationMs: number;
  destinations: readonly T[];
  currentIndex: number;
  edgeGuardPx?: number;
}

export type HorizontalDestinationSwipeResult<T extends string> =
  | { kind: 'edge_back' }
  | { kind: 'switch_destination'; nextDestination: T; direction: 'next' | 'prev' }
  | { kind: 'none' };

export function evaluateHorizontalDestinationSwipe<T extends string>({
  startX,
  deltaX,
  deltaY,
  durationMs,
  destinations,
  currentIndex,
  edgeGuardPx = 24,
}: HorizontalDestinationSwipeInput<T>): HorizontalDestinationSwipeResult<T> {
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (absX < 48 || absX <= absY * 1.35 || durationMs > 650) {
    return { kind: 'none' };
  }

  if (startX <= edgeGuardPx && deltaX > 48) {
    return { kind: 'edge_back' };
  }

  if (absX < 56 || destinations.length === 0) {
    return { kind: 'none' };
  }

  const nextIdx =
    deltaX < 0
      ? Math.min(destinations.length - 1, currentIndex + 1)
      : Math.max(0, currentIndex - 1);

  if (nextIdx === currentIndex || nextIdx < 0 || nextIdx >= destinations.length) {
    return { kind: 'none' };
  }

  return {
    kind: 'switch_destination',
    nextDestination: destinations[nextIdx],
    direction: deltaX < 0 ? 'next' : 'prev',
  };
}

export interface SheetSwipeDismissInput {
  deltaY: number;
  velocityPxPerMs: number;
  sheetHeightPx: number;
}

export interface SheetSwipeDismissResult {
  offsetPx: number;
  shouldDismiss: boolean;
}

export function evaluateSheetSwipeDismiss({
  deltaY,
  velocityPxPerMs,
  sheetHeightPx,
}: SheetSwipeDismissInput): SheetSwipeDismissResult {
  const offsetPx = Math.max(0, Math.round(deltaY));
  const safeHeight = Math.max(120, sheetHeightPx || 0);
  const distanceThreshold = Math.min(110, Math.max(64, safeHeight * 0.28));
  const shouldDismiss =
    offsetPx >= distanceThreshold ||
    (offsetPx >= 36 && velocityPxPerMs >= 0.45);
  return { offsetPx, shouldDismiss };
}

export function isHorizontalScrollableAncestor(
  target: EventTarget | null,
  boundary?: Element | null,
): boolean {
  let current: Element | null =
    target && typeof (target as Element).closest === 'function'
      ? (target as Element)
      : null;

  while (current && current !== boundary) {
    if (
      current.getAttribute('data-swipe-ignore') === 'true' ||
      current.getAttribute('data-no-dest-swipe') === 'true'
    ) {
      return true;
    }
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
    current = current.parentElement;
  }
  return false;
}
