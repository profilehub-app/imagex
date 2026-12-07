/**
 * Timeline Safe Mode synchronization & generation lock.
 * Keeps Timeline state cleared immediately on Safe Mode activation (even before
 * ProfileTimelineView is mounted) and blocks stale in-flight fetches via a
 * monotonic generation counter. Rehydration runs deterministically in sequence
 * when Safe Mode is disabled.
 */

export interface TimelineSafetyStoreHandlers {
  resetForSafeMode?: () => void;
  rehydrateTimeline?: () => Promise<void> | void;
}

type VoidCleanup = () => void;
type RehydrateListener = () => void | Promise<void>;

let timelineSafetyGeneration = 0;
let timelineSafeModeLocked = Boolean(
  (globalThis as Record<string, unknown>).__imagexSafeModeLocked,
);

const cleanups = new Set<VoidCleanup>();
const rehydrateListeners = new Set<RehydrateListener>();
let storeHandlers: TimelineSafetyStoreHandlers = {};

export function getTimelineSafetyGeneration(): number {
  return timelineSafetyGeneration;
}

export function isTimelineSafeModeLocked(): boolean {
  return Boolean(
    timelineSafeModeLocked ||
      (globalThis as Record<string, unknown>).__imagexSafeModeLocked,
  );
}

export function setTimelineSafeModeLocked(locked: boolean): number {
  timelineSafeModeLocked = Boolean(locked);
  (globalThis as Record<string, unknown>).__imagexSafeModeLocked =
    timelineSafeModeLocked;
  timelineSafetyGeneration += 1;
  return timelineSafetyGeneration;
}

export function bumpTimelineSafetyGeneration(): number {
  timelineSafetyGeneration += 1;
  return timelineSafetyGeneration;
}

export function isTimelineSafetyGenerationCurrent(
  generation: number,
  expectedLocked?: boolean,
): boolean {
  if (generation !== timelineSafetyGeneration) return false;
  if (expectedLocked !== undefined && expectedLocked !== isTimelineSafeModeLocked()) {
    return false;
  }
  return true;
}

export function registerTimelineStoreHandlers(
  handlers: TimelineSafetyStoreHandlers,
): () => void {
  storeHandlers = { ...storeHandlers, ...handlers };
  return () => {
    if (
      handlers.resetForSafeMode &&
      storeHandlers.resetForSafeMode === handlers.resetForSafeMode
    ) {
      delete storeHandlers.resetForSafeMode;
    }
    if (
      handlers.rehydrateTimeline &&
      storeHandlers.rehydrateTimeline === handlers.rehydrateTimeline
    ) {
      delete storeHandlers.rehydrateTimeline;
    }
  };
}

export function registerTimelineSafetyCleanup(fn: VoidCleanup): () => void {
  cleanups.add(fn);
  return () => {
    cleanups.delete(fn);
  };
}

export function registerTimelineSafetyRehydrateListener(
  fn: RehydrateListener,
): () => void {
  rehydrateListeners.add(fn);
  return () => {
    rehydrateListeners.delete(fn);
  };
}

/**
 * Runs synchronously on Safe Mode activation BEFORE any async await so that
 * mounted or unmounted Timeline stores, caches, and views are cleared in RAM
 * immediately and any in-flight fetches abort or fail their generation guard.
 */
export function runTimelineSafetyTeardown(): number {
  const nextGen = setTimelineSafeModeLocked(true);
  try {
    storeHandlers.resetForSafeMode?.();
  } catch {
    // Ignore store handler failures during emergency teardown
  }
  for (const cleanup of Array.from(cleanups)) {
    try {
      cleanup();
    } catch {
      // Ignore individual cleanup failures
    }
  }
  return nextGen;
}

/**
 * Unlocks Timeline, bumps the generation so stale Safe Mode responses cannot
 * overwrite restored state, runs the ordered store rehydration pipeline, and
 * notifies mounted Timeline listeners.
 */
export async function runTimelineSafetyRehydrate(): Promise<number> {
  const nextGen = setTimelineSafeModeLocked(false);
  try {
    await storeHandlers.rehydrateTimeline?.();
  } catch {
    // Store rehydrate handles offline fallbacks internally
  }
  if (isTimelineSafetyGenerationCurrent(nextGen, false)) {
    for (const listener of Array.from(rehydrateListeners)) {
      try {
        await listener();
      } catch {
        // Ignore listener errors
      }
    }
  }
  return nextGen;
}
