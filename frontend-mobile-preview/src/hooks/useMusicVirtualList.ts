/**
 * Zero-dependency virtual list hook for Music Hub tracklists & large libraries (> 80 rows).
 * Plan 3 §5.5 & §10.5:
 * - O(1) math in fixed-height mode (desktop 48px compact / 60px comfortable).
 * - Map + ResizeObserver + prefix-sums + binary search in variable-height mode (mobile/collab).
 * - Never unmounts items listed in `pinnedKeys` (focused row or row with open context menu).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface VirtualItem {
  index: number;
  key: string;
  start: number;
  size: number;
}

export interface UseMusicVirtualListOptions {
  count: number;
  getItemKey: (index: number) => string;
  estimateSize: number;
  dynamicHeight?: boolean;
  overscan?: number;
  enabled?: boolean;
  pinnedKeys?: ReadonlySet<string>;
  scrollElementRef: React.RefObject<HTMLElement | null>;
  scrollAncestor?: string;
}

export interface UseMusicVirtualListResult {
  totalSize: number;
  virtualItems: VirtualItem[];
  measureElement: (index: number, el: HTMLElement | null) => void;
  scrollToIndex: (index: number, behavior?: ScrollBehavior) => void;
  isIndexVisible: (index: number) => boolean;
}

function binarySearchPrefix(offsets: number[], target: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function useMusicVirtualList(opts: UseMusicVirtualListOptions): UseMusicVirtualListResult {
  const {
    count,
    getItemKey,
    estimateSize,
    dynamicHeight = false,
    overscan = 6,
    enabled = true,
    pinnedKeys,
    scrollElementRef,
    scrollAncestor,
  } = opts;

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(640);
  const [measureTick, setMeasureTick] = useState(0);

  const measuredSizesRef = useRef<Map<string, number>>(new Map());
  const observersRef = useRef<Map<string, ResizeObserver>>(new Map());

  const getScrollViewport = useCallback(() => {
    const list = scrollElementRef.current;
    if (!list) return null;
    const viewport = (scrollAncestor && list.closest<HTMLElement>(scrollAncestor)) || list;
    const shared = viewport !== list;
    const style = shared ? getComputedStyle(viewport) : null;
    return {
      viewport,
      list,
      insetTop: parseFloat(style?.scrollPaddingTop ?? '') || 0,
      listTop: shared
        ? list.getBoundingClientRect().top - viewport.getBoundingClientRect().top
          - viewport.clientTop + viewport.scrollTop
        : 0,
    };
  }, [scrollAncestor, scrollElementRef]);

  useEffect(() => {
    if (!enabled) return;
    const initial = getScrollViewport();
    if (!initial) return;
    const { viewport, list } = initial;
    let frame = 0;
    const sync = () => {
      frame = 0;
      const bounds = getScrollViewport();
      if (!bounds) return;
      setScrollTop(bounds.viewport.scrollTop - bounds.listTop + bounds.insetTop);
      setViewportHeight(Math.max(0, (bounds.viewport.clientHeight || 640) - bounds.insetTop));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };

    sync();
    viewport.addEventListener('scroll', schedule, { passive: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    observer?.observe(viewport);
    if (viewport !== list) {
      observer?.observe(list);
      if (viewport.firstElementChild) observer?.observe(viewport.firstElementChild);
    }
    return () => {
      viewport.removeEventListener('scroll', schedule);
      observer?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [enabled, getScrollViewport]);

  useEffect(() => {
    const map = observersRef.current;
    return () => {
      for (const obs of map.values()) obs.disconnect();
      map.clear();
    };
  }, []);

  const measureElement = useCallback(
    (index: number, el: HTMLElement | null) => {
      if (!dynamicHeight || !enabled) return;
      const key = getItemKey(index);
      const prevObs = observersRef.current.get(key);
      if (prevObs) {
        prevObs.disconnect();
        observersRef.current.delete(key);
      }
      if (!el) return;
      const updateHeight = () => {
        const h = Math.round(el.getBoundingClientRect().height);
        if (h > 0 && measuredSizesRef.current.get(key) !== h) {
          measuredSizesRef.current.set(key, h);
          setMeasureTick((v) => v + 1);
        }
      };
      updateHeight();
      if (typeof ResizeObserver !== 'undefined') {
        const obs = new ResizeObserver(updateHeight);
        obs.observe(el);
        observersRef.current.set(key, obs);
      }
    },
    [dynamicHeight, enabled, getItemKey],
  );

  const layout = useMemo(() => {
    void measureTick;
    if (!dynamicHeight) {
      return {
        offsets: null as number[] | null,
        totalSize: count * estimateSize,
      };
    }
    const offsets = new Array<number>(count);
    let acc = 0;
    for (let i = 0; i < count; i++) {
      offsets[i] = acc;
      const h = measuredSizesRef.current.get(getItemKey(i)) ?? estimateSize;
      acc += h;
    }
    return { offsets, totalSize: acc };
  }, [count, estimateSize, dynamicHeight, getItemKey, measureTick]);

  const getOffset = useCallback(
    (index: number): number => {
      if (index < 0 || index >= count) return 0;
      if (!layout.offsets) return index * estimateSize;
      return layout.offsets[index] ?? 0;
    },
    [count, estimateSize, layout.offsets],
  );

  const getSize = useCallback(
    (index: number): number => {
      if (!dynamicHeight) return estimateSize;
      return measuredSizesRef.current.get(getItemKey(index)) ?? estimateSize;
    },
    [dynamicHeight, estimateSize, getItemKey],
  );

  const { startIndex, endIndex } = useMemo(() => {
    if (!enabled || count === 0) return { startIndex: 0, endIndex: Math.max(0, count - 1) };
    if (!layout.offsets) {
      const start = Math.max(0, Math.floor(scrollTop / estimateSize) - overscan);
      const visibleCount = Math.ceil(viewportHeight / estimateSize);
      const end = Math.min(count - 1, start + visibleCount + overscan * 2);
      return { startIndex: start, endIndex: end };
    }
    const rawStart = binarySearchPrefix(layout.offsets, scrollTop);
    const start = Math.max(0, rawStart - overscan);
    const bottomEdge = scrollTop + viewportHeight;
    let end = rawStart;
    while (end < count - 1 && layout.offsets[end] < bottomEdge) {
      end += 1;
    }
    end = Math.min(count - 1, end + overscan);
    return { startIndex: start, endIndex: end };
  }, [enabled, count, layout.offsets, scrollTop, viewportHeight, estimateSize, overscan]);

  const virtualItems = useMemo<VirtualItem[]>(() => {
    if (count === 0) return [];
    const indices = new Set<number>();
    for (let i = startIndex; i <= endIndex; i++) indices.add(i);

    if (pinnedKeys && pinnedKeys.size > 0) {
      for (let i = 0; i < count; i++) {
        if (pinnedKeys.has(getItemKey(i))) indices.add(i);
      }
    }

    const sorted = Array.from(indices).sort((a, b) => a - b);
    return sorted.map((idx) => ({
      index: idx,
      key: getItemKey(idx),
      start: getOffset(idx),
      size: getSize(idx),
    }));
  }, [count, startIndex, endIndex, pinnedKeys, getItemKey, getOffset, getSize]);

  const scrollToIndex = useCallback(
    (index: number, behavior: ScrollBehavior = 'smooth') => {
      if (index < 0 || index >= count) return;
      const bounds = getScrollViewport();
      if (!bounds) return;
      const { viewport, listTop, insetTop } = bounds;
      viewport.scrollTo({ top: Math.max(0, listTop + getOffset(index) - insetTop - 16), behavior });
    },
    [getScrollViewport, count, getOffset],
  );

  const isIndexVisible = useCallback(
    (index: number): boolean => {
      if (index < 0 || index >= count) return true;
      const top = getOffset(index);
      const bottom = top + getSize(index);
      return bottom >= scrollTop && top <= scrollTop + viewportHeight;
    },
    [count, getOffset, getSize, scrollTop, viewportHeight],
  );

  return {
    totalSize: layout.totalSize,
    virtualItems,
    measureElement,
    scrollToIndex,
    isIndexVisible,
  };
}
