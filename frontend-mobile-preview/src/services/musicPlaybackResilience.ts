/**
 * Streaming Resilience Engine (Phase 8 / U4 — Plan 3 §4.2 + Bounded Auto-Reconnect).
 *
 * - T-15s pre-resolution of next track's MediaAccess (eliminating 2-3s inter-track pauses)
 * - Bounded exponential-backoff auto-reconnect (`MAX_RECONNECT_ATTEMPTS = 4`) on stall/error
 *   with fresh stream URL refresh, cache-busting, generation guard, and clean exhaustion state
 * - Visibility (`visibilitychange` -> visible) and `online` recovery policy
 * - 300ms buffering debounce, 10s stall watchdog, and 12s resolving watchdog
 */

import type { MediaAccess } from '../types/musicCatalog';
import type { MusicQueueEntry } from '../types/musicHub';
import { getCatalogEpisodeActions, getCatalogSongActions } from './musicCatalogApi';

export const PRE_RESOLVE_LEAD_SECONDS = 15;
export const BUFFERING_DEBOUNCE_MS = 300;
export const STALL_WATCHDOG_MS = 10_000;
export const RESOLVING_WATCHDOG_MS = 12_000;
export const REFRESH_BACKOFF_MS = 500;

export const MAX_RECONNECT_ATTEMPTS = 4;
export const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 8_000;

interface CachedMediaAccess {
  access: MediaAccess;
  resolvedAt: number;
}

const preResolvedCache = new Map<string, CachedMediaAccess>();
const PRE_RESOLVE_TTL_MS = 120_000;

function entryCacheKey(entry: MusicQueueEntry): string | null {
  if (!entry.ref || entry.catalogOccurrence) return null;
  return `${entry.ref.provider}:${entry.ref.kind}:${entry.ref.id}`;
}

export function clearPreResolvedMediaCache(): void {
  preResolvedCache.clear();
}

export function invalidatePreResolvedAccess(id: string): void {
  const needle = (id || '').trim();
  if (!needle) return;
  const encoded = encodeURIComponent(needle);
  for (const [key, hit] of Array.from(preResolvedCache.entries())) {
    const streamPath = hit.access.stream_path || '';
    if (
      key === needle ||
      key.endsWith(`:${needle}`) ||
      streamPath.includes(needle) ||
      streamPath.includes(encoded)
    ) {
      preResolvedCache.delete(key);
    }
  }
}

export function getCachedPreResolvedAccess(
  entry: MusicQueueEntry,
  currentExternalId?: string | null,
): MediaAccess | null {
  const key = entryCacheKey(entry);
  if (!key) return null;
  const hit = preResolvedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.resolvedAt > PRE_RESOLVE_TTL_MS) {
    preResolvedCache.delete(key);
    return null;
  }
  const expectedExternalId =
    (currentExternalId && currentExternalId.trim()) ||
    (entry.ref && entry.ref.provider !== 'device' ? entry.ref.id : null);
  const streamPath = hit.access.stream_path;
  if (entry.kind === 'song' && entry.ref?.provider === 'youtube_music' && streamPath) {
    const expectedPath = `/api/music/stream/${encodeURIComponent(entry.ref.id)}`;
    if (streamPath.split(/[?#]/, 1)[0] !== expectedPath) {
      preResolvedCache.delete(key);
      return null;
    }
  }
  if (
    expectedExternalId &&
    streamPath &&
    !streamPath.includes(expectedExternalId) &&
    !streamPath.includes(encodeURIComponent(expectedExternalId))
  ) {
    preResolvedCache.delete(key);
    return null;
  }
  return hit.access;
}

export async function preResolveQueueEntry(entry: MusicQueueEntry): Promise<MediaAccess | null> {
  if (!entry.ref || entry.ref.provider === 'device') return null;
  const key = entryCacheKey(entry);
  if (!key) return null;
  const existing = getCachedPreResolvedAccess(entry);
  if (existing) return existing;

  try {
    const res =
      entry.kind === 'episode'
        ? await getCatalogEpisodeActions(entry.ref.provider, entry.ref.id)
        : await getCatalogSongActions(entry.ref.provider, entry.ref.id);
    preResolvedCache.set(key, { access: res.data, resolvedAt: Date.now() });
    return getCachedPreResolvedAccess(entry);
  } catch {
    return null;
  }
}

export async function silentRefreshRemoteStream(
  entry: MusicQueueEntry,
  expectedGeneration: number,
  getCurrentGeneration: () => number,
  backoffMs = REFRESH_BACKOFF_MS,
): Promise<MediaAccess | null> {
  if (!entry.ref || entry.ref.provider === 'device') return null;
  const key = entryCacheKey(entry);
  if (key) preResolvedCache.delete(key);

  if (backoffMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
    if (getCurrentGeneration() !== expectedGeneration) return null;
  }

  try {
    const res =
      entry.kind === 'episode'
        ? await getCatalogEpisodeActions(entry.ref.provider, entry.ref.id, { bypassCache: true })
        : await getCatalogSongActions(entry.ref.provider, entry.ref.id, { bypassCache: true });
    if (getCurrentGeneration() !== expectedGeneration) return null;
    if (key) preResolvedCache.set(key, { access: res.data, resolvedAt: Date.now() });
    return key ? getCachedPreResolvedAccess(entry) : null;
  } catch {
    return null;
  }
}

// ── Bounded Exponential-Backoff Reconnect Controller ──────────────────────────

export function computeReconnectDelayMs(
  attempt: number,
  baseDelayMs = RECONNECT_BASE_DELAY_MS,
  maxDelayMs = RECONNECT_MAX_DELAY_MS,
): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(maxDelayMs, baseDelayMs * Math.pow(2, n - 1));
}

export function appendCacheBustParam(
  url: string,
  attempt: number,
  nowMs = Date.now(),
  forceRefresh = true,
  hardRefresh = false,
): string {
  const [baseAndQuery, hash = ''] = url.split('#', 2);
  const [pathPart, queryPart = ''] = baseAndQuery.split('?', 2);
  const params = new URLSearchParams(queryPart);
  params.delete('r');
  params.set('_r', `${nowMs}_${attempt}`);
  if (forceRefresh) {
    params.set('refresh', '1');
    if (hardRefresh) {
      params.set('hard', '1');
    } else {
      params.delete('hard');
    }
  } else {
    params.delete('refresh');
    params.delete('hard');
  }
  const qs = params.toString();
  return `${pathPart}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
}

export type RecoveryTriggerAction = 'noop' | 'retry_immediate' | 'retry_immediate_reset';

/**
 * Returns true when playback has effectively reached EOF (e.g. `1:35 / -0:00` on iOS Safari)
 * so stall/waiting/reconnect handlers advance to the next track instead of reconnecting to EOF.
 */
export function isNearTrackEnd(
  currentTimeSec: number | null | undefined,
  durationSec: number | null | undefined,
  thresholdSec = 1.0,
): boolean {
  if (
    typeof currentTimeSec !== 'number' ||
    typeof durationSec !== 'number' ||
    !Number.isFinite(currentTimeSec) ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return false;
  }
  const effectiveThreshold = durationSec <= 5 ? Math.min(0.25, thresholdSec) : thresholdSec;
  return currentTimeSec >= Math.max(0, durationSec - effectiveThreshold);
}

export function evaluateRecoveryOnResume(input: {
  hasEntry: boolean;
  isRemoteStream: boolean;
  isOfflineOrLocked: boolean;
  isRemoteControlling: boolean;
  status: string;
  stalledSince: number | null;
  reconnectExhausted: boolean;
  audioPaused: boolean;
  audioEnded: boolean;
  trigger: 'visibility' | 'online';
}): RecoveryTriggerAction {
  if (
    !input.hasEntry ||
    !input.isRemoteStream ||
    input.isOfflineOrLocked ||
    input.isRemoteControlling ||
    input.audioEnded
  ) {
    return 'noop';
  }
  if (input.status === 'paused' || input.status === 'idle' || input.status === 'ended') {
    return 'noop';
  }
  const isStuck =
    input.stalledSince !== null ||
    input.reconnectExhausted ||
    input.status === 'error' ||
    input.status === 'buffering' ||
    input.status === 'resolving' ||
    (input.status === 'playing' && input.audioPaused && !input.audioEnded);

  if (!isStuck) return 'noop';
  if (input.trigger === 'online' || input.reconnectExhausted || input.status === 'error') {
    return 'retry_immediate_reset';
  }
  return 'retry_immediate';
}

export type ReconnectReason = 'stall' | 'error' | 'visibility' | 'online' | 'manual';

export interface BoundedReconnectCallbacks {
  onStateChange?: (state: { attempt: number; maxAttempts: number; exhausted: boolean }) => void;
  onExecuteAttempt: (ctx: {
    generation: number;
    attempt: number;
    maxAttempts: number;
    reason: ReconnectReason;
  }) => Promise<boolean> | boolean;
  onExhausted?: (ctx: { generation: number; maxAttempts: number; reason: ReconnectReason }) => void;
}

export interface BoundedReconnectOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface BoundedReconnectController {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly exhausted: boolean;
  readonly pendingOrInFlight: boolean;
  reset: (generation: number) => void;
  cancel: (clearState?: boolean) => void;
  markRecovered: (generation: number) => void;
  scheduleRetry: (
    generation: number,
    reason: ReconnectReason,
    opts?: { immediate?: boolean; resetAttempts?: boolean },
  ) => boolean;
}

export function createBoundedReconnectController(
  callbacks: BoundedReconnectCallbacks,
  options: BoundedReconnectOptions = {},
): BoundedReconnectController {
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_RECONNECT_ATTEMPTS);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? RECONNECT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? RECONNECT_MAX_DELAY_MS);
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));

  let currentGeneration = -1;
  let attempt = 0;
  let exhausted = false;
  let inFlight = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let token = 0;

  const cancelTimerOnly = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const emitState = () => {
    callbacks.onStateChange?.({ attempt, maxAttempts, exhausted });
  };

  const controller: BoundedReconnectController = {
    get attempt() {
      return attempt;
    },
    get maxAttempts() {
      return maxAttempts;
    },
    get exhausted() {
      return exhausted;
    },
    get pendingOrInFlight() {
      return inFlight || timerId !== null;
    },

    reset(generation: number) {
      token += 1;
      cancelTimerOnly();
      currentGeneration = generation;
      attempt = 0;
      exhausted = false;
      inFlight = false;
      emitState();
    },

    cancel(clearState = false) {
      token += 1;
      cancelTimerOnly();
      inFlight = false;
      if (clearState && (attempt !== 0 || exhausted)) {
        attempt = 0;
        exhausted = false;
        emitState();
      }
    },

    markRecovered(generation: number) {
      if (generation !== currentGeneration && currentGeneration !== -1) return;
      token += 1;
      cancelTimerOnly();
      attempt = 0;
      exhausted = false;
      inFlight = false;
      emitState();
    },

    scheduleRetry(generation: number, reason: ReconnectReason, opts = {}) {
      if (currentGeneration !== generation) {
        currentGeneration = generation;
        attempt = 0;
        exhausted = false;
        cancelTimerOnly();
        inFlight = false;
      }

      if (opts.resetAttempts) {
        token += 1;
        cancelTimerOnly();
        attempt = 0;
        exhausted = false;
        inFlight = false;
      }

      if (inFlight || timerId !== null) {
        return false;
      }

      if (attempt >= maxAttempts) {
        if (!exhausted) {
          exhausted = true;
          emitState();
        }
        callbacks.onExhausted?.({ generation, maxAttempts, reason });
        return false;
      }

      attempt += 1;
      exhausted = false;
      emitState();

      const delayMs = opts.immediate ? 0 : computeReconnectDelayMs(attempt, baseDelayMs, maxDelayMs);
      const myToken = ++token;
      const myAttempt = attempt;

      const run = () => {
        timerId = null;
        if (myToken !== token || currentGeneration !== generation) return;
        inFlight = true;
        Promise.resolve(
          callbacks.onExecuteAttempt({
            generation,
            attempt: myAttempt,
            maxAttempts,
            reason,
          }),
        )
          .then((ok) => {
            if (myToken !== token || currentGeneration !== generation) return;
            inFlight = false;
            if (!ok) {
              // The attempt failed immediately (e.g. URL refresh failed) -> schedule next bounded retry or exhaust
              controller.scheduleRetry(generation, reason);
            }
          })
          .catch(() => {
            if (myToken !== token || currentGeneration !== generation) return;
            inFlight = false;
            controller.scheduleRetry(generation, reason);
          });
      };

      if (delayMs === 0) {
        timerId = setTimer(run, 0);
      } else {
        timerId = setTimer(run, delayMs);
      }
      return true;
    },
  };

  return controller;
}
