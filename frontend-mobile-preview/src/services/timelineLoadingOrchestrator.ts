/** Pure Fresh-First feed composition, pending-post buffering, and bounded 100+ creator refresh queue. */

import {
  sortTimelinePostsByPublication,
  timelinePostSourceKey,
  type TimelinePost,
} from '../components/profile-hub/timeline/timelineModel';

export const TIMELINE_REFRESH_CONCURRENCY = 2;
export const TIMELINE_CREATOR_COOLDOWN_MS = 5 * 60 * 1000;

export interface PrioritizedQueueOptions<T> {
  items: T[];
  concurrency?: number;
  cooldownMs?: number;
  now?: number;
  force?: boolean;
  getRefreshedAt?: (item: T) => number | undefined;
  signal?: AbortSignal;
  beforeItem?: (workerIndex: number, signal?: AbortSignal, shouldContinue?: () => boolean) => Promise<void>;
  onDrain?: () => void;
  worker: (item: T) => Promise<void>;
}

export interface PrioritizedQueueResult {
  completedCount: number;
  skippedCooldownCount: number;
  maxObservedConcurrency: number;
}

/**
 * Execute an async refresh queue with bounded concurrency (default 5) and per-creator cooldown
 * so scaling to 100+ integrated sources/creators never starves the event loop or hammers backends.
 */
export async function runPrioritizedRefreshQueue<T>({
  items,
  concurrency = TIMELINE_REFRESH_CONCURRENCY,
  cooldownMs = TIMELINE_CREATOR_COOLDOWN_MS,
  now = Date.now(),
  force = false,
  getRefreshedAt,
  signal,
  beforeItem,
  onDrain,
  worker,
}: PrioritizedQueueOptions<T>): Promise<PrioritizedQueueResult> {
  if (signal?.aborted || items.length === 0) {
    return { completedCount: 0, skippedCooldownCount: 0, maxObservedConcurrency: 0 };
  }

  let skippedCooldownCount = 0;
  const pending: T[] = [];
  for (const item of items) {
    if (!force && cooldownMs > 0 && getRefreshedAt) {
      const lastRefreshed = getRefreshedAt(item) || 0;
      if (lastRefreshed > 0 && now - lastRefreshed < cooldownMs) {
        skippedCooldownCount += 1;
        continue;
      }
    }
    pending.push(item);
  }

  if (pending.length === 0) {
    return { completedCount: 0, skippedCooldownCount, maxObservedConcurrency: 0 };
  }

  const limit = Math.max(1, Math.min(Math.floor(concurrency), 6, pending.length));
  let cursor = 0;
  let active = 0;
  let maxObservedConcurrency = 0;
  let completedCount = 0;

  const hasRemaining = () => !signal?.aborted && cursor < pending.length;

  const runWorker = async (workerIndex: number) => {
    while (hasRemaining()) {
      if (beforeItem) {
        await beforeItem(workerIndex, signal, hasRemaining);
        if (!hasRemaining()) {
          onDrain?.();
          return;
        }
      }
      const idx = cursor;
      cursor += 1;
      if (cursor >= pending.length) {
        onDrain?.();
      }
      const item = pending[idx];
      if (!item) continue;
      active += 1;
      if (active > maxObservedConcurrency) {
        maxObservedConcurrency = active;
      }
      try {
        await worker(item);
        completedCount += 1;
      } catch {
        // Worker failures remain isolated per creator/source
      } finally {
        active -= 1;
      }
    }
    onDrain?.();
  };

  await Promise.all(Array.from({ length: limit }, (_unused, workerIndex) => runWorker(workerIndex)));
  return { completedCount, skippedCooldownCount, maxObservedConcurrency };
}

function canonicalPostKey(post: TimelinePost): string {
  const urlKey = post.originalUrl ? timelinePostSourceKey(post.originalUrl) : '';
  return urlKey || post.id;
}

/**
 * Compose the Fresh-First timeline:
 *  - Fresh posts are sorted newest-first at the top.
 *  - Previously cached backfill posts are deduplicated against fresh posts and placed STRICTLY below.
 */
export function composeFreshFirstFeed(
  freshPosts: TimelinePost[],
  cachedPosts: TimelinePost[],
): TimelinePost[] {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();

  const dedupeSorted = (list: TimelinePost[]): TimelinePost[] => {
    const out: TimelinePost[] = [];
    for (const post of sortTimelinePostsByPublication(list)) {
      if (!post?.id || seenIds.has(post.id)) continue;
      const ckey = canonicalPostKey(post);
      if (ckey && seenKeys.has(ckey)) continue;
      seenIds.add(post.id);
      if (ckey) seenKeys.add(ckey);
      out.push(post);
    }
    return out;
  };

  const sortedFresh = dedupeSorted(freshPosts);
  const sortedCached = dedupeSorted(cachedPosts);
  return [...sortedFresh, ...sortedCached];
}

/**
 * Extract only genuinely unseen posts discovered in background refreshes after the feed already opened,
 * sorted newest-first for the pending notification pill ("^ X novos posts").
 */
export function computePendingNewPosts(
  visiblePosts: TimelinePost[],
  incomingPosts: TimelinePost[],
): TimelinePost[] {
  const existingIds = new Set<string>();
  const existingKeys = new Set<string>();
  for (const post of visiblePosts) {
    if (!post?.id) continue;
    existingIds.add(post.id);
    const ckey = canonicalPostKey(post);
    if (ckey) existingKeys.add(ckey);
  }

  const unseen: TimelinePost[] = [];
  for (const post of incomingPosts) {
    if (!post?.id || existingIds.has(post.id)) continue;
    const ckey = canonicalPostKey(post);
    if (ckey && existingKeys.has(ckey)) continue;
    existingIds.add(post.id);
    if (ckey) existingKeys.add(ckey);
    unseen.push(post);
  }
  return sortTimelinePostsByPublication(unseen);
}
