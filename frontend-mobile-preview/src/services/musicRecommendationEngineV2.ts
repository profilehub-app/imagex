/**
 * Scalable Local-First Recommendation Engine R2 (5 pluggable stages).
 * Pure TypeScript — zero DOM/Zustand imports so Vite UI and Node CJS tests share the exact engine.
 *
 * Pipeline stages:
 *   1. CandidateProviders  -> normalized `R2Candidate[]` with source bucket & inferred genres
 *   2. FeatureExtractors   -> taste profile (90d decay, unlike undo, 2/day cap, sublinear saturation,
 *                             recent bias, top-artist bubble set), time-of-day context, regional hint
 *   3. HardFilters         -> STRICT audio-first (`available && can_stream && !unavail_*`),
 *                             explicit filter, track/artist/genre hide feedback, fingerprint dedup
 *   4. MultiSignalScorer   -> intent-aware scoring (comfort | balanced | anti_bubble | regional | mood_context | hits_today)
 *   5. DiversityReRanker   -> MMR-style caps per artist/release/genre + guaranteed anti-bubble slots
 */

import type { Song } from '../types/musicCatalog';
import type { ListeningEventRecord, RecommendationFeedbackRecord } from '../types/musicHub';
import type { MusicRegionProfile } from './musicRegionProfile';
import { normalizeRecommendationTrackKey, type R1Candidate, type R1ReasonKey } from './musicRecommendations';
import { localDateKey } from './musicMarket';

const MS_PER_DAY = 86_400_000;
const WINDOW_DAYS = 90;
const HALF_LIFE_DAYS = 30;
const RECENCY_HALF_LIFE_DAYS = 7;

export type R2SourceBucket =
  | 'radio_seed'
  | 'genre_explore'
  | 'regional_scene'
  | 'charts_hits'
  | 'new_releases'
  | 'editorial'
  | 'local_library';

export type R2ScoringIntent =
  | 'comfort'
  | 'balanced'
  | 'anti_bubble'
  | 'regional'
  | 'mood_context'
  | 'hits_today';

export type R2TimeBucket = 'morning' | 'afternoon' | 'evening' | 'late_night';

export type R2ReasonKey =
  | R1ReasonKey
  | 'outside_bubble'
  | 'unexplored_genre'
  | 'regional_scene'
  | 'time_of_day'
  | 'todays_hit';

export interface R2Candidate extends R1Candidate {
  sourceBucket?: R2SourceBucket;
  chartRank?: number | null;
  chartCadence?: 'intraday' | 'daily' | 'weekly' | null;
  releaseYear?: number | null;
  releaseDate?: string | null;
  marketHint?: string | null;
}

export interface R2ScoredItem {
  candidate: R2Candidate;
  score: number;
  reasonKey: R2ReasonKey;
  reasonParam: string | null;
  isBubbleEscape: boolean;
}

export interface R2TasteProfile {
  artistAffinity: Map<string, number>;
  artistRecentAffinity: Map<string, number>;
  genreAffinity: Map<string, number>;
  artistDisplay: Map<string, string>;
  artistGenres: Map<string, Set<string>>;
  topArtists: string[]; // normalized keys ranked highest -> lowest
  topArtistBubble: Set<string>; // top 3 artists heavily listened to (excluded in anti-bubble shelves)
  topGenres: string[]; // normalized keys ranked highest -> lowest
  hasPersonalSignals: boolean;
  totalPositiveEvents: number;
}

export interface R2TimeContext {
  bucket: R2TimeBucket;
  preferredMoods: readonly string[];
  labelPt: string;
  labelEn: string;
}

export interface R2MixShelf {
  id: string;
  kind: 'moment' | 'anti_bubble' | 'radar' | 'region' | 'genre' | 'offline';
  title: string;
  subtitle: string;
  eyebrow: string;
  reasonBadge: string;
  songs: Song[];
  scored: R2ScoredItem[];
}

export interface R2TodaysHitsResult {
  songs: Song[];
  scored: R2ScoredItem[];
  distinctGenres: number;
  distinctArtists: number;
}

// ── Global Neutral Genre Taxonomy (for inference & bubble-escape exploration) ──

export interface GlobalGenreDescriptor {
  slug: string;
  labelPt: string;
  labelEn: string;
  queryPt: string;
  queryEn: string;
  keywords: readonly string[];
  adjacent: readonly string[];
}

export const GLOBAL_GENRE_DESCRIPTORS: readonly GlobalGenreDescriptor[] = [
  { slug: 'pop', labelPt: 'Pop', labelEn: 'Pop', queryPt: 'pop atual internacional', queryEn: 'modern pop hits', keywords: ['pop', 'synthpop', 'electropop'], adjacent: ['indie', 'rnb_soul', 'electronic'] },
  { slug: 'rock', labelPt: 'Rock', labelEn: 'Rock', queryPt: 'rock alternativo atual', queryEn: 'modern alternative rock', keywords: ['rock', 'alt rock', 'punk', 'grunge'], adjacent: ['indie', 'metal', 'acoustic'] },
  { slug: 'indie', labelPt: 'Indie', labelEn: 'Indie', queryPt: 'indie alternativo descobertas', queryEn: 'indie alternative discoveries', keywords: ['indie', 'alt', 'dream pop', 'shoegaze'], adjacent: ['rock', 'acoustic', 'lofi'] },
  { slug: 'hip_hop', labelPt: 'Hip-Hop', labelEn: 'Hip-Hop', queryPt: 'hip hop rap contemporâneo', queryEn: 'contemporary hip hop rap', keywords: ['hip-hop', 'hip hop', 'rap', 'trap'], adjacent: ['rnb_soul', 'afrobeats', 'electronic'] },
  { slug: 'rnb_soul', labelPt: 'R&B & Soul', labelEn: 'R&B & Soul', queryPt: 'r&b soul moderno', queryEn: 'modern r&b soul', keywords: ['r&b', 'rnb', 'soul', 'neo soul'], adjacent: ['jazz', 'hip_hop', 'pop'] },
  { slug: 'electronic', labelPt: 'Eletrônica', labelEn: 'Electronic', queryPt: 'eletrônica house melódica', queryEn: 'melodic house electronic', keywords: ['electronic', 'eletrônica', 'house', 'techno', 'edm', 'dnb'], adjacent: ['lofi', 'pop', 'afrobeats'] },
  { slug: 'jazz', labelPt: 'Jazz', labelEn: 'Jazz', queryPt: 'jazz contemporâneo nu jazz', queryEn: 'contemporary nu jazz', keywords: ['jazz', 'blues', 'bossa', 'fusion'], adjacent: ['rnb_soul', 'classical', 'lofi'] },
  { slug: 'lofi', labelPt: 'Lo-Fi', labelEn: 'Lo-Fi', queryPt: 'lo-fi chill beats', queryEn: 'lo-fi chill beats', keywords: ['lo-fi', 'lofi', 'chillhop', 'beats'], adjacent: ['jazz', 'acoustic', 'electronic'] },
  { slug: 'classical', labelPt: 'Clássica', labelEn: 'Classical', queryPt: 'música clássica contemporânea piano', queryEn: 'contemporary classical piano', keywords: ['classical', 'clássica', 'orchestra', 'piano', 'symphony'], adjacent: ['jazz', 'acoustic', 'lofi'] },
  { slug: 'acoustic', labelPt: 'Acústico', labelEn: 'Acoustic', queryPt: 'acústico folk voz violão', queryEn: 'acoustic folk stripped', keywords: ['acoustic', 'acústico', 'folk', 'unplugged', 'singer-songwriter'], adjacent: ['indie', 'rnb_soul', 'country'] },
  { slug: 'metal', labelPt: 'Metal', labelEn: 'Metal', queryPt: 'metal moderno progressivo', queryEn: 'modern progressive metal', keywords: ['metal', 'hard rock', 'metalcore', 'prog'], adjacent: ['rock', 'electronic', 'classical'] },
  { slug: 'latin', labelPt: 'Latina', labelEn: 'Latin', queryPt: 'música latina alternativa pop', queryEn: 'latin alternative pop', keywords: ['latin', 'latina', 'reggaeton', 'salsa', 'bachata', 'cumbia'], adjacent: ['afrobeats', 'pop', 'rnb_soul'] },
  { slug: 'afrobeats', labelPt: 'Afrobeats', labelEn: 'Afrobeats', queryPt: 'afrobeats amapiano hits', queryEn: 'afrobeats amapiano', keywords: ['afrobeats', 'afropop', 'amapiano', 'afrohouse'], adjacent: ['rnb_soul', 'latin', 'electronic'] },
  { slug: 'kpop', labelPt: 'K-Pop', labelEn: 'K-Pop', queryPt: 'k-pop k-indie atual', queryEn: 'k-pop k-indie fresh', keywords: ['k-pop', 'kpop', 'k-indie', 'korean'], adjacent: ['pop', 'jpop', 'rnb_soul'] },
  { slug: 'jpop', labelPt: 'J-Pop & City Pop', labelEn: 'J-Pop & City Pop', queryPt: 'city pop j-pop japonês', queryEn: 'japanese city pop j-pop', keywords: ['j-pop', 'jpop', 'city pop', 'j-rock', 'anime'], adjacent: ['kpop', 'jazz', 'indie'] },
  { slug: 'country', labelPt: 'Country', labelEn: 'Country', queryPt: 'country moderno americana', queryEn: 'modern country americana', keywords: ['country', 'americana', 'bluegrass'], adjacent: ['acoustic', 'rock', 'folk'] },
  { slug: 'reggae', labelPt: 'Reggae', labelEn: 'Reggae', queryPt: 'reggae dub moderno', queryEn: 'modern reggae dub', keywords: ['reggae', 'dub', 'dancehall', 'ska'], adjacent: ['afrobeats', 'latin', 'hip_hop'] },
];

const GENRE_BY_SLUG = new Map<string, GlobalGenreDescriptor>(
  GLOBAL_GENRE_DESCRIPTORS.map((g) => [g.slug, g]),
);

// ── Shared Pure Utilities ─────────────────────────────────────────────────────

function norm(s: string | null | undefined): string {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * STRICT audio-first gate.
 * Prevents unavailable music-video-only chart entries (`unavail_chart_*`) from EVER
 * entering Quick Picks, Station, Mixes, Discovery, or Today's Hits.
 */
export function isPlayableAudioSong(song: Song | null | undefined): song is Song {
  if (!song || song.ref?.kind !== 'song' || !song.ref.id) return false;
  if (!song.available || !song.can_stream) return false;
  if (song.ref.id.startsWith('unavail_')) return false;
  if (song.media_kind === 'music_video') return false;
  return true;
}

/**
 * Infers canonical genre tags from arbitrary text (shelf titles, search queries, moods, tags).
 */
export function inferGenresFromText(text: string | null | undefined): string[] {
  const hay = norm(text);
  if (!hay) return [];
  const hits: string[] = [];
  for (const desc of GLOBAL_GENRE_DESCRIPTORS) {
    for (const kw of desc.keywords) {
      if (hay.includes(norm(kw))) {
        hits.push(desc.slug);
        break;
      }
    }
  }
  // Regional Brazilian & Portuguese shelf cues (neutral enrichment, never locks global users)
  if (/\b(sertanejo|modao)\b/.test(hay)) hits.push('country');
  if (/\b(funk\s*brasil|baile\s*funk|brega\s*funk)\b/.test(hay)) hits.push('electronic');
  if (/\b(mpb|samba|pagode|forro|piseiro|axe|bossa)\b/.test(hay)) hits.push('latin');
  return Array.from(new Set(hits));
}

export function formatGenreLabel(slug: string, locale: 'pt-BR' | 'en-US'): string {
  const found = GENRE_BY_SLUG.get(norm(slug));
  if (found) return locale === 'pt-BR' ? found.labelPt : found.labelEn;
  const cleaned = slug.replace(/[_-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : slug;
}

// ── Stage 2: Feature Extractors ───────────────────────────────────────────────

export function extractTimeOfDayContext(nowMs = Date.now()): R2TimeContext {
  const hour = new Date(nowMs).getHours();
  if (hour >= 5 && hour < 12) {
    return {
      bucket: 'morning',
      preferredMoods: ['focus', 'acoustic', 'indie', 'pop'],
      labelPt: 'Manhã em foco',
      labelEn: 'Morning focus',
    };
  }
  if (hour >= 12 && hour < 18) {
    return {
      bucket: 'afternoon',
      preferredMoods: ['energy', 'pop', 'hip_hop', 'afrobeats'],
      labelPt: 'Energia da tarde',
      labelEn: 'Afternoon energy',
    };
  }
  if (hour >= 18 && hour < 23) {
    return {
      bucket: 'evening',
      preferredMoods: ['indie', 'rnb_soul', 'latin', 'rock'],
      labelPt: 'Clima da noite',
      labelEn: 'Evening groove',
    };
  }
  return {
    bucket: 'late_night',
    preferredMoods: ['lofi', 'jazz', 'rnb_soul', 'acoustic'],
    labelPt: 'Madrugada calma',
    labelEn: 'Late-night chill',
  };
}

/**
 * Builds an enriched, bubble-aware taste profile from 90-day listening events.
 * Uses sublinear dampening (`log1p` / saturation) so binging one album never drowns out diversity.
 */
export function buildTasteProfileV2(
  events: readonly ListeningEventRecord[],
  nowMs: number,
  onboardingGenres: readonly string[] = [],
): R2TasteProfile {
  const artistRaw = new Map<string, number>();
  const artistRecentRaw = new Map<string, number>();
  const genreRaw = new Map<string, number>();
  const artistDisplay = new Map<string, string>();
  const artistGenres = new Map<string, Set<string>>();
  const listensPerEntityDay = new Map<string, number>();
  const cutoff = nowMs - WINDOW_DAYS * MS_PER_DAY;

  const sorted = [...events]
    .filter((ev) => ev.occurred_at >= cutoff)
    .sort((a, b) => a.occurred_at - b.occurred_at);

  const likedWeights = new Map<string, { w: number; rw: number; artists: string[]; genres: string[] }>();
  let positiveEvents = 0;

  for (const ev of sorted) {
    const daysAgo = Math.max(0, (nowMs - ev.occurred_at) / MS_PER_DAY);
    const decay = Math.pow(2, -daysAgo / HALF_LIFE_DAYS);
    const recentDecay = Math.pow(2, -daysAgo / RECENCY_HALF_LIFE_DAYS);

    let baseWeight = 0;
    if (ev.kind === 'like') {
      baseWeight = 4;
      likedWeights.set(ev.local_entity_id, {
        w: 4 * decay,
        rw: 4 * recentDecay,
        artists: ev.artist_names,
        genres: ev.genres,
      });
    } else if (ev.kind === 'unlike') {
      const prev = likedWeights.get(ev.local_entity_id);
      if (prev) {
        likedWeights.delete(ev.local_entity_id);
        for (const a of prev.artists) {
          const k = norm(a);
          if (!k) continue;
          artistRaw.set(k, (artistRaw.get(k) || 0) - prev.w);
          artistRecentRaw.set(k, (artistRecentRaw.get(k) || 0) - prev.rw);
        }
        for (const g of prev.genres) {
          const k = norm(g);
          if (k) genreRaw.set(k, (genreRaw.get(k) || 0) - prev.w);
        }
      }
      continue;
    } else if (ev.kind === 'save_album' || ev.kind === 'follow_artist') {
      baseWeight = 3;
    } else if (ev.kind === 'add_to_playlist') {
      baseWeight = 2;
    } else if (ev.kind === 'complete_listen') {
      const capKey = `${ev.local_entity_id}|${Math.floor(ev.occurred_at / MS_PER_DAY)}`;
      const seenToday = listensPerEntityDay.get(capKey) || 0;
      if (seenToday >= 2) continue;
      listensPerEntityDay.set(capKey, seenToday + 1);
      baseWeight = 2;
    } else if (ev.kind === 'early_skip') {
      // Soft penalty so one contextual skip doesn't erase an otherwise loved artist
      baseWeight = -1.25;
    }

    if (baseWeight === 0) continue;
    if (baseWeight > 0) positiveEvents += 1;

    const delta = baseWeight * decay;
    const recentDelta = baseWeight * recentDecay;

    const inferredEvGenres =
      ev.genres && ev.genres.length > 0 ? ev.genres.map(norm).filter(Boolean) : [];

    for (const a of ev.artist_names) {
      const k = norm(a);
      if (!k) continue;
      if (!artistDisplay.has(k)) artistDisplay.set(k, a.trim());
      artistRaw.set(k, (artistRaw.get(k) || 0) + delta);
      artistRecentRaw.set(k, (artistRecentRaw.get(k) || 0) + recentDelta);
      if (inferredEvGenres.length > 0) {
        let gset = artistGenres.get(k);
        if (!gset) {
          gset = new Set<string>();
          artistGenres.set(k, gset);
        }
        for (const g of inferredEvGenres) gset.add(g);
      }
    }

    for (const g of inferredEvGenres) {
      genreRaw.set(g, (genreRaw.get(g) || 0) + delta);
    }
  }

  for (const og of onboardingGenres) {
    const k = norm(og);
    if (k && !genreRaw.has(k)) {
      genreRaw.set(k, 3.5);
    }
  }

  // Sublinear saturation (`log1p(x) / log1p(18)`) stops 1 album binge from dominating 100%
  const saturate = (raw: number): number => (raw <= 0 ? 0 : clamp01(Math.log1p(raw) / Math.log1p(18)));

  const artistAffinity = new Map<string, number>();
  for (const [k, v] of artistRaw.entries()) {
    const sat = saturate(v);
    if (sat > 0) artistAffinity.set(k, sat);
  }

  const artistRecentAffinity = new Map<string, number>();
  for (const [k, v] of artistRecentRaw.entries()) {
    const sat = saturate(v);
    if (sat > 0) artistRecentAffinity.set(k, sat);
  }

  const genreAffinity = new Map<string, number>();
  for (const [k, v] of genreRaw.entries()) {
    const sat = saturate(v);
    if (sat > 0) genreAffinity.set(k, sat);
  }

  const topArtists = Array.from(artistAffinity.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);

  const topGenres = Array.from(genreAffinity.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);

  // Only mark artists as "bubble" once user has real signal (so small libraries keep working gracefully)
  const topArtistBubble = new Set<string>(topArtists.slice(0, topArtists.length >= 4 ? 3 : 2));

  return {
    artistAffinity,
    artistRecentAffinity,
    genreAffinity,
    artistDisplay,
    artistGenres,
    topArtists,
    topArtistBubble,
    topGenres,
    hasPersonalSignals: positiveEvents > 0 || onboardingGenres.length > 0,
    totalPositiveEvents: positiveEvents,
  };
}

/**
 * Picks a rotating global genre outside the user's comfort bubble to guarantee fresh discovery.
 * Favors genres adjacent to the user's taste first, then explores completely new scenes.
 */
export function pickAntiBubbleExplorationGenre(
  profile: R2TasteProfile,
  locale: 'pt-BR' | 'en-US',
  dateKey = localDateKey(),
  regionHints: readonly string[] = [],
): GlobalGenreDescriptor {
  const known = new Set(profile.topGenres.slice(0, 3));
  const adjacentSlugs = new Set<string>();
  for (const g of profile.topGenres.slice(0, 3)) {
    const desc = GENRE_BY_SLUG.get(g);
    if (desc) {
      for (const adj of desc.adjacent) {
        if (!known.has(adj)) adjacentSlugs.add(adj);
      }
    }
  }
  for (const hint of regionHints) {
    for (const slug of inferGenresFromText(hint)) {
      if (!known.has(slug)) adjacentSlugs.add(slug);
    }
  }

  const pool =
    adjacentSlugs.size > 0
      ? GLOBAL_GENRE_DESCRIPTORS.filter((d) => adjacentSlugs.has(d.slug))
      : GLOBAL_GENRE_DESCRIPTORS.filter((d) => !known.has(d.slug));
  const candidates = pool.length > 0 ? pool : GLOBAL_GENRE_DESCRIPTORS;
  const idx = hashSeed(`bubble|${locale}|${dateKey}|${profile.topGenres.join(',')}`) % candidates.length;
  return candidates[idx];
}

// ── Stage 3–5: HardFilters -> MultiSignalScorer -> DiversityReRanker ──────────

export interface R2RunOptions {
  intent: R2ScoringIntent;
  profile: R2TasteProfile;
  region?: MusicRegionProfile | null;
  timeContext?: R2TimeContext;
  feedback?: Record<string, RecommendationFeedbackRecord>;
  explicitFilter?: 'allow' | 'hide_strict';
  knownTrackIds?: ReadonlySet<string>;
  knownTrackFingerprints?: ReadonlySet<string>;
  recentHistoryIds?: ReadonlySet<string>;
  excludeKnownTracks?: boolean;
  excludeBubbleArtists?: boolean;
  limit?: number;
  maxPerArtist?: number;
  maxPerGenre?: number;
  maxPerRelease?: number;
  minBubbleEscapeSlots?: number;
  seedKey?: string;
  nowMs?: number;
}

interface ScoringWeights {
  artist: number;
  recent: number;
  genre: number;
  novelty: number;
  bubbleEscape: number;
  region: number;
  chart: number;
  freshness: number;
  proximity: number;
  mood: number;
}

const INTENT_WEIGHTS: Readonly<Record<R2ScoringIntent, ScoringWeights>> = {
  comfort:        { artist: 0.36, recent: 0.16, genre: 0.18, novelty: 0.04, bubbleEscape: 0.02, region: 0.03, chart: 0.03, freshness: 0.04, proximity: 0.10, mood: 0.04 },
  balanced:       { artist: 0.20, recent: 0.12, genre: 0.14, novelty: 0.16, bubbleEscape: 0.16, region: 0.06, chart: 0.04, freshness: 0.04, proximity: 0.06, mood: 0.02 },
  anti_bubble:    { artist: 0.02, recent: 0.02, genre: 0.08, novelty: 0.28, bubbleEscape: 0.38, region: 0.08, chart: 0.04, freshness: 0.06, proximity: 0.02, mood: 0.02 },
  regional:       { artist: 0.08, recent: 0.05, genre: 0.10, novelty: 0.16, bubbleEscape: 0.14, region: 0.32, chart: 0.06, freshness: 0.05, proximity: 0.02, mood: 0.02 },
  mood_context:   { artist: 0.12, recent: 0.10, genre: 0.14, novelty: 0.14, bubbleEscape: 0.12, region: 0.04, chart: 0.04, freshness: 0.04, proximity: 0.04, mood: 0.22 },
  hits_today:     { artist: 0.10, recent: 0.04, genre: 0.06, novelty: 0.06, bubbleEscape: 0.04, region: 0.06, chart: 0.42, freshness: 0.18, proximity: 0.00, mood: 0.04 },
};

function enrichCandidateGenres(cand: R2Candidate, profile: R2TasteProfile): string[] {
  const tags = new Set<string>();
  for (const g of cand.genres || []) {
    const n = norm(g);
    if (n) tags.add(n);
  }
  for (const a of cand.artistNames || []) {
    const learned = profile.artistGenres.get(norm(a));
    if (learned) {
      for (const g of learned) tags.add(g);
    }
  }
  return Array.from(tags);
}

function isEntityHidden(
  cand: R2Candidate,
  genres: readonly string[],
  feedback: Record<string, RecommendationFeedbackRecord>,
): 'hide' | 'show_less' | null {
  const direct = feedback[cand.refKey] || feedback[cand.id];
  if (direct?.action === 'hide') return 'hide';
  for (const a of cand.artistNames || []) {
    const fb = feedback[`artist:${norm(a)}`];
    if (fb?.action === 'hide') return 'hide';
  }
  for (const g of genres) {
    const fb = feedback[`genre:${norm(g)}`];
    if (fb?.action === 'hide') return 'hide';
  }
  if (direct?.action === 'show_less') return 'show_less';
  for (const a of cand.artistNames || []) {
    if (feedback[`artist:${norm(a)}`]?.action === 'show_less') return 'show_less';
  }
  for (const g of genres) {
    if (feedback[`genre:${norm(g)}`]?.action === 'show_less') return 'show_less';
  }
  return null;
}

function computeFreshnessScore(cand: R2Candidate, nowMs: number): number {
  const currentYear = new Date(nowMs).getFullYear();
  if (cand.releaseDate) {
    const parsed = Date.parse(cand.releaseDate);
    if (Number.isFinite(parsed)) {
      const days = Math.max(0, (nowMs - parsed) / MS_PER_DAY);
      if (days <= 14) return 1.0;
      if (days <= 45) return 0.85;
      if (days <= 120) return 0.6;
      if (days <= 365) return 0.35;
      return 0.1;
    }
  }
  if (typeof cand.releaseYear === 'number' && cand.releaseYear > 1900) {
    const deltaY = currentYear - cand.releaseYear;
    if (deltaY <= 0) return 0.9;
    if (deltaY === 1) return 0.55;
    if (deltaY <= 3) return 0.25;
    return 0.1;
  }
  return cand.sourceBucket === 'new_releases' ? 0.85 : 0.25;
}

function computeChartStrength(cand: R2Candidate): number {
  if (typeof cand.chartRank === 'number' && Number.isFinite(cand.chartRank) && cand.chartRank > 0) {
    const rankScore = clamp01(1 - (cand.chartRank - 1) / 30);
    const cadenceBonus = cand.chartCadence === 'intraday' ? 0.1 : cand.chartCadence === 'daily' ? 0.05 : 0;
    return clamp01(rankScore + cadenceBonus);
  }
  if (cand.sourceBucket === 'charts_hits') {
    return typeof cand.editorialRankIndex === 'number' && typeof cand.editorialTotal === 'number' && cand.editorialTotal > 0
      ? clamp01(1 - cand.editorialRankIndex / Math.max(1, cand.editorialTotal))
      : 0.6;
  }
  return 0;
}

export function runRecommendationEngineV2(
  candidates: readonly R2Candidate[],
  opts: R2RunOptions,
): R2ScoredItem[] {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.max(1, opts.limit ?? 12);
  const feedback = opts.feedback || {};
  const explicitFilter = opts.explicitFilter || 'allow';
  const knownIds = opts.knownTrackIds || new Set<string>();
  const knownFingerprints = opts.knownTrackFingerprints || new Set<string>();
  const recentIds = opts.recentHistoryIds || new Set<string>();
  const profile = opts.profile;
  const timeCtx = opts.timeContext ?? extractTimeOfDayContext(nowMs);
  const w = INTENT_WEIGHTS[opts.intent];
  const seedSalt = opts.seedKey || localDateKey(nowMs);

  const seenRefs = new Set<string>();
  const seenFingerprints = new Set<string>();
  const scored: R2ScoredItem[] = [];

  for (const cand of candidates) {
    // Stage 3: Strict Audio-First Hard Filters
    if (cand.kind !== 'song' || !isPlayableAudioSong(cand.song)) continue;
    if (explicitFilter === 'hide_strict' && cand.explicit === true) continue;
    if (seenRefs.has(cand.refKey)) continue;

    const primaryArtist = cand.artistNames[0] || cand.song.artists[0]?.name || '';
    const fingerprint = normalizeRecommendationTrackKey(cand.song.title, primaryArtist);
    if (fingerprint && seenFingerprints.has(fingerprint)) continue;

    const isKnown =
      Boolean(cand.fromLibrary) ||
      knownIds.has(cand.id) ||
      knownIds.has(cand.refKey) ||
      (Boolean(fingerprint) && knownFingerprints.has(fingerprint));
    if (opts.excludeKnownTracks && isKnown) continue;

    const normArtists = cand.artistNames.map(norm).filter(Boolean);
    const inBubble = normArtists.some((a) => profile.topArtistBubble.has(a));
    if (opts.excludeBubbleArtists && inBubble && profile.hasPersonalSignals) continue;

    const genres = enrichCandidateGenres(cand, profile);
    const fb = isEntityHidden(cand, genres, feedback);
    if (fb === 'hide') continue;

    seenRefs.add(cand.refKey);
    if (fingerprint) seenFingerprints.add(fingerprint);

    // Stage 4: Multi-Signal Scoring
    let artistScore = 0;
    let recentScore = 0;
    let bestArtistLabel: string | null = null;
    for (let i = 0; i < normArtists.length; i += 1) {
      const k = normArtists[i];
      const aVal = profile.artistAffinity.get(k) || 0;
      const rVal = profile.artistRecentAffinity.get(k) || 0;
      if (aVal > artistScore) {
        artistScore = aVal;
        bestArtistLabel = profile.artistDisplay.get(k) || cand.artistNames[i] || null;
      }
      if (rVal > recentScore) recentScore = rVal;
    }

    let genreScore = 0;
    let bestGenreSlug: string | null = null;
    let hasUnexploredGenre = false;
    for (const g of genres) {
      const gVal = profile.genreAffinity.get(g) || 0;
      if (gVal > genreScore) {
        genreScore = gVal;
        bestGenreSlug = g;
      } else if (gVal === 0) {
        hasUnexploredGenre = true;
      }
    }

    const isUnheardArtist = normArtists.length > 0 && normArtists.every((a) => !profile.artistAffinity.has(a));
    const noveltyScore = isKnown ? 0 : 1;
    const bubbleEscapeScore =
      (isUnheardArtist ? 0.65 : 0) +
      (hasUnexploredGenre || (genres.length > 0 && genreScore < 0.15) ? 0.35 : 0);

    const isRegionalMatch =
      Boolean(opts.region && opts.region.subRegionMode !== 'off') &&
      (cand.sourceBucket === 'regional_scene' ||
        (Boolean(opts.region?.market) && cand.marketHint === opts.region?.market));
    const regionScore = isRegionalMatch ? 1 : 0;

    const chartScore = computeChartStrength(cand);
    const freshnessScore = computeFreshnessScore(cand, nowMs);
    const proximityScore =
      typeof cand.seedProximityRank === 'number' && typeof cand.seedProximityTotal === 'number' && cand.seedProximityTotal > 0
        ? clamp01(1 - cand.seedProximityRank / Math.max(1, cand.seedProximityTotal))
        : 0;
    const moodScore = genres.some((g) => timeCtx.preferredMoods.includes(g)) ? 1 : 0;

    // Gentle deterministic daily tie-jitter (<= 0.04) so shelves rotate across days without breaking quality
    const dailyJitter = ((hashSeed(`${seedSalt}|${opts.intent}|${cand.refKey}`) % 1000) / 1000) * 0.04;

    let rawScore =
      artistScore * w.artist +
      recentScore * w.recent +
      genreScore * w.genre +
      noveltyScore * w.novelty +
      bubbleEscapeScore * w.bubbleEscape +
      regionScore * w.region +
      chartScore * w.chart +
      freshnessScore * w.freshness +
      proximityScore * w.proximity +
      moodScore * w.mood +
      dailyJitter;

    // Fatigue penalty for tracks recently shown/played (breaks Spotify-style loops)
    if (recentIds.has(cand.id) || recentIds.has(cand.refKey)) {
      rawScore *= opts.intent === 'comfort' ? 0.85 : 0.45;
    }
    if (fb === 'show_less') {
      rawScore *= 0.4;
    }

    // Honest explainable reason selection
    let reasonKey: R2ReasonKey = cand.fromLibrary ? 'library_pick' : 'editorial_pick';
    let reasonParam: string | null = null;
    if (opts.intent === 'hits_today') {
      reasonKey = 'todays_hit';
      reasonParam = typeof cand.chartRank === 'number' && cand.chartRank > 0 ? `#${cand.chartRank}` : null;
    } else if (opts.intent === 'anti_bubble' && isUnheardArtist) {
      reasonKey = hasUnexploredGenre ? 'unexplored_genre' : 'outside_bubble';
      reasonParam = hasUnexploredGenre && genres[0] ? genres[0] : cand.artistNames[0] || null;
    } else if (opts.intent === 'regional' && isRegionalMatch) {
      reasonKey = 'regional_scene';
      reasonParam = opts.region?.subRegionLabel || opts.region?.marketLabel || null;
    } else if (opts.intent === 'mood_context' && moodScore > 0) {
      reasonKey = 'time_of_day';
      reasonParam = timeCtx.bucket;
    } else if (artistScore >= 0.15 && bestArtistLabel) {
      reasonKey = 'because_you_like_artist';
      reasonParam = bestArtistLabel;
    } else if (genreScore >= 0.15 && bestGenreSlug) {
      reasonKey = 'because_you_listen_genre';
      reasonParam = bestGenreSlug;
    } else if (isUnheardArtist && profile.hasPersonalSignals) {
      reasonKey = 'outside_bubble';
      reasonParam = cand.artistNames[0] || null;
    } else if (proximityScore > 0 && cand.seedLabel) {
      reasonKey = 'related_to_library';
      reasonParam = cand.seedLabel;
    }

    scored.push({
      candidate: { ...cand, genres },
      score: rawScore,
      reasonKey,
      reasonParam,
      isBubbleEscape: isUnheardArtist && !isKnown,
    });
  }

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.candidate.refKey.localeCompare(b.candidate.refKey);
  });

  // Stage 5: DiversityReRanker (MMR-style artist / release / genre caps + anti-bubble quota)
  const maxPerArtist = opts.maxPerArtist ?? (opts.intent === 'comfort' ? 2 : 1);
  const maxPerRelease = opts.maxPerRelease ?? 1;
  const maxPerGenre = opts.maxPerGenre ?? Math.max(3, Math.ceil(limit * 0.4));
  const minBubbleSlots =
    opts.minBubbleEscapeSlots ?? (opts.intent === 'balanced' && profile.hasPersonalSignals ? Math.min(3, Math.floor(limit * 0.3)) : 0);

  const selected: R2ScoredItem[] = [];
  const deferred: R2ScoredItem[] = [];
  const selectedRefs = new Set<string>();
  const artistCounts = new Map<string, number>();
  const releaseCounts = new Map<string, number>();
  const genreCounts = new Map<string, number>();

  const canAccept = (item: R2ScoredItem, strictCaps: boolean): boolean => {
    const pa = norm(item.candidate.artistNames[0] || item.candidate.refKey);
    const rel = item.candidate.releaseId;
    const primaryGenre = item.candidate.genres[0] || '';
    if ((artistCounts.get(pa) || 0) >= (strictCaps ? maxPerArtist : maxPerArtist + 1)) return false;
    if (strictCaps && rel && (releaseCounts.get(rel) || 0) >= maxPerRelease) return false;
    if (strictCaps && primaryGenre && (genreCounts.get(primaryGenre) || 0) >= maxPerGenre) return false;
    return true;
  };

  const commit = (item: R2ScoredItem) => {
    const pa = norm(item.candidate.artistNames[0] || item.candidate.refKey);
    const rel = item.candidate.releaseId;
    const primaryGenre = item.candidate.genres[0] || '';
    artistCounts.set(pa, (artistCounts.get(pa) || 0) + 1);
    if (rel) releaseCounts.set(rel, (releaseCounts.get(rel) || 0) + 1);
    if (primaryGenre) genreCounts.set(primaryGenre, (genreCounts.get(primaryGenre) || 0) + 1);
    selectedRefs.add(item.candidate.refKey);
    selected.push(item);
  };

  // Reserve guaranteed anti-bubble discovery slots first if requested
  if (minBubbleSlots > 0) {
    let addedBubble = 0;
    for (const item of scored) {
      if (addedBubble >= minBubbleSlots || selected.length >= limit) break;
      if (!item.isBubbleEscape || selectedRefs.has(item.candidate.refKey)) continue;
      if (canAccept(item, true)) {
        commit(item);
        addedBubble += 1;
      }
    }
  }

  for (const item of scored) {
    if (selected.length >= limit) break;
    if (selectedRefs.has(item.candidate.refKey)) continue;
    if (canAccept(item, true)) {
      commit(item);
    } else {
      deferred.push(item);
    }
  }

  // Relax genre/release caps slightly only if pool is too thin
  for (const item of deferred) {
    if (selected.length >= limit) break;
    if (selectedRefs.has(item.candidate.refKey)) continue;
    if (canAccept(item, false)) commit(item);
  }

  // Restore rank order while preserving guaranteed bubble slots inside the shelf
  selected.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return a.candidate.refKey.localeCompare(b.candidate.refKey);
  });

  // Interleave bubble-escape tracks if they all sank to the bottom of a balanced shelf
  if (minBubbleSlots > 0 && selected.length >= 4) {
    const bubblePool = selected.filter((i) => i.isBubbleEscape);
    const corePool = selected.filter((i) => !i.isBubbleEscape);
    if (bubblePool.length > 0 && corePool.length > 0) {
      const interleaved: R2ScoredItem[] = [];
      let bIdx = 0;
      let cIdx = 0;
      for (let pos = 0; pos < selected.length; pos += 1) {
        const takeBubble = (pos % 3 === 2 && bIdx < bubblePool.length) || cIdx >= corePool.length;
        if (takeBubble) interleaved.push(bubblePool[bIdx++]);
        else interleaved.push(corePool[cIdx++]);
      }
      return interleaved.slice(0, limit);
    }
  }

  return selected.slice(0, limit);
}

// ── High-Level Composers: "Hits de hoje" & Dynamic Rotating Mixes ─────────────

export interface TodaysHitsInput {
  candidates: readonly R2Candidate[];
  profile: R2TasteProfile;
  region?: MusicRegionProfile | null;
  feedback?: Record<string, RecommendationFeedbackRecord>;
  explicitFilter?: 'allow' | 'hide_strict';
  recentHistoryIds?: ReadonlySet<string>;
  limit?: number;
  nowMs?: number;
  dateKey?: string;
}

/**
 * Composes an audio-first, multi-genre "Hits de hoje" shelf from REAL playable hits.
 * Taste affinity acts as a soft tie-breaker inside the hit pool — never fabricates hits for niche tastes.
 */
export function composeTodaysHitsShelf(input: TodaysHitsInput): R2TodaysHitsResult {
  const limit = input.limit ?? 16;
  const hitsPool = input.candidates.filter(
    (c) =>
      isPlayableAudioSong(c.song) &&
      (c.sourceBucket === 'charts_hits' ||
        c.sourceBucket === 'new_releases' ||
        typeof c.chartRank === 'number'),
  );
  // Fall back to editorial/playable pool ONLY if no chart/new-release items exist yet
  const effectivePool = hitsPool.length >= 4 ? hitsPool : input.candidates.filter((c) => isPlayableAudioSong(c.song));

  const scored = runRecommendationEngineV2(effectivePool, {
    intent: 'hits_today',
    profile: input.profile,
    region: input.region,
    feedback: input.feedback,
    explicitFilter: input.explicitFilter,
    recentHistoryIds: input.recentHistoryIds,
    limit,
    maxPerArtist: 2,
    maxPerRelease: 1,
    maxPerGenre: Math.max(3, Math.ceil(limit * 0.3)),
    minBubbleEscapeSlots: 0,
    seedKey: input.dateKey ?? localDateKey(input.nowMs),
    nowMs: input.nowMs,
  });

  const genres = new Set<string>();
  const artists = new Set<string>();
  for (const item of scored) {
    for (const g of item.candidate.genres) genres.add(g);
    if (item.candidate.artistNames[0]) artists.add(norm(item.candidate.artistNames[0]));
  }
  return {
    songs: scored.map((s) => s.candidate.song),
    scored,
    distinctGenres: genres.size,
    distinctArtists: artists.size,
  };
}

export interface DynamicMixesInput {
  locale: 'pt-BR' | 'en-US';
  candidates: readonly R2Candidate[];
  profile: R2TasteProfile;
  region?: MusicRegionProfile | null;
  feedback?: Record<string, RecommendationFeedbackRecord>;
  explicitFilter?: 'allow' | 'hide_strict';
  knownTrackIds?: ReadonlySet<string>;
  knownTrackFingerprints?: ReadonlySet<string>;
  recentHistoryIds?: ReadonlySet<string>;
  offlineOnly?: boolean;
  nowMs?: number;
  dateKey?: string;
}

/**
 * Generates 4–6 dynamic Spotify-style rotating mixes that adapt to time of day,
 * recent taste, region, offline state, and actively BREAK the filter bubble.
 */
export function composeDynamicMixes(input: DynamicMixesInput): R2MixShelf[] {
  const isPt = input.locale === 'pt-BR';
  const nowMs = input.nowMs ?? Date.now();
  const dateKey = input.dateKey ?? localDateKey(nowMs);
  const timeCtx = extractTimeOfDayContext(nowMs);
  const mixes: R2MixShelf[] = [];
  const usedAcrossMixes = new Set<string>();

  const claimMix = (
    meta: Omit<R2MixShelf, 'songs' | 'scored'>,
    rawPool: readonly R2Candidate[],
    opts: Omit<R2RunOptions, 'profile' | 'region' | 'timeContext' | 'feedback' | 'explicitFilter' | 'knownTrackIds' | 'knownTrackFingerprints' | 'recentHistoryIds' | 'nowMs' | 'seedKey'>,
    minItems = 4,
  ) => {
    const runOpts = {
      ...opts,
      profile: input.profile,
      region: input.region,
      timeContext: timeCtx,
      feedback: input.feedback,
      explicitFilter: input.explicitFilter,
      knownTrackIds: input.knownTrackIds,
      knownTrackFingerprints: input.knownTrackFingerprints,
      recentHistoryIds: input.recentHistoryIds,
      seedKey: `${dateKey}|${timeCtx.bucket}|${meta.id}`,
      nowMs,
    };
    // Prefer unused playable items first so Home mixes stay varied, and fall back to the
    // full eligible pool if hidden/unavailable/duplicate leftovers leave too few tracks.
    const freshFirst = rawPool.filter((c) => isPlayableAudioSong(c.song) && !usedAcrossMixes.has(c.refKey));
    let scored = freshFirst.length >= minItems ? runRecommendationEngineV2(freshFirst, runOpts) : [];
    if (scored.length < minItems) {
      scored = runRecommendationEngineV2(rawPool, runOpts);
    }
    if (scored.length < minItems) return;
    for (const s of scored) usedAcrossMixes.add(s.candidate.refKey);
    mixes.push({
      ...meta,
      songs: scored.map((s) => s.candidate.song),
      scored,
    });
  };

  if (input.offlineOnly) {
    claimMix(
      {
        id: 'mix_offline_moment',
        kind: 'offline',
        title: isPt ? timeCtx.labelPt : timeCtx.labelEn,
        subtitle: isPt ? 'Seleção offline com base no seu momento.' : 'Offline picks matched to right now.',
        eyebrow: isPt ? 'MIX OFFLINE' : 'OFFLINE MIX',
        reasonBadge: isPt ? 'Offline' : 'Offline',
      },
      input.candidates,
      { intent: 'mood_context', limit: 12, maxPerArtist: 2 },
      3,
    );
    claimMix(
      {
        id: 'mix_offline_fresh',
        kind: 'offline',
        title: isPt ? 'Redescobrir no aparelho' : 'Rediscover on device',
        subtitle: isPt ? 'Faixas salvas offline fora da sua rotação recente.' : 'Saved tracks outside your recent rotation.',
        eyebrow: isPt ? 'FORA DA BOLHA' : 'OUTSIDE THE BUBBLE',
        reasonBadge: isPt ? 'Descoberta' : 'Discovery',
      },
      input.candidates,
      { intent: 'anti_bubble', limit: 12, maxPerArtist: 2 },
      3,
    );
    return mixes;
  }

  // 1. Dynamic Bubble-Escape Mix (guaranteed unheard tracks & excludes top favorite artists!)
  const exploreGenre = pickAntiBubbleExplorationGenre(
    input.profile,
    input.locale,
    dateKey,
    input.region?.culturalHints ?? [],
  );
  const exploreLabel = isPt ? exploreGenre.labelPt : exploreGenre.labelEn;
  claimMix(
    {
      id: 'mix_anti_bubble',
      kind: 'anti_bubble',
      title: isPt ? 'Fora da bolha' : 'Outside your bubble',
      subtitle: isPt
        ? `Artistas novos e pistas perto de ${exploreLabel} para sair da repetição.`
        : `Fresh artists and sounds near ${exploreLabel} to break the repeat cycle.`,
      eyebrow: isPt ? 'DESCOBERTA PURA' : 'PURE DISCOVERY',
      reasonBadge: isPt ? 'Novo som' : 'Fresh sound',
    },
    input.candidates,
    {
      intent: 'anti_bubble',
      excludeKnownTracks: true,
      excludeBubbleArtists: true,
      limit: 12,
      maxPerArtist: 1,
    },
  );

  // 2. Time-of-day dynamic category (Spotify-style rotating slot)
  claimMix(
    {
      id: `mix_moment_${timeCtx.bucket}`,
      kind: 'moment',
      title: isPt ? timeCtx.labelPt : timeCtx.labelEn,
      subtitle: isPt ? 'Categoria que muda conforme o horário do dia.' : 'Dynamic category that shifts through the day.',
      eyebrow: isPt ? 'SEU MOMENTO' : 'RIGHT NOW',
      reasonBadge: isPt ? 'Momento' : 'Mood',
    },
    input.candidates,
    {
      intent: 'mood_context',
      excludeKnownTracks: true,
      limit: 12,
      maxPerArtist: 1,
      minBubbleEscapeSlots: 3,
    },
  );

  // 3. Rotating Artist Radar (comfort + 40% new similar artists)
  if (input.profile.topArtists.length > 0) {
    const artistIdx = hashSeed(`radar|${dateKey}`) % Math.min(3, input.profile.topArtists.length);
    const artistKey = input.profile.topArtists[artistIdx];
    const artistName = input.profile.artistDisplay.get(artistKey) || artistKey;
    claimMix(
      {
        id: 'mix_artist_radar',
        kind: 'radar',
        title: isPt ? `No radar de ${artistName}` : `${artistName} radar`,
        subtitle: isPt
          ? 'Mistura afinidade recente com vozes novas parecidas.'
          : 'Blends recent affinity with similar unheard artists.',
        eyebrow: isPt ? 'MIX DINÂMICO' : 'DYNAMIC MIX',
        reasonBadge: artistName,
      },
      input.candidates,
      {
        intent: 'balanced',
        excludeKnownTracks: true,
        limit: 12,
        maxPerArtist: 2,
        minBubbleEscapeSlots: 4,
      },
    );
  }

  // 4. Optional Regional Scene Mix (only when not turned off by user)
  if (input.region && input.region.subRegionMode !== 'off' && input.region.market !== 'ZZ') {
    const sceneName = input.region.subRegionLabel || input.region.marketLabel;
    const regionalPool = input.candidates.filter(
      (c) => c.sourceBucket === 'regional_scene' || c.marketHint === input.region?.market || c.sourceBucket === 'charts_hits',
    );
    claimMix(
      {
        id: `mix_region_${input.region.subRegionId || input.region.market}`,
        kind: 'region',
        title: isPt ? `Cena ${sceneName}` : `${sceneName} scene`,
        subtitle: isPt
          ? 'O que está vibrando na sua região — sem prender o resto do app.'
          : 'Local sounds from your region — never locking the rest of your feed.',
        eyebrow: isPt ? 'REGIONAL' : 'REGIONAL',
        reasonBadge: sceneName,
      },
      regionalPool,
      {
        intent: 'regional',
        excludeKnownTracks: true,
        limit: 12,
        maxPerArtist: 1,
        minBubbleEscapeSlots: 3,
      },
    );
  }

  // 5. Rotating Genre Explorer Mix (helps eclectic users escape single-bucket monotony)
  const genrePool = input.candidates.filter((c) => c.genres.includes(exploreGenre.slug));
  claimMix(
    {
      id: `mix_genre_${exploreGenre.slug}`,
      kind: 'genre',
      title: isPt ? `Explorar ${exploreLabel}` : `Explore ${exploreLabel}`,
      subtitle: isPt
        ? 'Seleção rotativa diária para ampliar seu repertório.'
        : 'Daily rotating shelf to broaden your rotation.',
      eyebrow: isPt ? 'NOVOS ESTILOS' : 'NEW STYLES',
      reasonBadge: exploreLabel,
    },
    genrePool.length >= 4 ? genrePool : input.candidates,
    {
      intent: 'anti_bubble',
      excludeKnownTracks: true,
      excludeBubbleArtists: true,
      limit: 12,
      maxPerArtist: 1,
    },
  );

  return mixes.slice(0, 6);
}
