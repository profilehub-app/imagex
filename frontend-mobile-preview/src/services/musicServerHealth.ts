import { resolveApiUrl } from './apiBase';
import { registerMusicSafetyCleanup } from './musicSafetyCleanup';

export type ServerHealthStatus = 'unknown' | 'reachable' | 'unreachable';

export interface ServerHealthSnapshot {
  readonly status: ServerHealthStatus;
  readonly lastFailureAt: number;
  readonly consecutiveFailures: number;
  readonly recoveryEpoch: number;
}

export interface NetworkFailureContext {
  isProxyEndpoint?: boolean;
  streamErrorHeader?: string | null;
  /** True when the AbortError originated from an explicit caller cancellation. */
  isCallerAbort?: boolean;
}

const HEALTH_BACKOFF_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];
const HEALTH_PROBE_TIMEOUT_MS = 2_500;
const DEBOUNCED_PROBE_DELAY_MS = 1_500;

const IGNORED_HTTP_STATUSES = new Set<number>([400, 401, 403, 404, 410]);
const GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);

let status: ServerHealthStatus = 'unknown';
let lastFailureAt = 0;
let consecutiveFailures = 0;
let recoveryEpoch = 0;

let snapshot: ServerHealthSnapshot = Object.freeze({
  status,
  lastFailureAt,
  consecutiveFailures,
  recoveryEpoch,
});

const listeners = new Set<() => void>();

let activeProbePromise: Promise<boolean> | null = null;
let activeProbeController: AbortController | null = null;
let activeProbeAbortedExternally = false;
let debouncedProbeTimer: ReturnType<typeof setTimeout> | null = null;
let envListenersAttached = false;

function updateSnapshotAndNotify(): void {
  snapshot = Object.freeze({
    status,
    lastFailureAt,
    consecutiveFailures,
    recoveryEpoch,
  });
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never allow one subscriber error to break others.
    }
  }
}

function getCurrentCooldownMs(): number {
  if (consecutiveFailures <= 0) {
    return HEALTH_BACKOFF_MS[0] ?? 5_000;
  }
  const idx = Math.min(consecutiveFailures - 1, HEALTH_BACKOFF_MS.length - 1);
  return HEALTH_BACKOFF_MS[idx] ?? 60_000;
}

function clearDebouncedProbe(): void {
  if (debouncedProbeTimer !== null) {
    clearTimeout(debouncedProbeTimer);
    debouncedProbeTimer = null;
  }
}

function scheduleDebouncedProbe(): void {
  if (debouncedProbeTimer !== null || activeProbePromise !== null) {
    return;
  }
  debouncedProbeTimer = setTimeout(() => {
    debouncedProbeTimer = null;
    void probeServerHealth();
  }, DEBOUNCED_PROBE_DELAY_MS);
}

function markUnreachable(): void {
  status = 'unreachable';
  lastFailureAt = Date.now();
  consecutiveFailures += 1;
  updateSnapshotAndNotify();
}

function extractHttpStatus(errOrStatus: unknown): number | null {
  if (typeof errOrStatus === 'number' && Number.isFinite(errOrStatus)) {
    return Math.trunc(errOrStatus);
  }
  if (typeof errOrStatus === 'object' && errOrStatus !== null) {
    const record = errOrStatus as Record<string, unknown>;
    const rawStatus = record.status;
    if (typeof rawStatus === 'number' && Number.isFinite(rawStatus)) {
      return Math.trunc(rawStatus);
    }
    const rawStatusCode = record.statusCode;
    if (typeof rawStatusCode === 'number' && Number.isFinite(rawStatusCode)) {
      return Math.trunc(rawStatusCode);
    }
  }
  return null;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function handleEnvironmentRecoverySignal(): void {
  if (status === 'unreachable') {
    void probeServerHealth();
  }
}

function handleVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    handleEnvironmentRecoverySignal();
  }
}

function ensureEnvironmentListeners(): void {
  if (envListenersAttached || typeof window === 'undefined') {
    return;
  }
  envListenersAttached = true;
  window.addEventListener('online', handleEnvironmentRecoverySignal);
  window.addEventListener('focus', handleEnvironmentRecoverySignal);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
}

export function canAttemptNetwork(): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (status === 'unreachable') {
    return Date.now() - lastFailureAt >= getCurrentCooldownMs();
  }
  return true;
}

export function reportNetworkSuccess(): void {
  clearDebouncedProbe();
  const wasUnreachable = status === 'unreachable';
  if (status === 'reachable' && consecutiveFailures === 0) {
    return;
  }
  status = 'reachable';
  consecutiveFailures = 0;
  if (wasUnreachable) {
    recoveryEpoch += 1;
  }
  updateSnapshotAndNotify();
}

export function reportNetworkFailure(
  errOrStatus: unknown,
  context?: NetworkFailureContext,
): void {
  const httpStatus = extractHttpStatus(errOrStatus);
  if (httpStatus !== null) {
    if (IGNORED_HTTP_STATUSES.has(httpStatus)) {
      return;
    }
    if (GATEWAY_HTTP_STATUSES.has(httpStatus)) {
      const hasStreamErrorHeader =
        typeof context?.streamErrorHeader === 'string' &&
        context.streamErrorHeader.trim().length > 0;
      if (context?.isProxyEndpoint || hasStreamErrorHeader) {
        // Upstream YouTube / stream_bot_check error does NOT mean ImageX server is offline.
        return;
      }
      scheduleDebouncedProbe();
      return;
    }
    // Any other HTTP response still proves the server answered.
    return;
  }

  if (errOrStatus instanceof TypeError) {
    // Covers Chromium "Failed to fetch" and WebKit/iOS Safari "Load failed" / "The network connection was lost".
    markUnreachable();
    return;
  }

  if (isAbortOrTimeoutError(errOrStatus)) {
    if (context?.isCallerAbort) {
      return;
    }
    if (context?.isProxyEndpoint) {
      // Upstream proxy timeout may be YouTube slowness rather than ImageX server offline -> verify via /api/health.
      scheduleDebouncedProbe();
      return;
    }
    markUnreachable();
  }
}

export function probeServerHealth(): Promise<boolean> {
  ensureEnvironmentListeners();
  clearDebouncedProbe();

  if (activeProbePromise !== null) {
    return activeProbePromise;
  }

  const controller = new AbortController();
  activeProbeController = controller;
  activeProbeAbortedExternally = false;
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, HEALTH_PROBE_TIMEOUT_MS);

  let probePromise!: Promise<boolean>;
  probePromise = (async (): Promise<boolean> => {
    try {
      const response = await fetch(resolveApiUrl('/api/health'), {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });

      if (response.ok) {
        reportNetworkSuccess();
        return true;
      }

      if (!activeProbeAbortedExternally) {
        markUnreachable();
      }
      return false;
    } catch {
      // Do not penalize server health when aborted by abortHealthProbe() / cleanup.
      if (activeProbeAbortedExternally && !timedOut) {
        return false;
      }
      markUnreachable();
      return false;
    } finally {
      clearTimeout(timeoutId);
      if (activeProbeController === controller) {
        activeProbeController = null;
      }
      if (activeProbePromise === probePromise) {
        activeProbePromise = null;
      }
    }
  })();

  activeProbePromise = probePromise;
  return probePromise;
}

export function subscribeServerHealth(listener: () => void): () => void {
  ensureEnvironmentListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getServerHealthSnapshot(): ServerHealthSnapshot {
  return snapshot;
}

export function abortHealthProbe(): void {
  clearDebouncedProbe();
  if (activeProbeController !== null) {
    activeProbeAbortedExternally = true;
    activeProbeController.abort();
    activeProbeController = null;
  }
  activeProbePromise = null;
}

export function resetServerHealthForTests(): void {
  abortHealthProbe();
  status = 'unknown';
  lastFailureAt = 0;
  consecutiveFailures = 0;
  recoveryEpoch = 0;
  listeners.clear();
  snapshot = Object.freeze({
    status,
    lastFailureAt,
    consecutiveFailures,
    recoveryEpoch,
  });
}

ensureEnvironmentListeners();
registerMusicSafetyCleanup(abortHealthProbe);
