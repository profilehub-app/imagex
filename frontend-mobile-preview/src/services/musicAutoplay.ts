/**
 * Autoplay Queue Engine (Layer 3 — "Adicionadas pelo Autoplay").
 *
 * Populates `autoplayQueue` automatically when `autoplayEnabled === true` and
 * Layer 1 (`userQueue`) + Layer 2 (`contextQueue`) <= 2 remaining tracks:
 * - Online: fetches similar/related songs via `getCatalogRadio(provider, songId)`
 *   with deduplication against current track, active queues, and recent history.
 * - Offline / fallback: selects playable tracks from the local library
 *   (restricted strictly to `offlineIndex` entries when `offlineOnly === true`),
 *   prioritizing same-artist and liked recordings so iOS Safari PWA & Android
 *   continue playing seamlessly even without network access.
 */

import type { Song } from '../types/musicCatalog';
import type { MusicConnectMode, MusicQueueEntry } from '../types/musicHub';
import type { MusicRecording } from '../types/musicLab';
import { getCatalogRadio } from './musicCatalogApi';
import { normalizeRecommendationTrackKey } from './musicRecommendations';

export interface AutoplayOfflineIndexEntry {
  blob_key?: string | null;
  cover_blob_key?: string | null;
  release_id?: string | null;
}

export const AUTOPLAY_LOW_WATERMARK_REMAINING = 2;
export const AUTOPLAY_MIN_BUFFER_COUNT = 3;
export const AUTOPLAY_TARGET_COUNT = 10;
export const AUTOPLAY_HISTORY_WINDOW = 30;
export const AUTOPLAY_FAILURE_COOLDOWN_MS = 20_000;

export interface ShouldPopulateAutoplayInput {
  autoplayEnabled: boolean;
  safeModeEnabled: boolean;
  connectMode: MusicConnectMode;
  currentEntry: MusicQueueEntry | null;
  userQueue: readonly MusicQueueEntry[];
  contextQueue: readonly MusicQueueEntry[];
  autoplayQueue: readonly MusicQueueEntry[];
  progressiveContextPending?: boolean;
}

export function shouldPopulateAutoplayQueue(input: ShouldPopulateAutoplayInput): boolean {
  if (!input.autoplayEnabled) return false;
  if (input.safeModeEnabled) return false;
  if (input.connectMode === 'remote_controlling') return false;
  if (!input.currentEntry || input.currentEntry.kind !== 'song') return false;
  if (input.progressiveContextPending) return false;
  if (input.userQueue.length + input.contextQueue.length > AUTOPLAY_LOW_WATERMARK_REMAINING) {
    return false;
  }
  return input.autoplayQueue.length < AUTOPLAY_MIN_BUFFER_COUNT;
}

export interface AutoplayRadioSeed {
  provider: string;
  songId: string;
}

export function extractAutoplayRadioSeed(
  entry: MusicQueueEntry | null | undefined,
  recordings: Record<string, MusicRecording> = {},
): AutoplayRadioSeed | null {
  if (!entry || entry.kind !== 'song') return null;

  if (entry.ref && entry.ref.provider && entry.ref.provider !== 'device' && entry.ref.id) {
    return { provider: entry.ref.provider, songId: entry.ref.id };
  }

  const occAudio = entry.catalogOccurrence?.audio;
  if (occAudio && occAudio.provider && occAudio.provider !== 'device' && occAudio.id) {
    return { provider: occAudio.provider, songId: occAudio.id };
  }

  const rec = entry.recording_id ? recordings[entry.recording_id] : undefined;
  if (rec?.source_ref?.provider && rec.source_ref.provider !== 'device' && rec.source_ref.external_id) {
    return { provider: rec.source_ref.provider, songId: rec.source_ref.external_id };
  }

  if (rec?.track_id && !rec.track_id.startsWith('rec:')) {
    return { provider: 'youtube_music', songId: rec.track_id };
  }

  if (entry.recording_id?.startsWith('rec:youtube_music:')) {
    const id = entry.recording_id.slice('rec:youtube_music:'.length).trim();
    if (id) return { provider: 'youtube_music', songId: id };
  }

  return null;
}

export function pickAutoplaySeedEntry(state: {
  currentEntry: MusicQueueEntry | null;
  userQueue: readonly MusicQueueEntry[];
  contextQueue: readonly MusicQueueEntry[];
  autoplayQueue: readonly MusicQueueEntry[];
}): MusicQueueEntry | null {
  if (state.autoplayQueue.length > 0) {
    const tail = state.autoplayQueue[state.autoplayQueue.length - 1];
    if (tail.kind === 'song') return tail;
  }
  if (state.contextQueue.length > 0) {
    const tail = state.contextQueue[state.contextQueue.length - 1];
    if (tail.kind === 'song') return tail;
  }
  if (state.userQueue.length > 0) {
    const tail = state.userQueue[state.userQueue.length - 1];
    if (tail.kind === 'song') return tail;
  }
  return state.currentEntry?.kind === 'song' ? state.currentEntry : null;
}

export interface AutoplayExclusionSet {
  ids: Set<string>;
  fingerprints: Set<string>;
}

function addEntryExclusions(entry: MusicQueueEntry | null | undefined, out: AutoplayExclusionSet): void {
  if (!entry) return;
  if (entry.recording_id) out.ids.add(entry.recording_id);
  if (entry.ref?.provider && entry.ref.id) {
    out.ids.add(`${entry.ref.provider}:${entry.ref.id}`);
    out.ids.add(entry.ref.id);
    out.ids.add(`rec:${entry.ref.provider}:${entry.ref.id}`);
  }
  const occAudio = entry.catalogOccurrence?.audio;
  if (occAudio?.provider && occAudio.id) {
    out.ids.add(`${occAudio.provider}:${occAudio.id}`);
    out.ids.add(occAudio.id);
  }
  const primaryArtist = (entry.artist_display || '').split(/,\s*/)[0] || '';
  const fp = normalizeRecommendationTrackKey(entry.title, primaryArtist);
  if (fp) out.fingerprints.add(fp);
}

export function buildAutoplayExclusionSet(input: {
  currentEntry: MusicQueueEntry | null;
  userQueue: readonly MusicQueueEntry[];
  contextQueue: readonly MusicQueueEntry[];
  autoplayQueue: readonly MusicQueueEntry[];
  sessionHistory: readonly MusicQueueEntry[];
}): AutoplayExclusionSet {
  const out: AutoplayExclusionSet = {
    ids: new Set<string>(),
    fingerprints: new Set<string>(),
  };
  addEntryExclusions(input.currentEntry, out);
  for (const e of input.userQueue) addEntryExclusions(e, out);
  for (const e of input.contextQueue) addEntryExclusions(e, out);
  for (const e of input.autoplayQueue) addEntryExclusions(e, out);
  const recentHistory = input.sessionHistory.slice(0, AUTOPLAY_HISTORY_WINDOW);
  for (const e of recentHistory) addEntryExclusions(e, out);
  return out;
}

function makeAutoplayEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `qe_ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function mapRadioSongsToAutoplayEntries(
  songs: readonly Song[],
  opts: {
    exclusions: AutoplayExclusionSet;
    explicitFilter?: 'allow' | 'hide_strict';
    recordings?: Record<string, MusicRecording>;
    offlineIndex?: Record<string, AutoplayOfflineIndexEntry>;
    limit?: number;
  },
): MusicQueueEntry[] {
  const limit = opts.limit ?? AUTOPLAY_TARGET_COUNT;
  const explicitFilter = opts.explicitFilter ?? 'allow';
  const recordings = opts.recordings ?? {};
  const offlineIndex = opts.offlineIndex ?? {};

  const seenIds = new Set(opts.exclusions.ids);
  const seenFingerprints = new Set(opts.exclusions.fingerprints);
  const entries: MusicQueueEntry[] = [];

  for (const song of songs) {
    if (entries.length >= limit) break;
    if (!song || !song.available || !song.can_stream || !song.ref?.id) continue;
    if (explicitFilter === 'hide_strict' && song.explicit === true) continue;

    const providerKey = `${song.ref.provider}:${song.ref.id}`;
    const canonicalRecId = `rec:${song.ref.provider}:${song.ref.id}`;
    const primaryArtist = song.artists?.[0]?.name || '';
    const fp = normalizeRecommendationTrackKey(song.title, primaryArtist);

    if (
      seenIds.has(providerKey) ||
      seenIds.has(song.ref.id) ||
      seenIds.has(canonicalRecId) ||
      (fp && seenFingerprints.has(fp))
    ) {
      continue;
    }

    seenIds.add(providerKey);
    seenIds.add(song.ref.id);
    seenIds.add(canonicalRecId);
    if (fp) seenFingerprints.add(fp);

    const existingRec = recordings[canonicalRecId];
    const recId = existingRec ? existingRec.recording_id : canonicalRecId;
    const off = offlineIndex[recId];

    entries.push({
      entry_id: makeAutoplayEntryId(),
      kind: 'song',
      ref: song.ref,
      catalogOccurrence: song.catalogOccurrence,
      artOwner: song.artOwner,
      recording_id: recId,
      release_id: song.album?.id ?? off?.release_id ?? null,
      album_ref: song.album ?? null,
      title: song.title,
      version_tag: song.version_tag ?? null,
      artist_display: (song.artists || []).map((a) => a.name).filter(Boolean).join(', '),
      artists: song.artists || [],
      featuring: song.featuring || [],
      album_title: null,
      art: song.art ?? null,
      cover_blob_key: off?.cover_blob_key ?? null,
      duration_ms: song.duration_ms ?? null,
      explicit: song.explicit ?? null,
    });
  }

  return entries;
}

export function buildLocalLibraryAutoplayEntries(opts: {
  seedEntry: MusicQueueEntry | null;
  recordings: Record<string, MusicRecording>;
  offlineIndex: Record<string, AutoplayOfflineIndexEntry>;
  likedTracks?: Record<string, unknown>;
  exclusions: AutoplayExclusionSet;
  offlineOnly: boolean;
  limit?: number;
}): MusicQueueEntry[] {
  const limit = opts.limit ?? AUTOPLAY_TARGET_COUNT;
  const likedTracks = opts.likedTracks ?? {};
  const seedArtists = new Set(
    (opts.seedEntry?.artist_display || '')
      .split(/,\s*/)
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean),
  );

  const seenIds = new Set(opts.exclusions.ids);
  const seenFingerprints = new Set(opts.exclusions.fingerprints);

  interface ScoredLocal {
    rec: MusicRecording;
    off: AutoplayOfflineIndexEntry | undefined;
    score: number;
  }

  const scored: ScoredLocal[] = [];

  for (const rec of Object.values(opts.recordings)) {
    if (!rec || !rec.recording_id || !rec.title) continue;
    const off = opts.offlineIndex[rec.recording_id];
    const hasOfflineAudio = Boolean(off?.blob_key);
    const hasRemoteSource = Boolean(
      (rec.source_ref?.provider && rec.source_ref.provider !== 'device' && rec.source_ref.external_id) ||
        (rec.track_id && !rec.track_id.startsWith('rec:')),
    );

    if (opts.offlineOnly && !hasOfflineAudio) continue;
    if (!opts.offlineOnly && !hasOfflineAudio && !hasRemoteSource) continue;

    const extId = rec.source_ref?.external_id || rec.track_id || null;
    const provider = rec.source_ref?.provider || (rec.track_id ? 'youtube_music' : 'device');
    const primaryArtist = rec.track_artists?.[0] || '';
    const fp = normalizeRecommendationTrackKey(rec.title, primaryArtist);

    if (
      seenIds.has(rec.recording_id) ||
      (extId && (seenIds.has(extId) || seenIds.has(`${provider}:${extId}`))) ||
      (fp && seenFingerprints.has(fp))
    ) {
      continue;
    }

    let score = 0;
    const recArtists = [...(rec.track_artists || []), ...(rec.featuring_artists || [])];
    if (recArtists.some((a) => seedArtists.has(a.trim().toLowerCase()))) {
      score += 4;
    }
    if (likedTracks[rec.recording_id]) {
      score += 2;
    }
    if (hasOfflineAudio) {
      score += 1;
    }

    scored.push({ rec, off, score });
  }

  // Group-stable sort by score desc, deterministic tie-breaker with mild variety
  scored.sort((a, b) => b.score - a.score || a.rec.recording_id.localeCompare(b.rec.recording_id));

  const result: MusicQueueEntry[] = [];
  for (const { rec, off } of scored) {
    if (result.length >= limit) break;
    const primaryArtist = rec.track_artists?.[0] || '';
    const fp = normalizeRecommendationTrackKey(rec.title, primaryArtist);
    if (fp && seenFingerprints.has(fp)) continue;
    if (fp) seenFingerprints.add(fp);

    const extId = rec.source_ref?.external_id || (rec.track_id && !rec.track_id.startsWith('rec:') ? rec.track_id : null);
    const provider = rec.source_ref?.provider && rec.source_ref.provider !== 'device'
      ? rec.source_ref.provider
      : extId
        ? 'youtube_music'
        : 'device';

    const artists = [...(rec.track_artists || []), ...(rec.featuring_artists || [])].filter(Boolean);
    const mainCredits = (rec.track_artists || []).filter(Boolean).map((name) => ({ name, artist: null }));
    const featCredits = (rec.featuring_artists || []).filter(Boolean).map((name) => ({ name, artist: null }));

    result.push({
      entry_id: makeAutoplayEntryId(),
      kind: 'song',
      ref: {
        provider,
        kind: 'song',
        id: extId || rec.recording_id,
      },
      recording_id: rec.recording_id,
      release_id: off?.release_id ?? null,
      title: rec.title,
      version_tag: rec.version_tag ?? null,
      artist_display: artists.join(', '),
      artists: mainCredits,
      featuring: featCredits,
      album_title: null,
      art: rec.cover_url ? { path: rec.cover_url, role: 'cover', width: 512, height: 512 } : null,
      cover_blob_key: off?.cover_blob_key ?? null,
      duration_ms: rec.duration_ms ?? null,
      explicit: null,
    });
  }

  return result;
}

export interface FetchAutoplayCandidatesOptions {
  currentEntry: MusicQueueEntry;
  userQueue: readonly MusicQueueEntry[];
  contextQueue: readonly MusicQueueEntry[];
  autoplayQueue: readonly MusicQueueEntry[];
  sessionHistory: readonly MusicQueueEntry[];
  recordings: Record<string, MusicRecording>;
  offlineIndex: Record<string, AutoplayOfflineIndexEntry>;
  likedTracks?: Record<string, unknown>;
  explicitFilter?: 'allow' | 'hide_strict';
  offlineOnly: boolean;
  locale: 'pt-BR' | 'en-US';
  market: string;
  signal?: AbortSignal;
  targetCount?: number;
  radioFetcher?: typeof getCatalogRadio;
}

export async function fetchAutoplayCandidates(
  opts: FetchAutoplayCandidatesOptions,
): Promise<MusicQueueEntry[]> {
  const targetCount = opts.targetCount ?? AUTOPLAY_TARGET_COUNT;
  const needed = Math.max(0, targetCount - opts.autoplayQueue.length);
  if (needed === 0) return [];

  const exclusions = buildAutoplayExclusionSet({
    currentEntry: opts.currentEntry,
    userQueue: opts.userQueue,
    contextQueue: opts.contextQueue,
    autoplayQueue: opts.autoplayQueue,
    sessionHistory: opts.sessionHistory,
  });

  const seedEntry = pickAutoplaySeedEntry({
    currentEntry: opts.currentEntry,
    userQueue: opts.userQueue,
    contextQueue: opts.contextQueue,
    autoplayQueue: opts.autoplayQueue,
  });

  if (!opts.offlineOnly) {
    const radioSeed = extractAutoplayRadioSeed(seedEntry, opts.recordings);
    if (radioSeed) {
      const fetcher = opts.radioFetcher ?? getCatalogRadio;
      try {
        const res = await fetcher(radioSeed.provider, radioSeed.songId, {
          locale: opts.locale,
          market: opts.market,
          limit: Math.max(15, needed + 5),
          signal: opts.signal,
        });
        if (opts.signal?.aborted) return [];
        const mapped = mapRadioSongsToAutoplayEntries(res.data?.items || [], {
          exclusions,
          explicitFilter: opts.explicitFilter,
          recordings: opts.recordings,
          offlineIndex: opts.offlineIndex,
          limit: needed,
        });
        if (mapped.length > 0) {
          return mapped;
        }
      } catch {
        if (opts.signal?.aborted) return [];
        // Fall through to local library fallback
      }
    }
  }

  return buildLocalLibraryAutoplayEntries({
    seedEntry,
    recordings: opts.recordings,
    offlineIndex: opts.offlineIndex,
    likedTracks: opts.likedTracks,
    exclusions,
    offlineOnly: opts.offlineOnly,
    limit: needed,
  });
}
