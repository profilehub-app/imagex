/**
 * Shared HTTP/1.1 socket priority gate for background transfers (offline album downloads,
 * Profile Hub / Timeline refreshes) so desktop WebView2/Chromium's 6-socket-per-origin limit
 * always keeps immediate headroom for active `<audio>` streaming and UI requests.
 */

export interface BackgroundNetworkPriorityState {
  remoteActive: boolean;
  remoteCritical: boolean;
}

export interface WaitForBackgroundTurnOptions {
  criticalYieldMs?: number;
  activePacingMs?: number;
  shouldContinue?: () => boolean;
}

const DEFAULT_CRITICAL_YIELD_MS = 10_000;
const DEFAULT_ACTIVE_PACING_MS = 40;

let currentPriorityState: BackgroundNetworkPriorityState = {
  remoteActive: false,
  remoteCritical: false,
};
const priorityListeners = new Set<() => void>();

export function setBackgroundAudioPriority(next: BackgroundNetworkPriorityState): void {
  const remoteActive = Boolean(next.remoteActive || next.remoteCritical);
  const remoteCritical = Boolean(next.remoteCritical);
  if (
    currentPriorityState.remoteActive === remoteActive &&
    currentPriorityState.remoteCritical === remoteCritical
  ) {
    return;
  }
  currentPriorityState = { remoteActive, remoteCritical };
  for (const listener of [...priorityListeners]) listener();
}

export function wakeBackgroundNetworkWaiters(): void {
  for (const listener of [...priorityListeners]) listener();
}

export function getBackgroundAudioPriority(): BackgroundNetworkPriorityState {
  return currentPriorityState;
}

function waitForPriorityEvent(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      priorityListeners.delete(finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    priorityListeners.add(finish);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function waitAbortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, delayMs);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export async function waitForBackgroundNetworkTurn(
  workerIndex: number,
  signal?: AbortSignal,
  opts?: WaitForBackgroundTurnOptions,
): Promise<void> {
  const criticalYieldMs = opts?.criticalYieldMs ?? DEFAULT_CRITICAL_YIELD_MS;
  const activePacingMs = opts?.activePacingMs ?? DEFAULT_ACTIVE_PACING_MS;
  const criticalStartedAt = Date.now();

  while (!signal?.aborted) {
    if (opts?.shouldContinue && !opts.shouldContinue()) return;
    const state = currentPriorityState;
    if (state.remoteCritical) {
      if (workerIndex === 0) {
        const remaining = criticalYieldMs - (Date.now() - criticalStartedAt);
        if (remaining <= 0) return;
        await waitForPriorityEvent(Math.min(remaining, 1_000), signal);
        continue;
      }
      await waitForPriorityEvent(1_000, signal);
      continue;
    }
    if (state.remoteActive) {
      if (workerIndex > 0) {
        await waitForPriorityEvent(1_000, signal);
        continue;
      }
      await waitAbortableDelay(activePacingMs, signal);
      return;
    }
    return;
  }
}
