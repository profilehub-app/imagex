/**
 * Explainable Local-First Recommendation Engine R1 (Phase 8 / F4 — Plan 2 §8 R1).
 *
 * Pure deterministic TypeScript — zero ML dependencies, zero remote POSTs, offline-capable.
 * Target performance: < 100ms p95 for 500 candidates.
 *
 * Signals & weights (90-day rolling window, decay 2^(-days/30), max 2 listens/day/track):
 *   like: +4 (undone by unlike), save_album/follow_artist: +3,
 *   add_to_playlist: +2, complete_listen (>=70%): +2, early_skip (<=15s): -2.
 *
 * Score = 0.40*artistAffinity + 0.20*genreAffinity + 0.20*editorialProximity
 *       + 0.10*novelty + 0.10*editorialRelevance  (weights redistributed if signals missing).
 */

import type { Song } from '../types/musicCatalog';
import type { ListeningEventRecord, RecommendationFeedbackRecord } from '../types/musicHub';

const MS_PER_DAY = 86_400_000;
const WINDOW_DAYS = 90;
const HALF_LIFE_DAYS = 30;

export type R1ReasonKey =
  | 'because_you_like_artist'
  | 'because_you_listen_genre'
  | 'related_to_library'
  | 'new_discovery'
  | 'library_pick'
  | 'catalog_pick'
  | 'editorial_pick';

export interface R1Candidate {
  id: string;
  refKey: string;
  kind: 'song'; // Podcasts/episodes NEVER enter music R1 recommendations
  song: Song;
  artistNames: string[];
  genres: string[];
  releaseId: string | null;
  explicit: boolean | null;
  fromLibrary?: boolean;
  fromCatalogSearch?: boolean;
  editorialRankIndex?: number;
  editorialTotal?: number;
  seedProximityRank?: number;
  seedProximityTotal?: number;
  seedLabel?: string | null;
}

export interface R1ScoredItem {
  candidate: R1Candidate;
  score: number;
  reasonKey: R1ReasonKey;
  reasonParam: string | null;
}

export interface R1RankingOptions {
  nowMs?: number;
  events: readonly ListeningEventRecord[];
  listenedEntityIds?: ReadonlySet<string>;
  knownTrackIds?: ReadonlySet<string>;
  knownTrackFingerprints?: ReadonlySet<string>;
  excludeKnownTracks?: boolean;
  feedback?: Record<string, RecommendationFeedbackRecord>;
  explicitFilter?: 'allow' | 'hide_strict';
  onboardingGenres?: readonly string[];
  limit?: number;
}

function norm(s: string): string {
  return (s || '').trim().toLowerCase();
}

export function normalizeRecommendationTrackKey(title: string, primaryArtist: string): string {
  const cleanPart = (raw: string): string =>
    (raw || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s*\[[^\]]*\]\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const t = cleanPart(title);
  const a = cleanPart(primaryArtist);
  return t && a ? `${t}::${a}` : '';
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function dayBucket(tsMs: number): number {
  return Math.floor(tsMs / MS_PER_DAY);
}

/**
 * Compute decayed artist & genre affinity maps from 90-day listening events.
 */
export function buildTasteAffinity(
  events: readonly ListeningEventRecord[],
  nowMs: number,
  onboardingGenres: readonly string[] = [],
): {
  artistAffinity: Map<string, number>;
  genreAffinity: Map<string, number>;
  topArtistDisplay: Map<string, string>;
  hasPersonalSignals: boolean;
} {
  const artistRaw = new Map<string, number>();
  const genreRaw = new Map<string, number>();
  const topArtistDisplay = new Map<string, string>();
  const listensPerEntityDay = new Map<string, number>();
  const cutoff = nowMs - WINDOW_DAYS * MS_PER_DAY;

  // Track active likes so unlike cancels the original +4 contribution
  const sorted = [...events]
    .filter((ev) => ev.occurred_at >= cutoff)
    .sort((a, b) => a.occurred_at - b.occurred_at);

  const likedWeights = new Map<string, { w: number; artists: string[]; genres: string[] }>();
  let personalCount = 0;

  for (const ev of sorted) {
    const daysAgo = Math.max(0, (nowMs - ev.occurred_at) / MS_PER_DAY);
    const decay = Math.pow(2, -daysAgo / HALF_LIFE_DAYS);

    let delta = 0;
    if (ev.kind === 'like') {
      delta = 4 * decay;
      likedWeights.set(ev.local_entity_id, {
        w: delta,
        artists: ev.artist_names,
        genres: ev.genres,
      });
    } else if (ev.kind === 'unlike') {
      const prev = likedWeights.get(ev.local_entity_id);
      if (prev) {
        likedWeights.delete(ev.local_entity_id);
        for (const a of prev.artists) {
          const k = norm(a);
          if (k) artistRaw.set(k, (artistRaw.get(k) || 0) - prev.w);
        }
        for (const g of prev.genres) {
          const k = norm(g);
          if (k) genreRaw.set(k, (genreRaw.get(k) || 0) - prev.w);
        }
      }
      continue;
    } else if (ev.kind === 'save_album' || ev.kind === 'follow_artist') {
      delta = 3 * decay;
    } else if (ev.kind === 'add_to_playlist') {
      delta = 2 * decay;
    } else if (ev.kind === 'complete_listen') {
      const capKey = `${ev.local_entity_id}|${dayBucket(ev.occurred_at)}`;
      const seenToday = listensPerEntityDay.get(capKey) || 0;
      if (seenToday >= 2) continue; // Cap at 2 listens/day/track (§8 R1)
      listensPerEntityDay.set(capKey, seenToday + 1);
      delta = 2 * decay;
    } else if (ev.kind === 'early_skip') {
      delta = -2 * decay;
    }

    if (delta === 0) continue;
    personalCount += 1;

    for (const a of ev.artist_names) {
      const k = norm(a);
      if (!k) continue;
      if (!topArtistDisplay.has(k)) topArtistDisplay.set(k, a.trim());
      artistRaw.set(k, (artistRaw.get(k) || 0) + delta);
    }
    for (const g of ev.genres) {
      const k = norm(g);
      if (!k) continue;
      genreRaw.set(k, (genreRaw.get(k) || 0) + delta);
    }
  }

  for (const og of onboardingGenres) {
    const k = norm(og);
    if (k && !genreRaw.has(k)) {
      genreRaw.set(k, 3);
    }
  }

  const artistAffinity = new Map<string, number>();
  for (const [k, sum] of artistRaw.entries()) {
    artistAffinity.set(k, clamp01(sum / 12));
  }
  const genreAffinity = new Map<string, number>();
  for (const [k, sum] of genreRaw.entries()) {
    genreAffinity.set(k, clamp01(sum / 12));
  }

  return {
    artistAffinity,
    genreAffinity,
    topArtistDisplay,
    hasPersonalSignals: personalCount > 0,
  };
}

/**
 * Deterministically rank music candidates with top-10 diversity rules & honest reasons.
 */
export function rankMusicRecommendations(
  candidates: readonly R1Candidate[],
  opts: R1RankingOptions,
): R1ScoredItem[] {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = opts.limit ?? 20;
  const feedback = opts.feedback || {};
  const listened = opts.listenedEntityIds || new Set<string>();
  const knownIds = opts.knownTrackIds || new Set<string>();
  const knownFingerprints = opts.knownTrackFingerprints || new Set<string>();
  const excludeKnownTracks = opts.excludeKnownTracks === true;
  const explicitFilter = opts.explicitFilter || 'allow';

  const { artistAffinity, genreAffinity, topArtistDisplay, hasPersonalSignals } = buildTasteAffinity(
    opts.events,
    nowMs,
    opts.onboardingGenres,
  );

  // Deduplicate by refKey & filter hidden / explicit / non-songs / known tracks
  const seenRefs = new Set<string>();
  const seenFingerprints = new Set<string>();
  const scored: R1ScoredItem[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.kind !== 'song' || !cand.song.available || !cand.song.can_stream) continue;
    if (seenRefs.has(cand.refKey)) continue;

    const fingerprint = normalizeRecommendationTrackKey(cand.song.title, cand.artistNames[0] || '');
    if (excludeKnownTracks) {
      if (
        cand.fromLibrary ||
        listened.has(cand.id) ||
        listened.has(cand.refKey) ||
        knownIds.has(cand.id) ||
        knownIds.has(cand.refKey) ||
        (fingerprint && knownFingerprints.has(fingerprint))
      ) {
        continue;
      }
      if (fingerprint && seenFingerprints.has(fingerprint)) continue;
    }

    seenRefs.add(cand.refKey);
    if (fingerprint) seenFingerprints.add(fingerprint);

    const fb = feedback[cand.refKey] || feedback[cand.id];
    if (fb?.action === 'hide') continue;
    if (explicitFilter === 'hide_strict' && cand.explicit === true) continue;

    // Component 1: artist affinity (0 when user has personal signals & artist is unknown)
    let bestArtistScore = 0;
    let bestArtistLabel: string | null = null;
    for (const a of cand.artistNames) {
      const k = norm(a);
      const val = artistAffinity.get(k);
      if (val !== undefined && val > bestArtistScore) {
        bestArtistScore = val;
        bestArtistLabel = topArtistDisplay.get(k) || a;
      }
    }

    // Component 2: genre affinity (0 when user has genre/onboarding signals & genre is unknown)
    let bestGenreScore = 0;
    let bestGenreLabel: string | null = null;
    for (const g of cand.genres) {
      const k = norm(g);
      const val = genreAffinity.get(k);
      if (val !== undefined && val > bestGenreScore) {
        bestGenreScore = val;
        bestGenreLabel = g;
      }
    }

    // Component 3: editorial proximity to local seed
    const hasProximity =
      typeof cand.seedProximityRank === 'number' &&
      typeof cand.seedProximityTotal === 'number' &&
      cand.seedProximityTotal > 0;
    const proximityScore = hasProximity
      ? clamp01(1 - cand.seedProximityRank! / Math.max(1, cand.seedProximityTotal!))
      : 0;

    // Component 4: novelty (1 if unlistened, 0 if heard)
    const noveltyScore = listened.has(cand.id) || listened.has(cand.refKey) ? 0 : 1;

    // Component 5: editorial relevance percentile
    const hasEditorial =
      typeof cand.editorialRankIndex === 'number' &&
      typeof cand.editorialTotal === 'number' &&
      cand.editorialTotal > 0;
    const editorialScore = hasEditorial
      ? clamp01(1 - cand.editorialRankIndex! / Math.max(1, cand.editorialTotal!))
      : 0.5;

    // Redistribute weights only across globally available signal channels (Plano 2 §8 R1)
    const hasGenreChannel = hasPersonalSignals || genreAffinity.size > 0;
    const wArtist = hasPersonalSignals ? 0.4 : 0;
    const wGenre = hasGenreChannel ? 0.2 : 0;
    const wProx = hasProximity ? 0.2 : 0;
    const wNov = hasPersonalSignals ? 0.1 : 0;
    const wEd = hasEditorial ? 0.1 : 0;
    const totalW = wArtist + wGenre + wProx + wNov + wEd;

    let score = 0;
    if (totalW > 0) {
      score =
        (bestArtistScore * wArtist +
          bestGenreScore * wGenre +
          proximityScore * wProx +
          noveltyScore * wNov +
          editorialScore * wEd) /
        totalW;
    } else {
      score = editorialScore;
    }

    if (fb?.action === 'show_less') {
      score *= 0.45;
    }

    // Derive honest real reason from strongest positive signal
    let reasonKey: R1ReasonKey = cand.fromLibrary ? 'library_pick' : cand.fromCatalogSearch ? 'catalog_pick' : 'editorial_pick';
    let reasonParam: string | null = null;
    if (bestArtistScore >= 0.15 && bestArtistLabel) {
      reasonKey = 'because_you_like_artist';
      reasonParam = bestArtistLabel;
    } else if (bestGenreScore >= 0.15 && bestGenreLabel) {
      reasonKey = 'because_you_listen_genre';
      reasonParam = bestGenreLabel;
    } else if (hasProximity && cand.seedLabel) {
      reasonKey = 'related_to_library';
      reasonParam = cand.seedLabel;
    } else if (noveltyScore === 1 && hasPersonalSignals) {
      reasonKey = 'new_discovery';
      reasonParam = cand.artistNames[0] || null;
    }

    scored.push({ candidate: cand, score, reasonKey, reasonParam });
  }

  // Deterministic sort: highest score first, stable refKey tie-breaker
  scored.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-9) return diff;
    return a.candidate.refKey.localeCompare(b.candidate.refKey);
  });

  // Top-10 diversity enforcement: max 2 per artist, max 1 per release, reserve 2 discovery artists
  const result: R1ScoredItem[] = [];
  const deferred: R1ScoredItem[] = [];
  const artistCounts = new Map<string, number>();
  const releaseCounts = new Map<string, number>();
  const knownArtists = new Set<string>(artistAffinity.keys());

  const primaryArtist = (item: R1ScoredItem) => norm(item.candidate.artistNames[0] || item.candidate.refKey);

  // Pick up to 2 discovery items from distinct artists not yet in knownArtists
  const discoveryPicks: R1ScoredItem[] = [];
  const discoveryArtists = new Set<string>();
  if (hasPersonalSignals) {
    for (const item of scored) {
      if (discoveryPicks.length >= 2) break;
      const { candidate } = item;
      const feedbackAction = (feedback[candidate.refKey] || feedback[candidate.id])?.action;
      if (feedbackAction === 'show_less' || listened.has(candidate.id) || listened.has(candidate.refKey)) continue;
      const pa = primaryArtist(item);
      if (!knownArtists.has(pa) && !discoveryArtists.has(pa)) {
        discoveryArtists.add(pa);
        discoveryPicks.push({
          ...item,
          reasonKey: item.reasonKey === 'editorial_pick' ? 'new_discovery' : item.reasonKey,
        });
      }
    }
  }
  const discoveryRefSet = new Set(discoveryPicks.map((d) => d.candidate.refKey));

  for (const item of scored) {
    if (result.length >= limit) break;
    if (discoveryRefSet.has(item.candidate.refKey)) continue;

    if (result.length < 10) {
      const pa = primaryArtist(item);
      const rel = item.candidate.releaseId;
      const aCount = artistCounts.get(pa) || 0;
      const rCount = rel ? releaseCounts.get(rel) || 0 : 0;
      if (aCount >= 2 || (rel && rCount >= 1)) {
        deferred.push(item);
        continue;
      }
      artistCounts.set(pa, aCount + 1);
      if (rel) releaseCounts.set(rel, rCount + 1);
    }
    result.push(item);
  }

  // Splice up to 2 discovery picks into top 10 (positions 4 & 8 when available)
  if (discoveryPicks.length > 0) {
    const insertPositions = [4, 8];
    discoveryPicks.forEach((pick, idx) => {
      const pos = Math.min(insertPositions[idx] ?? result.length, result.length);
      result.splice(pos, 0, pick);
    });
  }

  // Fill remaining slots up to limit with deferred items if alternatives exhausted
  for (const item of deferred) {
    if (result.length >= limit) break;
    result.push(item);
  }

  return result.slice(0, limit);
}
