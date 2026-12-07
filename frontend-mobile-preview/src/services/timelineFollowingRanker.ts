import {
  TimelinePost,
  publicationTieBreakTime,
  resolveCachedPostPlatform,
  timelinePublicationTime,
} from '../components/profile-hub/timeline/timelineModel';

export interface FollowingRankConfig {
  /** RRF smoothing constant (Cormack, Clarke & Büttcher, SIGIR 2009). */
  rrfK: number;
  /** Half-life (ms) for verified publication timestamps. */
  freshnessHalfLifeMs: number;
  /** Half-life (ms) for newly discovered items on undated sources. */
  incrementalHalfLifeMs: number;
  /** Weight of verified publication freshness boost. */
  freshnessWeight: number;
  /** Weight of incremental discovery freshness boost. */
  incrementalWeight: number;
  /** Gentle prior for top ordinal items on undated backfill sources. */
  ordinalPriorWeight: number;
  /** Decay constant (in ranks) for ordinal prior. */
  ordinalDecayTau: number;
  /** Sliding diversity window size (MMR). */
  windowSize: number;
  /** MMR penalty per appearance of the same source in the active window. */
  sourceWindowPenalty: number;
  /** MMR penalty per appearance of the same creator in the active window. */
  creatorWindowPenalty: number;
  /** Hard cap on consecutive posts from the same source when >=2 sources have items. */
  maxConsecutiveSameSource: number;
  /** Hard cap on consecutive posts from the same creator when >=2 creators have items. */
  maxConsecutiveSameCreator: number;
}

export const DEFAULT_FOLLOWING_RANK_CONFIG: FollowingRankConfig = {
  rrfK: 60,
  freshnessHalfLifeMs: 48 * 60 * 60 * 1000,
  incrementalHalfLifeMs: 36 * 60 * 60 * 1000,
  freshnessWeight: 0.028,
  incrementalWeight: 0.024,
  ordinalPriorWeight: 0.010,
  ordinalDecayTau: 6,
  windowSize: 6,
  sourceWindowPenalty: 0.0085,
  creatorWindowPenalty: 0.0045,
  maxConsecutiveSameSource: 2,
  maxConsecutiveSameCreator: 1,
};

export interface FollowingRankOptions {
  activeSource?: string;
  creatorSites?: ReadonlyMap<string, string | undefined>;
  now?: number;
  config?: Partial<FollowingRankConfig>;
}

export interface FollowingFairnessMetrics {
  totalPosts: number;
  activeSources: number;
  sourceCoverageAt10: number;
  sourceCoverageAt20: number;
  maxConsecutiveSameSource: number;
  intraSourceInversions: number;
}

function resolvePostSourceKey(
  post: TimelinePost,
  creatorSites?: ReadonlyMap<string, string | undefined>,
): string {
  const hint = creatorSites?.get(post.creatorId);
  const resolved = resolveCachedPostPlatform(post, hint);
  const clean = (resolved || post.source || '').trim().toLowerCase();
  return clean || 'generic';
}

function compareIntraSourcePosts(a: TimelinePost, b: TimelinePost): number {
  const pubA = timelinePublicationTime(a);
  const pubB = timelinePublicationTime(b);

  if (pubA !== null && pubB !== null) {
    if (pubB !== pubA) return pubB - pubA;
    const tieA = publicationTieBreakTime(a);
    const tieB = publicationTieBreakTime(b);
    if (tieA !== null && tieB !== null && tieB !== tieA) return tieB - tieA;
  } else if (pubA !== null || pubB !== null) {
    // Within the same source, verified publication timestamps precede undated items,
    // except when an undated item is a fresh incremental discovery newer than pubA/pubB.
    const incA = a.isIncrementalDiscovery && typeof a.firstSeenAt === 'number' && Number.isFinite(a.firstSeenAt) ? a.firstSeenAt : null;
    const incB = b.isIncrementalDiscovery && typeof b.firstSeenAt === 'number' && Number.isFinite(b.firstSeenAt) ? b.firstSeenAt : null;
    const effA = pubA ?? incA;
    const effB = pubB ?? incB;
    if (effA !== null && effB !== null && effB !== effA) return effB - effA;
    if (effA !== null && effB === null) return -1;
    if (effA === null && effB !== null) return 1;
  } else {
    // Both lack verified publication dates: prefer incremental discoveries by firstSeenAt DESC.
    const incA = a.isIncrementalDiscovery && typeof a.firstSeenAt === 'number' && Number.isFinite(a.firstSeenAt) ? a.firstSeenAt : null;
    const incB = b.isIncrementalDiscovery && typeof b.firstSeenAt === 'number' && Number.isFinite(b.firstSeenAt) ? b.firstSeenAt : null;
    if (incA !== null && incB !== null && incB !== incA) return incB - incA;
    if (incA !== null && incB === null) return -1;
    if (incA === null && incB !== null) return 1;
  }

  // Next, preserve source ordinal (0 = newest/top of creator listing).
  const ordA = typeof a.sourceOrdinal === 'number' && Number.isFinite(a.sourceOrdinal) ? a.sourceOrdinal : Number.MAX_SAFE_INTEGER;
  const ordB = typeof b.sourceOrdinal === 'number' && Number.isFinite(b.sourceOrdinal) ? b.sourceOrdinal : Number.MAX_SAFE_INTEGER;
  if (ordA !== ordB) return ordA - ordB;

  // Deterministic final tie-breaker by ID.
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function computeBaseScore(
  post: TimelinePost,
  rank1Based: number,
  now: number,
  cfg: FollowingRankConfig,
): number {
  const rrf = 1 / (cfg.rrfK + rank1Based);

  const pubTime = timelinePublicationTime(post);
  if (pubTime !== null) {
    const ageMs = Math.max(0, now - pubTime);
    const freshness = cfg.freshnessWeight * Math.exp((-Math.LN2 * ageMs) / cfg.freshnessHalfLifeMs);
    return rrf + freshness;
  }

  if (
    post.isIncrementalDiscovery &&
    typeof post.firstSeenAt === 'number' &&
    Number.isFinite(post.firstSeenAt)
  ) {
    const ageMs = Math.max(0, now - post.firstSeenAt);
    const incFreshness =
      cfg.incrementalWeight * Math.exp((-Math.LN2 * ageMs) / cfg.incrementalHalfLifeMs);
    return rrf + incFreshness;
  }

  const ordinalPrior =
    cfg.ordinalPriorWeight * Math.exp(-(rank1Based - 1) / Math.max(1, cfg.ordinalDecayTau));
  return rrf + ordinalPrior;
}

interface SourceQueue {
  sourceKey: string;
  items: TimelinePost[];
  cursor: number;
  lastPickedAt: number;
}

/**
 * Multi-source agnostic Following feed ranker.
 *
 * Guarantees:
 * 1. Zero hardcoded source names.
 * 2. Strict intra-source ordering (FIFO per source => Kendall Tau = 1.0 within every source).
 * 3. Source & creator diversity via sliding window (MMR) + starvation guard (DetCons-inspired).
 * 4. Pure single-source ordering when activeSource !== 'all' or only 1 source is present.
 * 5. Deterministic output invariant to input array permutation.
 */
export function rankFollowingPosts(
  posts: readonly TimelinePost[],
  options: FollowingRankOptions = {},
): TimelinePost[] {
  if (posts.length <= 1) return [...posts];

  const cfg: FollowingRankConfig = {
    ...DEFAULT_FOLLOWING_RANK_CONFIG,
    ...(options.config || {}),
  };
  const now =
    typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const activeSource = (options.activeSource || 'all').trim().toLowerCase();

  // Stage 1: Group by canonical source key and sort strictly inside each source.
  const grouped = new Map<string, TimelinePost[]>();
  for (const post of posts) {
    const key = resolvePostSourceKey(post, options.creatorSites);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(post);
    else grouped.set(key, [post]);
  }

  // Fast path for single-source view or when only 1 source exists in the pool.
  if (activeSource !== 'all' || grouped.size <= 1) {
    const single = [...posts];
    single.sort(compareIntraSourcePosts);
    return single;
  }

  const queues: SourceQueue[] = [];
  const sortedSourceKeys = [...grouped.keys()].sort();
  for (const sourceKey of sortedSourceKeys) {
    const items = grouped.get(sourceKey)!;
    items.sort(compareIntraSourcePosts);
    queues.push({
      sourceKey,
      items,
      cursor: 0,
      lastPickedAt: -1,
    });
  }

  const totalCount = posts.length;
  const result: TimelinePost[] = [];
  const recentSources: string[] = [];
  const recentCreators: string[] = [];

  const countInRecent = (arr: string[], target: string): number => {
    let count = 0;
    for (let i = Math.max(0, arr.length - cfg.windowSize); i < arr.length; i++) {
      if (arr[i] === target) count++;
    }
    return count;
  };

  // Stage 2 & 3: Zero-allocation iterative FIFO selection with RRF + freshness + windowed MMR + starvation guard.
  const activeQueues: SourceQueue[] = [...queues];
  let trailingSourceKey = '';
  let trailingSourceRun = 0;
  let trailingCreatorId = '';
  let trailingCreatorRun = 0;

  for (let slot = 0; slot < totalCount; slot++) {
    const activeCount = activeQueues.length;
    if (activeCount === 0) break;

    if (activeCount === 1) {
      const only = activeQueues[0];
      while (only.cursor < only.items.length) {
        result.push(only.items[only.cursor++]);
      }
      break;
    }

    const starvationThreshold = Math.max(activeCount, Math.ceil(activeCount * 1.5));

    // Single pass over active queues computing eligibility tier (0..3) and effective score:
    // Priority hierarchy: sourceCap -> creatorCap -> starvationGuard -> effScore -> deterministic tie-break.
    let bestIdx = 0;
    let bestTier = -1;
    let bestScore = -Infinity;
    let bestSourceKey = '';
    let bestPostId = '';

    for (let i = 0; i < activeCount; i++) {
      const q = activeQueues[i];
      const head = q.items[q.cursor];
      const passesSourceCap =
        q.sourceKey !== trailingSourceKey || trailingSourceRun < cfg.maxConsecutiveSameSource;
      const passesCreatorCap =
        head.creatorId !== trailingCreatorId || trailingCreatorRun < cfg.maxConsecutiveSameCreator;
      const isStarved =
        q.lastPickedAt < 0
          ? slot >= activeCount
          : slot - q.lastPickedAt >= starvationThreshold;

      // Tier bitmask: bit 2 = passesSourceCap, bit 1 = passesCreatorCap, bit 0 = isStarved
      const tier = (passesSourceCap ? 4 : 0) | (passesCreatorCap ? 2 : 0) | (isStarved ? 1 : 0);

      if (tier < bestTier) continue;

      const rank1Based = q.cursor + 1;
      const base = computeBaseScore(head, rank1Based, now, cfg);
      const srcPenalty = cfg.sourceWindowPenalty * countInRecent(recentSources, q.sourceKey);
      const crPenalty = cfg.creatorWindowPenalty * countInRecent(recentCreators, head.creatorId);
      const effScore = base - srcPenalty - crPenalty;

      if (
        tier > bestTier ||
        effScore > bestScore + 1e-12 ||
        (Math.abs(effScore - bestScore) <= 1e-12 &&
          (q.sourceKey < bestSourceKey ||
            (q.sourceKey === bestSourceKey && head.id < bestPostId)))
      ) {
        bestIdx = i;
        bestTier = tier;
        bestScore = effScore;
        bestSourceKey = q.sourceKey;
        bestPostId = head.id;
      }
    }

    const bestQueue = activeQueues[bestIdx];
    const chosen = bestQueue.items[bestQueue.cursor++];
    bestQueue.lastPickedAt = slot;
    result.push(chosen);
    recentSources.push(bestQueue.sourceKey);
    recentCreators.push(chosen.creatorId);

    if (bestQueue.sourceKey === trailingSourceKey) {
      trailingSourceRun++;
    } else {
      trailingSourceKey = bestQueue.sourceKey;
      trailingSourceRun = 1;
    }
    if (chosen.creatorId === trailingCreatorId) {
      trailingCreatorRun++;
    } else {
      trailingCreatorId = chosen.creatorId;
      trailingCreatorRun = 1;
    }

    if (bestQueue.cursor >= bestQueue.items.length) {
      activeQueues.splice(bestIdx, 1);
    }
  }

  return result;
}

/**
 * Computes offline fairness & chronological fidelity metrics for regression tests.
 */
export function evaluateFollowingFairnessMetrics(
  rankedPosts: readonly TimelinePost[],
  creatorSites?: ReadonlyMap<string, string | undefined>,
): FollowingFairnessMetrics {
  const allSources = new Set<string>();
  const top10Sources = new Set<string>();
  const top20Sources = new Set<string>();

  let maxConsecutive = 0;
  let currentRun = 0;
  let prevSource = '';

  const bySource = new Map<string, TimelinePost[]>();

  rankedPosts.forEach((post, idx) => {
    const key = resolvePostSourceKey(post, creatorSites);
    allSources.add(key);
    if (idx < 10) top10Sources.add(key);
    if (idx < 20) top20Sources.add(key);

    if (key === prevSource) {
      currentRun++;
    } else {
      prevSource = key;
      currentRun = 1;
    }
    if (currentRun > maxConsecutive) maxConsecutive = currentRun;

    const list = bySource.get(key);
    if (list) list.push(post);
    else bySource.set(key, [post]);
  });

  let intraSourceInversions = 0;
  for (const [, list] of bySource.entries()) {
    const ideal = [...list].sort(compareIntraSourcePosts);
    for (let i = 0; i < list.length; i++) {
      if (list[i].id !== ideal[i].id) {
        intraSourceInversions++;
      }
    }
  }

  return {
    totalPosts: rankedPosts.length,
    activeSources: allSources.size,
    sourceCoverageAt10: top10Sources.size,
    sourceCoverageAt20: top20Sources.size,
    maxConsecutiveSameSource: maxConsecutive,
    intraSourceInversions,
  };
}
