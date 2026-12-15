/**
 * sessionBufferTracker.ts
 *
 * Session-scoped, RAM-only tracker of buffered video percentage ranges.
 * Preserves multi-range buffered segments across seeks (e.g. buffering 80%-100%,
 * then seeking back to 0%-10% keeps both [0, 10] and [80, 100] visible) and
 * across in-session navigation (e.g. Related Video -> Back).
 *
 * Strictly in-memory (Map capped at 64 LRU entries, zero disk/localStorage I/O);
 * cleared automatically on page reload or explicitly via clearSessionBufferedRanges()
 * (such as when Safe Mode locks).
 */

import { normalizeComparableStreamUrl } from './videoPlayerCore';

export interface BufferedPercentRange {
  /** Start percentage of the buffered segment (0..100). */
  start: number;
  /** End percentage of the buffered segment (0..100). */
  end: number;
}

export interface BufferedTimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface BufferReadableVideo {
  duration?: number;
  buffered?: BufferedTimeRangesLike;
}

export const MAX_SESSION_BUFFER_ENTRIES = 64;
export const BUFFER_RANGE_QUANTIZATION_STEP = 0.5;
export const BUFFER_RANGE_MERGE_TOLERANCE = 0.5;

const sessionBufferedRanges = new Map<string, BufferedPercentRange[]>();

/**
 * Clamps a percentage to [0, 100] and quantizes to the nearest 0.5% step
 * to prevent noisy React state updates on sub-pixel buffer ticks.
 */
export function quantizeBufferedPercent(
  value: number,
  step = BUFFER_RANGE_QUANTIZATION_STEP
): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  if (step <= 0) return clamped;
  return Math.min(100, Math.max(0, Math.round(clamped / step) * step));
}

/**
 * Normalizes, quantizes (0.5%), sorts, and merges overlapping or adjacent
 * percentage intervals (within `mergeTolerance`, default 0.5%).
 */
export function mergeBufferedPercentRanges(
  ranges: readonly BufferedPercentRange[],
  mergeTolerance = BUFFER_RANGE_MERGE_TOLERANCE
): BufferedPercentRange[] {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];

  const normalized: BufferedPercentRange[] = [];
  for (const r of ranges) {
    if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
    const rawStart = Math.min(100, Math.max(0, r.start));
    const rawEnd = Math.min(100, Math.max(0, r.end));
    if (rawEnd <= rawStart) continue;

    const qStart = quantizeBufferedPercent(rawStart);
    let qEnd = quantizeBufferedPercent(rawEnd);
    if (qEnd <= qStart) {
      qEnd = Math.min(100, qStart + BUFFER_RANGE_QUANTIZATION_STEP);
    }
    if (qEnd > qStart) {
      normalized.push({ start: qStart, end: qEnd });
    }
  }

  if (normalized.length === 0) return [];

  normalized.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));

  const merged: BufferedPercentRange[] = [normalized[0]];
  for (let i = 1; i < normalized.length; i++) {
    const next = normalized[i];
    const last = merged[merged.length - 1];
    if (next.start <= last.end + mergeTolerance) {
      if (next.end > last.end) {
        last.end = next.end;
      }
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }

  return merged;
}

/**
 * Structural equality check for quantized buffered range arrays.
 */
export function areBufferedRangesEqual(
  a: readonly BufferedPercentRange[] | undefined,
  b: readonly BufferedPercentRange[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].start !== b[i].start || a[i].end !== b[i].end) return false;
  }
  return true;
}

/**
 * Extracts all `video.buffered` TimeRanges as normalized, merged percentage intervals.
 */
export function extractVideoBufferedRanges(
  video: BufferReadableVideo | null | undefined,
  fallbackDuration: number
): BufferedPercentRange[] {
  if (!video || !video.buffered) return [];
  const dur =
    typeof video.duration === 'number' && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : fallbackDuration;
  if (!Number.isFinite(dur) || dur <= 0) return [];

  let len = 0;
  try {
    len = video.buffered.length;
  } catch {
    return [];
  }
  if (len <= 0) return [];

  const raw: BufferedPercentRange[] = [];
  for (let i = 0; i < len; i++) {
    try {
      const startSec = video.buffered.start(i);
      const endSec = video.buffered.end(i);
      if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
        raw.push({
          start: (startSec / dur) * 100,
          end: (endSec / dur) * 100,
        });
      }
    } catch {
      // Ignore transient IndexSizeError if TimeRanges mutates mid-read.
    }
  }

  return mergeBufferedPercentRanges(raw);
}

const TRANSIENT_SESSION_QUERY_PARAMS = new Set([
  '_t',
  '_retry',
  'retry',
  'cb',
  'cachebust',
  'cache_bust',
  'nocache',
]);

function stripTransientQueryTokens(urlStr: string): string {
  if (!urlStr.includes('?')) return urlStr;
  try {
    const isRelative = urlStr.startsWith('/');
    const parsed = new URL(urlStr, 'http://localhost');
    let changed = false;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRANSIENT_SESSION_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
        changed = true;
      }
    }
    if (!changed) return urlStr;
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    const search = parsed.search || '';
    const hash = parsed.hash || '';
    return isRelative
      ? `${cleanPath}${search}${hash}`
      : `${parsed.origin.toLowerCase()}${cleanPath}${search}${hash}`;
  } catch {
    return urlStr;
  }
}

/**
 * Normalizes a video identifier or URL into a stable session cache key,
 * stripping transient retry/cache-buster query tokens (_t, retry, cb, etc.)
 * while preserving video identity parameters (v, viewkey, id, url).
 */
export function normalizeSessionBufferKey(rawKey?: string | null): string {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/')
  ) {
    const comparable = normalizeComparableStreamUrl(trimmed) || trimmed;
    return stripTransientQueryTokens(comparable);
  }
  return trimmed;
}

/**
 * Returns the cached session buffered ranges for a video key (or empty array).
 */
export function getSessionBufferedRanges(videoKey?: string | null): BufferedPercentRange[] {
  const key = normalizeSessionBufferKey(videoKey);
  if (!key) return [];
  const cached = sessionBufferedRanges.get(key);
  if (!cached || cached.length === 0) return [];
  // Refresh LRU recency
  sessionBufferedRanges.delete(key);
  sessionBufferedRanges.set(key, cached);
  return cached.map((r) => ({ start: r.start, end: r.end }));
}

/**
 * Unions newly observed buffered ranges with any previously loaded ranges
 * for `videoKey` during the current browser session, enforcing the 64-entry LRU cap.
 */
export function recordSessionBufferedRanges(
  videoKey: string | null | undefined,
  liveRanges: readonly BufferedPercentRange[]
): BufferedPercentRange[] {
  const normalizedLive = mergeBufferedPercentRanges(liveRanges);
  const key = normalizeSessionBufferKey(videoKey);
  if (!key) return normalizedLive;

  const existing = sessionBufferedRanges.get(key) || [];
  const unioned = mergeBufferedPercentRanges([...existing, ...normalizedLive]);

  if (unioned.length > 0) {
    sessionBufferedRanges.delete(key);
    sessionBufferedRanges.set(key, unioned);
    while (sessionBufferedRanges.size > MAX_SESSION_BUFFER_ENTRIES) {
      const oldestKey = sessionBufferedRanges.keys().next().value;
      if (oldestKey === undefined) break;
      sessionBufferedRanges.delete(oldestKey);
    }
  }

  return unioned.map((r) => ({ start: r.start, end: r.end }));
}

/**
 * Convenience helper: extracts live ranges from `<video>` and unions them into
 * the session RAM cache for `videoKey`.
 */
export function computeSessionBufferedRanges(
  video: BufferReadableVideo | null | undefined,
  fallbackDuration: number,
  videoKey?: string | null
): BufferedPercentRange[] {
  const live = extractVideoBufferedRanges(video, fallbackDuration);
  return recordSessionBufferedRanges(videoKey, live);
}

/**
 * Clears all session-scoped buffered range entries from RAM.
 * Invoked during Safe Mode teardown or test cleanup.
 */
export function clearSessionBufferedRanges(): void {
  sessionBufferedRanges.clear();
}

/**
 * Returns the number of video entries currently tracked in the session RAM cache.
 */
export function getSessionBufferedEntryCount(): number {
  return sessionBufferedRanges.size;
}
