/**
 * Bounded, iOS-Safari-Safe Audio Playback Cache & Proactive Next-Track Prefetcher.
 *
 * Strictly isolated from `musicOfflineDb.ts` (explicit offline downloads & ref-counting):
 * - Retains recently played and proactively prefetched remote tracks in a bounded LRU
 *   in-memory Blob/ObjectURL cache so navigating Previous or advancing to Next is instant
 *   with zero network re-fetch.
 * - Pin-counted ObjectURL lifecycle prevents premature revocation while a deck is playing
 *   and revokes evicted/cleared ObjectURLs deterministically to avoid iOS Safari memory leaks.
 * - Single-slot abortable prefetch coordinator avoids starving the active track's bandwidth
 *   and cancels immediately when the upcoming track, queue, shuffle/repeat, or mode changes.
 */

import type { MusicQueueEntry } from '../types/musicHub';
import { isIosWebKit } from './musicAudioGraph';
import { patchFragmentedMp4BlobIfNeeded } from './musicMp4DurationFix';

export const DEFAULT_PLAYBACK_CACHE_MAX_ENTRIES = 8;
export const DEFAULT_PLAYBACK_CACHE_MAX_BYTES_DESKTOP = 80 * 1024 * 1024; // 80 MB
export const DEFAULT_PLAYBACK_CACHE_MAX_BYTES_IOS = 48 * 1024 * 1024; // 48 MB
export const DEFAULT_PLAYBACK_CACHE_MAX_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MB

export interface PlaybackCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
  now?: () => number;
}

export interface AcquiredPlaybackCacheHit {
  key: string;
  url: string;
  byteSize: number;
  mimeType: string;
}

interface PlaybackCacheRecord {
  key: string;
  blob: Blob;
  byteSize: number;
  mimeType: string;
  objectUrl: string | null;
  pinCount: number;
  evicted: boolean;
  cachedAt: number;
}

/**
 * Canonical cache key for a queue entry so identical recordings/catalog occurrences
 * hit the cache across Previous/Next/re-queue without colliding across versions.
 */
export function getPlaybackCacheKey(entry: MusicQueueEntry | null | undefined): string | null {
  if (!entry) return null;
  if (entry.catalogOccurrence) {
    const a = entry.catalogOccurrence.audio;
    return `occ:${a.provider}:${a.id}:${a.version}:${a.edition_id ?? ''}`;
  }
  if (entry.ref && entry.ref.provider !== 'device' && entry.ref.id) {
    return `ref:${entry.ref.provider}:${entry.ref.kind}:${entry.ref.id}`;
  }
  if (entry.recording_id) {
    return `rec:${entry.recording_id}`;
  }
  return null;
}

/**
 * Resolves the next track that will play on natural track end, respecting:
 * repeat='one', sleepTimer='end_of_item', Layer 1 (userQueue), Layer 2 (contextQueue,
 * already shuffled when shuffle=true), repeat='all' cycle, and Layer 3 (autoplayQueue).
 */
export function getUpcomingQueueEntry(state: {
  currentEntry: MusicQueueEntry | null;
  userQueue: readonly MusicQueueEntry[];
  contextQueue: readonly MusicQueueEntry[];
  autoplayQueue: readonly MusicQueueEntry[];
  sessionHistory: readonly MusicQueueEntry[];
  repeat: 'off' | 'all' | 'one';
  sleepTimerMode: 'off' | 'duration' | 'end_of_item';
  autoplayEnabled: boolean;
}): MusicQueueEntry | null {
  if (!state.currentEntry) return null;
  if (state.repeat === 'one' || state.sleepTimerMode === 'end_of_item') return null;
  if (state.userQueue.length > 0) return state.userQueue[0];
  if (state.contextQueue.length > 0) return state.contextQueue[0];
  if (state.repeat === 'all') {
    if (state.sessionHistory.length > 0) {
      return state.sessionHistory[state.sessionHistory.length - 1];
    }
    return state.currentEntry;
  }
  if (state.autoplayEnabled && state.autoplayQueue.length > 0) {
    return state.autoplayQueue[0];
  }
  return null;
}

/**
 * Determines whether the currently active audio element has finished loading completely
 * (or is already playing from local offline/cached blob), so proactive next-track
 * prefetching will not compete for bandwidth with the active track.
 */
export function isAudioElementFullyLoaded(
  el: Pick<HTMLAudioElement, 'readyState' | 'duration' | 'buffered'> | null | undefined,
  opts: { isLocalOrCached?: boolean; fallbackDurationSec?: number | null } = {},
): boolean {
  if (opts.isLocalOrCached) return true;
  if (!el) return false;
  // HAVE_ENOUGH_DATA === 4
  if (el.readyState < 4) return false;
  const dur =
    Number.isFinite(el.duration) && el.duration > 0
      ? el.duration
      : (opts.fallbackDurationSec && opts.fallbackDurationSec > 0 ? opts.fallbackDurationSec : 0);
  if (dur <= 0 || !el.buffered || el.buffered.length === 0) return false;
  let maxBufferedEnd = 0;
  for (let i = 0; i < el.buffered.length; i += 1) {
    try {
      const end = el.buffered.end(i);
      if (Number.isFinite(end) && end > maxBufferedEnd) maxBufferedEnd = end;
    } catch {
      // Ignore out-of-range TimeRanges errors
    }
  }
  return maxBufferedEnd >= dur - 1.5 || maxBufferedEnd / dur >= 0.98;
}

/**
 * Determines whether it is safe to proactively prefetch the next track without starving
 * the active track's startup bandwidth. On iOS Safari, CoreMedia streams Range-206 in a
 * sliding window rather than eagerly buffering 98% upfront — waiting for 98% delays
 * prefetch until the phone is already locked. Starting once >= 15s is buffered ahead
 * (with readyState >= 4) ensures the next track is already cached in RAM for synchronous
 * lock-screen handoff on `ended`.
 */
export function isAudioElementReadyForPrefetch(
  el: Pick<HTMLAudioElement, 'readyState' | 'duration' | 'buffered' | 'currentTime'> | null | undefined,
  opts: { isLocalOrCached?: boolean; fallbackDurationSec?: number | null; aheadLeadSec?: number } = {},
): boolean {
  if (isAudioElementFullyLoaded(el, opts)) return true;
  if (!el || el.readyState < 4) return false;
  if (!el.buffered || el.buffered.length === 0) return false;
  const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
  const lead = opts.aheadLeadSec ?? 15;
  for (let i = 0; i < el.buffered.length; i += 1) {
    try {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (Number.isFinite(start) && Number.isFinite(end) && start <= cur + 1 && end - cur >= lead) {
        return true;
      }
    } catch {
      // Ignore out-of-range TimeRanges errors
    }
  }
  return false;
}

export class MusicPlaybackCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly createUrl: (blob: Blob) => string;
  private readonly revokeUrl: (url: string) => void;
  private readonly now: () => number;

  private readonly entries = new Map<string, PlaybackCacheRecord>();
  private readonly urlToRecord = new Map<string, PlaybackCacheRecord>();
  private totalBytes = 0;

  constructor(opts: PlaybackCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_PLAYBACK_CACHE_MAX_ENTRIES);
    const defaultMaxBytes = isIosWebKit()
      ? DEFAULT_PLAYBACK_CACHE_MAX_BYTES_IOS
      : DEFAULT_PLAYBACK_CACHE_MAX_BYTES_DESKTOP;
    this.maxTotalBytes = Math.max(1024 * 1024, opts.maxTotalBytes ?? defaultMaxBytes);
    this.maxEntryBytes = Math.max(1024, opts.maxEntryBytes ?? DEFAULT_PLAYBACK_CACHE_MAX_ENTRY_BYTES);
    this.createUrl = opts.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
    this.revokeUrl = opts.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
    this.now = opts.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get bytesUsed(): number {
    return this.totalBytes;
  }

  get maxSingleEntryBytes(): number {
    return this.maxEntryBytes;
  }

  has(key: string | null | undefined): boolean {
    if (!key) return false;
    return this.entries.has(key);
  }

  keys(): string[] {
    return Array.from(this.entries.keys());
  }

  put(key: string, blob: Blob): boolean {
    if (!key || !blob || blob.size <= 0 || blob.size > this.maxEntryBytes) {
      return false;
    }
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize);
      this.entries.delete(key);
      existing.evicted = true;
      this.maybeRevoke(existing);
    }

    const record: PlaybackCacheRecord = {
      key,
      blob,
      byteSize: blob.size,
      mimeType: blob.type || 'audio/mp4',
      objectUrl: null,
      pinCount: 0,
      evicted: false,
      cachedAt: this.now(),
    };
    this.entries.set(key, record);
    this.totalBytes += record.byteSize;
    this.evictIfNeeded();
    return true;
  }

  acquireUrl(key: string): AcquiredPlaybackCacheHit | null {
    const record = this.entries.get(key);
    if (!record) return null;
    // Touch LRU order (move to MRU)
    this.entries.delete(key);
    this.entries.set(key, record);

    if (!record.objectUrl) {
      record.objectUrl = this.createUrl(record.blob);
      this.urlToRecord.set(record.objectUrl, record);
    }
    record.pinCount += 1;
    return {
      key: record.key,
      url: record.objectUrl,
      byteSize: record.byteSize,
      mimeType: record.mimeType,
    };
  }

  releaseUrl(url: string | null | undefined): void {
    if (!url) return;
    const record = this.urlToRecord.get(url);
    if (!record) return;
    record.pinCount = Math.max(0, record.pinCount - 1);
    if (record.evicted) {
      this.maybeRevoke(record);
    } else {
      this.evictIfNeeded();
    }
  }

  delete(key: string): boolean {
    const record = this.entries.get(key);
    if (!record) return false;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - record.byteSize);
    record.evicted = true;
    this.maybeRevoke(record);
    return true;
  }

  clear(): void {
    for (const record of Array.from(this.entries.values())) {
      record.evicted = true;
      this.maybeRevoke(record);
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxTotalBytes) {
      return;
    }
    for (const [key, record] of Array.from(this.entries.entries())) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxTotalBytes) {
        break;
      }
      if (record.pinCount > 0) continue;
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - record.byteSize);
      record.evicted = true;
      this.maybeRevoke(record);
    }
  }

  private maybeRevoke(record: PlaybackCacheRecord): void {
    if (record.pinCount > 0 || !record.objectUrl) return;
    const url = record.objectUrl;
    record.objectUrl = null;
    this.urlToRecord.delete(url);
    try {
      this.revokeUrl(url);
    } catch {
      // Ignore already-revoked URL errors
    }
  }
}

export const DEFAULT_PREFETCH_MAX_RETRIES_PER_KEY = 2;
export const DEFAULT_PREFETCH_COOLDOWNS_MS: readonly number[] = [15_000, 45_000];

export interface PrefetchCoordinatorDeps {
  cache: MusicPlaybackCache;
  fetchImpl?: typeof fetch;
  normalizeBlob?: (blob: Blob) => Promise<Blob>;
  now?: () => number;
  maxRetriesPerKey?: number;
  retryCooldownsMs?: readonly number[];
}

interface ActivePrefetchJob {
  key: string;
  controller: AbortController;
  promise: Promise<boolean>;
}

interface FailedPrefetchState {
  count: number;
  nextAllowedAt: number;
}

export class MusicPrefetchCoordinator {
  private readonly cache: MusicPlaybackCache;
  private readonly fetchFn: typeof fetch;
  private readonly normalizeBlob: (blob: Blob) => Promise<Blob>;
  private readonly now: () => number;
  private readonly maxRetriesPerKey: number;
  private readonly retryCooldownsMs: readonly number[];

  private activeJob: ActivePrefetchJob | null = null;
  private readonly oversizedKeys = new Set<string>();
  private readonly failedAttempts = new Map<string, FailedPrefetchState>();

  constructor(deps: PrefetchCoordinatorDeps) {
    this.cache = deps.cache;
    this.fetchFn = deps.fetchImpl ?? ((input, init) => fetch(input, init));
    this.normalizeBlob = deps.normalizeBlob ?? patchFragmentedMp4BlobIfNeeded;
    this.now = deps.now ?? (() => Date.now());
    this.maxRetriesPerKey = Math.max(1, deps.maxRetriesPerKey ?? DEFAULT_PREFETCH_MAX_RETRIES_PER_KEY);
    this.retryCooldownsMs =
      deps.retryCooldownsMs && deps.retryCooldownsMs.length > 0
        ? deps.retryCooldownsMs
        : DEFAULT_PREFETCH_COOLDOWNS_MS;
  }

  get activeKey(): string | null {
    return this.activeJob?.key ?? null;
  }

  cancel(): void {
    if (!this.activeJob) return;
    const job = this.activeJob;
    this.activeJob = null;
    job.controller.abort();
  }

  reset(): void {
    this.cancel();
    this.oversizedKeys.clear();
    this.failedAttempts.clear();
  }

  isOversized(key: string | null | undefined): boolean {
    if (!key) return false;
    return this.oversizedKeys.has(key);
  }

  private canAttemptKey(key: string): boolean {
    if (this.oversizedKeys.has(key)) return false;
    const failed = this.failedAttempts.get(key);
    if (!failed) return true;
    if (failed.count >= this.maxRetriesPerKey) return false;
    return this.now() >= failed.nextAllowedAt;
  }

  private recordFailure(key: string): void {
    const prev = this.failedAttempts.get(key);
    const nextCount = (prev?.count ?? 0) + 1;
    const cooldownIdx = Math.min(nextCount - 1, this.retryCooldownsMs.length - 1);
    const cooldownMs = this.retryCooldownsMs[cooldownIdx] ?? 15_000;
    this.failedAttempts.set(key, {
      count: nextCount,
      nextAllowedAt: this.now() + cooldownMs,
    });
  }

  prefetch(
    entry: MusicQueueEntry,
    resolveUrl: (signal: AbortSignal) => Promise<string | null>,
    onProgress?: (ratio: number) => void,
  ): Promise<boolean> {
    const key = getPlaybackCacheKey(entry);
    if (!key) return Promise.resolve(false);
    if (typeof navigator !== 'undefined' && navigator.onLine === false && !this.cache.has(key)) {
      return Promise.resolve(false);
    }
    if (this.cache.has(key)) {
      this.failedAttempts.delete(key);
      try {
        onProgress?.(1);
      } catch {
        // Ignore progress callback errors
      }
      return Promise.resolve(true);
    }

    if (this.activeJob?.key === key) {
      return this.activeJob.promise;
    }

    if (!this.canAttemptKey(key)) {
      return Promise.resolve(false);
    }

    // Cancel any stale in-flight prefetch for a different track
    this.cancel();

    const controller = new AbortController();
    const { signal } = controller;

    const jobPromise = (async (): Promise<boolean> => {
      try {
        const url = await resolveUrl(signal);
        if (signal.aborted) return false;
        if (!url) {
          this.recordFailure(key);
          return false;
        }

        // Request Range: bytes=0- so upstream CDNs (e.g. YouTube googlevideo) serve at full
        // throughput instead of throttling un-ranged GETs to ~32 KB/s on older backend builds.
        const res = await this.fetchFn(url, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Range: 'bytes=0-' },
          signal,
        });
        if (signal.aborted) {
          void res.body?.cancel?.().catch(() => undefined);
          return false;
        }
        if (!res.ok) {
          void res.body?.cancel?.().catch(() => undefined);
          this.recordFailure(key);
          return false;
        }

        // Never cache a truncated/oversized slice as a full track when upstream returns 206.
        let expectedTotalFromRange = NaN;
        if (res.status === 206) {
          const cr = res.headers?.get?.('content-range')?.trim() ?? '';
          const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(cr);
          if (match) {
            const start = Number(match[1]);
            const end = Number(match[2]);
            const total = Number(match[3]);
            if (Number.isFinite(total) && total > this.cache.maxSingleEntryBytes) {
              void res.body?.cancel?.().catch(() => undefined);
              this.oversizedKeys.add(key);
              this.failedAttempts.delete(key);
              return false;
            }
            if (start !== 0 || !Number.isFinite(total) || total <= 0 || end + 1 !== total) {
              void res.body?.cancel?.().catch(() => undefined);
              this.recordFailure(key);
              return false;
            }
            expectedTotalFromRange = total;
          } else {
            void res.body?.cancel?.().catch(() => undefined);
            this.recordFailure(key);
            return false;
          }
        }

        const clHeader = res.headers?.get?.('content-length');
        const parsedCl = clHeader && clHeader.trim() !== '' ? Number(clHeader) : NaN;
        const contentLength =
          Number.isFinite(parsedCl) && parsedCl > 0 ? parsedCl : expectedTotalFromRange;
        if (Number.isFinite(contentLength) && contentLength > this.cache.maxSingleEntryBytes) {
          void res.body?.cancel?.().catch(() => undefined);
          this.oversizedKeys.add(key);
          this.failedAttempts.delete(key);
          return false;
        }

        let rawBlob: Blob;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          let lastReportedRatio = -1;
          while (true) {
            const { done, value } = await reader.read();
            if (signal.aborted) {
              void reader.cancel().catch(() => undefined);
              return false;
            }
            if (done) break;
            if (value && value.byteLength > 0) {
              received += value.byteLength;
              if (received > this.cache.maxSingleEntryBytes) {
                void reader.cancel().catch(() => undefined);
                this.oversizedKeys.add(key);
                this.failedAttempts.delete(key);
                return false;
              }
              chunks.push(value);
              if (onProgress && Number.isFinite(contentLength) && contentLength > 0) {
                const ratio = Math.min(0.99, received / contentLength);
                if (ratio - lastReportedRatio >= 0.015) {
                  lastReportedRatio = ratio;
                  try {
                    onProgress(ratio);
                  } catch {
                    // Ignore progress callback errors
                  }
                }
              }
            }
          }
          const mimeType = res.headers?.get?.('content-type') || 'audio/mp4';
          rawBlob = new Blob(chunks as BlobPart[], { type: mimeType });
        } else {
          rawBlob = await res.blob();
        }

        if (signal.aborted) return false;
        if (!rawBlob || rawBlob.size <= 0) {
          this.recordFailure(key);
          return false;
        }
        if (rawBlob.size > this.cache.maxSingleEntryBytes) {
          this.oversizedKeys.add(key);
          this.failedAttempts.delete(key);
          return false;
        }
        if (Number.isFinite(contentLength) && contentLength > 0 && rawBlob.size !== contentLength) {
          this.recordFailure(key);
          return false;
        }

        const normalized = await this.normalizeBlob(rawBlob);
        if (signal.aborted) return false;

        const stored = this.cache.put(key, normalized);
        if (stored) {
          this.failedAttempts.delete(key);
          try {
            onProgress?.(1);
          } catch {
            // Ignore progress callback errors
          }
        } else {
          this.recordFailure(key);
        }
        return stored;
      } catch {
        // Never penalize intentional aborts when queue/track changes
        if (!signal.aborted) {
          this.recordFailure(key);
        }
        return false;
      } finally {
        if (this.activeJob?.controller === controller) {
          this.activeJob = null;
        }
      }
    })();

    this.activeJob = { key, controller, promise: jobPromise };
    return jobPromise;
  }
}

export const musicPlaybackCache = new MusicPlaybackCache();
export const musicPrefetchCoordinator = new MusicPrefetchCoordinator({
  cache: musicPlaybackCache,
});
