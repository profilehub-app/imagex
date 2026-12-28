/**
 * Canonical QueueEntry <-> MusicRecording / MusicPlaylistEntry helpers.
 *
 * Single source of truth shared by:
 * - MusicQueue ("Save queue as playlist")
 * - MusicGlobalAddToPlaylistHost ("Add current playing track to playlist")
 * - musicOfflineDb (atomic createPlaylistWithTracks, bulkImportPlaylistTracks, repairCorruptedRecordings)
 * - MusicPlaylist (legacy orphan recovery)
 *
 * Zero `as unknown as` casts; strictly adheres to `types/musicLab.ts` & `types/musicHub.ts`.
 */

import type { MusicQueueEntry } from '../types/musicHub';
import type {
  MusicPlaylistEntry,
  MusicRecording,
  MusicSourceRef,
  RecordingType,
} from '../types/musicLab';

export const CATALOG_ART_PATH_RE =
  /^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[A-Za-z0-9_-]+$/;

export const REC_PROVIDER_ID_RE = /^rec:([a-z0-9_]+):([A-Za-z0-9_-]{3,})$/;

export const VALID_RECORDING_TYPES: ReadonlySet<RecordingType> = new Set<RecordingType>([
  'studio',
  'original_demo',
  'remix',
  'remaster',
  'live',
  'acoustic',
  'duet',
  'unknown',
]);

export interface PlaylistTrackImportRef {
  recording_id: string;
  release_id: string | null;
  art_path?: string | null;
  artOwner?: MusicPlaylistEntry['artOwner'];
  catalogOccurrence?: MusicPlaylistEntry['catalogOccurrence'];
  source_occurrence_id?: string | null;
  catalog_source_id?: string | null;
}

const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const SAFE_RELATIVE_API_PATH_RE = /^\/api\/[A-Za-z0-9/_.-]+$/;
const IDB_COVER_URI_RE = /^idb-cover:[A-Za-z0-9:_-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const UNKNOWN_ARTIST_LOWER = new Set(['unknown artist', 'artista desconhecido']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeProviderToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function parseProviderExternalIdFromRecordingId(
  recordingId: string | null | undefined,
): { provider: string; external_id: string } | null {
  const id = toNonEmptyString(recordingId);
  if (!id) return null;
  const match = REC_PROVIDER_ID_RE.exec(id);
  if (!match) return null;
  return { provider: match[1], external_id: match[2] };
}

export function isValidCatalogArtPath(path: string | null | undefined): path is string {
  return typeof path === 'string' && CATALOG_ART_PATH_RE.test(path);
}

export function sanitizePersistableCoverUrl(
  raw: unknown,
  opts?: { allowLocalIdb?: boolean },
): string | null {
  const str = toNonEmptyString(raw);
  if (!str) return null;
  if (CONTROL_CHAR_RE.test(str)) return null;
  const lower = str.toLowerCase();
  if (
    lower.startsWith('blob:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:')
  ) {
    return null;
  }
  if (IDB_COVER_URI_RE.test(str)) {
    return opts?.allowLocalIdb ? str : null;
  }
  if (CATALOG_ART_PATH_RE.test(str)) return str;
  if (SAFE_RELATIVE_API_PATH_RE.test(str)) return str;
  if (SAFE_HTTP_URL_RE.test(str)) return str;
  return null;
}

export function stripLocalOnlyCoverForSync<T extends { cover_url?: string | null }>(
  recording: T,
): T {
  const sanitizedRemote = sanitizePersistableCoverUrl(recording.cover_url, {
    allowLocalIdb: false,
  });
  if (sanitizedRemote === (recording.cover_url ?? null)) {
    return recording;
  }
  return {
    ...recording,
    cover_url: sanitizedRemote,
  };
}

function normalizeArtistsFromDisplay(display: string | null | undefined): string[] {
  const raw = toNonEmptyString(display);
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (UNKNOWN_ARTIST_LOWER.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeStringArray(value: unknown): { items: string[]; changed: boolean } {
  if (!Array.isArray(value)) {
    return { items: [], changed: value !== undefined && value !== null };
  }
  const seen = new Set<string>();
  const items: string[] = [];
  let changed = false;
  for (const item of value) {
    if (typeof item !== 'string') {
      changed = true;
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      changed = true;
      continue;
    }
    if (trimmed !== item) changed = true;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      changed = true;
      continue;
    }
    seen.add(key);
    items.push(trimmed);
  }
  return { items, changed };
}

export function resolveRecordingIdFromQueueEntry(
  entry: MusicQueueEntry | null | undefined,
): string | null {
  if (!entry || entry.kind !== 'song') return null;

  const direct = toNonEmptyString(entry.recording_id);
  if (direct) return direct;

  const providerRaw = toNonEmptyString(entry.ref?.provider) ?? 'youtube_music';
  const provider = normalizeProviderToken(providerRaw) || 'youtube_music';
  const externalId =
    toNonEmptyString(entry.ref?.id) ?? toNonEmptyString(entry.video_id);
  if (externalId) {
    return `rec:${provider}:${externalId}`;
  }

  return null;
}

export function buildRecordingFromQueueEntry(
  entry: MusicQueueEntry | null | undefined,
  resolvedRecordingId?: string | null,
): MusicRecording | null {
  if (!entry || entry.kind !== 'song') return null;
  const recordingId =
    toNonEmptyString(resolvedRecordingId) ?? resolveRecordingIdFromQueueEntry(entry);
  if (!recordingId) return null;

  const parsed = parseProviderExternalIdFromRecordingId(recordingId);
  const provider =
    normalizeProviderToken(
      toNonEmptyString(entry.ref?.provider) ?? parsed?.provider ?? '',
    ) || 'unknown';
  const externalId =
    toNonEmptyString(entry.ref?.id) ??
    toNonEmptyString(entry.video_id) ??
    parsed?.external_id ??
    null;

  const sourceUrl =
    provider === 'youtube_music' && externalId
      ? `https://music.youtube.com/watch?v=${externalId}`
      : null;

  const sourceRef: MusicSourceRef | null =
    provider !== 'unknown' || externalId
      ? {
          provider,
          external_id: externalId,
          source_url: sourceUrl,
        }
      : null;

  const title = toNonEmptyString(entry.title) ?? recordingId;
  const trackArtists = normalizeArtistsFromDisplay(entry.artist_display);
  const durationMs =
    typeof entry.duration_ms === 'number' &&
    Number.isFinite(entry.duration_ms) &&
    entry.duration_ms > 0
      ? Math.round(entry.duration_ms)
      : null;

  const coverUrl =
    sanitizePersistableCoverUrl(entry.art?.path, { allowLocalIdb: true }) ??
    sanitizePersistableCoverUrl(entry.album_art?.path, { allowLocalIdb: true }) ??
    (entry.cover_blob_key
      ? sanitizePersistableCoverUrl(`idb-cover:${entry.cover_blob_key}`, {
          allowLocalIdb: true,
        })
      : null);

  return {
    recording_id: recordingId,
    track_id: null,
    title,
    version_tag: toNonEmptyString(entry.version_tag),
    recording_type: 'unknown',
    track_artists: trackArtists,
    featuring_artists: [],
    duration_ms: durationMs,
    recording_year: null,
    isrc: null,
    source_ref: sourceRef,
    cover_url: coverUrl ?? undefined,
    manual_override_fields: [],
  };
}

export function queueEntryToPlaylistRef(
  entry: MusicQueueEntry | null | undefined,
  recordingIdOverride?: string | null,
): PlaylistTrackImportRef | null {
  if (!entry || entry.kind !== 'song') return null;
  const recordingId =
    toNonEmptyString(recordingIdOverride) ?? resolveRecordingIdFromQueueEntry(entry);
  if (!recordingId) return null;

  const candidateArt = toNonEmptyString(entry.art?.path) ?? toNonEmptyString(entry.album_art?.path);
  const artPath = isValidCatalogArtPath(candidateArt) ? candidateArt : null;

  const ref: PlaylistTrackImportRef = {
    recording_id: recordingId,
    release_id: toNonEmptyString(entry.release_id),
  };
  if (artPath) ref.art_path = artPath;
  if (entry.artOwner !== undefined) ref.artOwner = entry.artOwner;
  if (entry.catalogOccurrence !== undefined) ref.catalogOccurrence = entry.catalogOccurrence;
  if (entry.ref?.id) {
    ref.catalog_source_id = entry.ref.id;
  }
  return ref;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSourceRef(a: MusicSourceRef | null, b: MusicSourceRef | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    a.external_id === b.external_id &&
    a.source_url === b.source_url
  );
}

export function mergeRecordingPreservingLocal(
  existing: MusicRecording | null | undefined,
  incoming: MusicRecording,
): { merged: MusicRecording; changed: boolean } {
  if (!existing) {
    const cleanCover = sanitizePersistableCoverUrl(incoming.cover_url, {
      allowLocalIdb: true,
    });
    const cleanIncoming: MusicRecording = {
      ...incoming,
      cover_url: cleanCover ?? undefined,
      manual_override_fields: normalizeStringArray(incoming.manual_override_fields).items,
    };
    return { merged: cleanIncoming, changed: true };
  }

  const existingOverrides = normalizeStringArray(existing.manual_override_fields).items;
  const incomingOverrides = normalizeStringArray(incoming.manual_override_fields).items;
  const lockedSet = new Set<string>(existingOverrides);
  const unionOverrides = Array.from(new Set<string>([...existingOverrides, ...incomingOverrides]));
  const isLocked = (field: string): boolean => lockedSet.has(field);

  const existingTitle = toNonEmptyString(existing.title);
  const incomingTitle = toNonEmptyString(incoming.title);
  const existingHasRealTitle = Boolean(existingTitle && existingTitle !== existing.recording_id);
  const incomingHasRealTitle = Boolean(incomingTitle && incomingTitle !== incoming.recording_id);
  const title =
    isLocked('title') || existingHasRealTitle
      ? existing.title
      : incomingHasRealTitle
        ? incomingTitle!
        : existing.title || incoming.title;

  const version_tag =
    isLocked('version_tag') || toNonEmptyString(existing.version_tag)
      ? existing.version_tag
      : incoming.version_tag;

  const existingTypeValid =
    VALID_RECORDING_TYPES.has(existing.recording_type) && existing.recording_type !== 'unknown';
  const incomingTypeValid =
    VALID_RECORDING_TYPES.has(incoming.recording_type) && incoming.recording_type !== 'unknown';
  const recording_type: RecordingType =
    isLocked('recording_type') || existingTypeValid
      ? VALID_RECORDING_TYPES.has(existing.recording_type)
        ? existing.recording_type
        : 'unknown'
      : incomingTypeValid
        ? incoming.recording_type
        : 'unknown';

  const existingArtists = existing.track_artists.filter(
    (a) => Boolean(a.trim()) && !UNKNOWN_ARTIST_LOWER.has(a.trim().toLowerCase()),
  );
  const incomingArtists = incoming.track_artists.filter(
    (a) => Boolean(a.trim()) && !UNKNOWN_ARTIST_LOWER.has(a.trim().toLowerCase()),
  );
  const track_artists =
    isLocked('track_artists') || existingArtists.length > 0
      ? existing.track_artists
      : incomingArtists.length > 0
        ? incomingArtists
        : existing.track_artists;

  const featuring_artists =
    isLocked('featuring_artists') || existing.featuring_artists.length > 0
      ? existing.featuring_artists
      : incoming.featuring_artists;

  const duration_ms =
    isLocked('duration_ms') || (typeof existing.duration_ms === 'number' && existing.duration_ms > 0)
      ? existing.duration_ms
      : incoming.duration_ms;

  const recording_year =
    isLocked('recording_year') ||
    (typeof existing.recording_year === 'number' && existing.recording_year > 0)
      ? existing.recording_year
      : incoming.recording_year;

  const isrc =
    isLocked('isrc') || toNonEmptyString(existing.isrc) ? existing.isrc : incoming.isrc;

  const existingCover = sanitizePersistableCoverUrl(existing.cover_url, { allowLocalIdb: true });
  const incomingCover = sanitizePersistableCoverUrl(incoming.cover_url, { allowLocalIdb: true });
  const cover_url =
    isLocked('cover_url') || existingCover
      ? (existingCover ?? existing.cover_url)
      : (incomingCover ?? undefined);

  let source_ref: MusicSourceRef | null = existing.source_ref;
  if (!isLocked('source_ref') && incoming.source_ref) {
    if (!existing.source_ref) {
      source_ref = incoming.source_ref;
    } else {
      const mergedProvider =
        existing.source_ref.provider && existing.source_ref.provider !== 'unknown'
          ? existing.source_ref.provider
          : incoming.source_ref.provider || existing.source_ref.provider;
      const mergedExternalId =
        toNonEmptyString(existing.source_ref.external_id) ??
        toNonEmptyString(incoming.source_ref.external_id);
      const mergedSourceUrl =
        toNonEmptyString(existing.source_ref.source_url) ??
        toNonEmptyString(incoming.source_ref.source_url);
      source_ref = {
        provider: mergedProvider,
        external_id: mergedExternalId,
        source_url: mergedSourceUrl,
      };
    }
  }

  const track_id = toNonEmptyString(existing.track_id) ?? toNonEmptyString(incoming.track_id);

  const merged: MusicRecording = {
    recording_id: existing.recording_id,
    track_id: track_id ?? null,
    title,
    version_tag,
    recording_type,
    track_artists,
    featuring_artists,
    duration_ms,
    recording_year,
    isrc,
    source_ref,
    cover_url: cover_url ?? undefined,
    manual_override_fields: unionOverrides,
  };

  const changed =
    merged.track_id !== (existing.track_id ?? null) ||
    merged.title !== existing.title ||
    merged.version_tag !== existing.version_tag ||
    merged.recording_type !== existing.recording_type ||
    !sameStringArray(merged.track_artists, existing.track_artists) ||
    !sameStringArray(merged.featuring_artists, existing.featuring_artists) ||
    merged.duration_ms !== existing.duration_ms ||
    merged.recording_year !== existing.recording_year ||
    merged.isrc !== existing.isrc ||
    (merged.cover_url ?? null) !== (existing.cover_url ?? null) ||
    !sameSourceRef(merged.source_ref, existing.source_ref) ||
    !sameStringArray(merged.manual_override_fields, existing.manual_override_fields);

  return { merged, changed };
}

const ALLOWED_RECORDING_KEYS = new Set<string>([
  'recording_id',
  'track_id',
  'title',
  'version_tag',
  'recording_type',
  'track_artists',
  'featuring_artists',
  'duration_ms',
  'recording_year',
  'isrc',
  'source_ref',
  'cover_url',
  'manual_override_fields',
]);

export function sanitizeCorruptedRecording(raw: unknown): {
  recording: MusicRecording | null;
  repaired: boolean;
} {
  if (!isRecord(raw)) {
    return { recording: null, repaired: false };
  }
  const recordingId = toNonEmptyString(raw.recording_id);
  if (!recordingId) {
    return { recording: null, repaired: false };
  }

  let repaired = recordingId !== raw.recording_id;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RECORDING_KEYS.has(key)) {
      repaired = true;
    }
  }

  const overridesNorm = normalizeStringArray(raw.manual_override_fields);
  if (overridesNorm.changed) repaired = true;
  const lockedSet = new Set<string>(overridesNorm.items);

  const rawType = toNonEmptyString(raw.recording_type);
  const recording_type: RecordingType =
    rawType && VALID_RECORDING_TYPES.has(rawType as RecordingType)
      ? (rawType as RecordingType)
      : 'unknown';
  if (recording_type !== raw.recording_type) repaired = true;

  const rawTitle = toNonEmptyString(raw.title);
  const title = rawTitle ?? recordingId;
  if (title !== raw.title) repaired = true;

  const trackArtistsNorm = normalizeStringArray(raw.track_artists);
  if (trackArtistsNorm.changed) repaired = true;
  const cleanTrackArtists = lockedSet.has('track_artists')
    ? trackArtistsNorm.items
    : trackArtistsNorm.items.filter((a) => !UNKNOWN_ARTIST_LOWER.has(a.toLowerCase()));
  if (cleanTrackArtists.length !== trackArtistsNorm.items.length) repaired = true;

  const featuringNorm = normalizeStringArray(raw.featuring_artists);
  if (featuringNorm.changed) repaired = true;

  let source_ref: MusicSourceRef | null = null;
  if (isRecord(raw.source_ref)) {
    const provider =
      toNonEmptyString(raw.source_ref.provider) ??
      parseProviderExternalIdFromRecordingId(recordingId)?.provider ??
      'unknown';
    const external_id =
      toNonEmptyString(raw.source_ref.external_id) ??
      toNonEmptyString(raw.source_ref.id) ??
      null;
    const source_url =
      toNonEmptyString(raw.source_ref.source_url) ??
      toNonEmptyString(raw.source_ref.url) ??
      null;
    if (
      'id' in raw.source_ref ||
      'url' in raw.source_ref ||
      provider !== raw.source_ref.provider ||
      external_id !== (raw.source_ref.external_id ?? null) ||
      source_url !== (raw.source_ref.source_url ?? null)
    ) {
      repaired = true;
    }
    source_ref = { provider, external_id, source_url };
  } else if (raw.source_ref !== null && raw.source_ref !== undefined) {
    repaired = true;
  }

  const existingCover = sanitizePersistableCoverUrl(raw.cover_url, { allowLocalIdb: true });
  const legacyArtPath = sanitizePersistableCoverUrl(raw.art_path, { allowLocalIdb: true });
  const cover_url = existingCover ?? legacyArtPath ?? undefined;
  if (
    'art_path' in raw ||
    (cover_url ?? null) !== (toNonEmptyString(raw.cover_url) ?? null)
  ) {
    repaired = true;
  }

  const duration_ms =
    typeof raw.duration_ms === 'number' && Number.isFinite(raw.duration_ms) && raw.duration_ms > 0
      ? Math.round(raw.duration_ms)
      : null;
  if (duration_ms !== (raw.duration_ms ?? null)) repaired = true;

  const recording_year =
    typeof raw.recording_year === 'number' &&
    Number.isFinite(raw.recording_year) &&
    raw.recording_year >= 1900 &&
    raw.recording_year <= 2100
      ? Math.trunc(raw.recording_year)
      : null;
  if (recording_year !== (raw.recording_year ?? null)) repaired = true;

  const track_id = toNonEmptyString(raw.track_id);
  const version_tag = toNonEmptyString(raw.version_tag);
  const isrc = toNonEmptyString(raw.isrc);

  const recording: MusicRecording = {
    recording_id: recordingId,
    track_id,
    title,
    version_tag,
    recording_type,
    track_artists: cleanTrackArtists,
    featuring_artists: featuringNorm.items,
    duration_ms,
    recording_year,
    isrc,
    source_ref,
    cover_url,
    manual_override_fields: overridesNorm.items,
  };

  return { recording, repaired };
}

export interface CollectQueueForPlaylistInput {
  currentEntry?: MusicQueueEntry | null;
  userQueue?: readonly MusicQueueEntry[];
  contextQueue?: readonly MusicQueueEntry[];
  autoplayQueue?: readonly MusicQueueEntry[];
}

export interface CollectedQueuePlaylistPayload {
  recordingsToUpsert: MusicRecording[];
  orderedRefs: PlaylistTrackImportRef[];
  skippedCount: number;
}

/**
 * Collects playable song entries from the active 3-layer queue.
 * - Base order: currentEntry -> userQueue -> contextQueue.
 * - autoplayQueue is excluded by default to avoid polluting curated playlists,
 *   and only included as fallback when both userQueue and contextQueue are empty.
 * - Deduplicates deterministically by recording_id (preserving first occurrence
 *   while upgrading missing valid art_path / cover_url from later duplicates).
 */
export function collectQueueEntriesForPlaylist(
  input: CollectQueueForPlaylistInput,
): CollectedQueuePlaylistPayload {
  const userQ = input.userQueue ?? [];
  const contextQ = input.contextQueue ?? [];
  const autoplayQ = input.autoplayQueue ?? [];

  const includeAutoplay = userQ.length === 0 && contextQ.length === 0 && autoplayQ.length > 0;

  const rawCandidates = [
    input.currentEntry ?? null,
    ...userQ,
    ...contextQ,
    ...(includeAutoplay ? autoplayQ : []),
  ].filter((e): e is MusicQueueEntry => e !== null && e.kind === 'song');

  const recordingsById = new Map<string, MusicRecording>();
  const refsById = new Map<string, PlaylistTrackImportRef>();
  const orderedIds: string[] = [];
  let skippedCount = 0;

  for (const entry of rawCandidates) {
    const recordingId = resolveRecordingIdFromQueueEntry(entry);
    if (!recordingId) {
      skippedCount += 1;
      continue;
    }
    const rec = buildRecordingFromQueueEntry(entry, recordingId);
    const ref = queueEntryToPlaylistRef(entry, recordingId);
    if (!rec || !ref) {
      skippedCount += 1;
      continue;
    }

    const existingRec = recordingsById.get(recordingId);
    if (!existingRec) {
      recordingsById.set(recordingId, rec);
      refsById.set(recordingId, ref);
      orderedIds.push(recordingId);
    } else {
      const { merged } = mergeRecordingPreservingLocal(existingRec, rec);
      recordingsById.set(recordingId, merged);
      const existingRef = refsById.get(recordingId)!;
      if (!existingRef.art_path && ref.art_path) {
        refsById.set(recordingId, { ...existingRef, art_path: ref.art_path });
      }
    }
  }

  return {
    recordingsToUpsert: orderedIds.map((id) => recordingsById.get(id)!),
    orderedRefs: orderedIds.map((id) => refsById.get(id)!),
    skippedCount,
  };
}

export function buildPlaylistEntryFromRef(
  ref: PlaylistTrackImportRef,
  entryId: string,
  playlistPosition: number,
  addedAt: number,
): MusicPlaylistEntry {
  const entry: MusicPlaylistEntry = {
    entry_id: entryId,
    recording_id: ref.recording_id,
    release_id: ref.release_id ?? null,
    playlist_position: playlistPosition,
    added_at: addedAt,
  };
  if (isValidCatalogArtPath(ref.art_path)) entry.art_path = ref.art_path;
  if (ref.artOwner !== undefined) entry.artOwner = ref.artOwner;
  if (ref.catalogOccurrence !== undefined) entry.catalogOccurrence = ref.catalogOccurrence;
  if (ref.source_occurrence_id !== undefined) {
    entry.source_occurrence_id = ref.source_occurrence_id;
  }
  if (ref.catalog_source_id !== undefined) {
    entry.catalog_source_id = ref.catalog_source_id;
  }
  return entry;
}
