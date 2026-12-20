import type { MusicQueueEntry, PodcastEpisodeRecord } from '../types/musicHub';
import type { MusicRecording, OfflineIndexRecord } from '../types/musicLab';

export type OfflineEligibility =
  | 'verified_edition_offline'
  | 'legacy_local_offline'
  | 'not_offline';

export function normalizeMusicProvider(provider?: string | null): string | null {
  if (!provider) return null;
  return provider === 'youtube' ? 'youtube_music' : provider;
}

export function matchesOccurrence(entry: MusicQueueEntry): boolean {
  const audio = entry.catalogOccurrence?.audio;
  return Boolean(audio && entry.kind === 'song' && entry.ref && entry.ref.provider !== 'device' &&
    audio.provider === entry.ref.provider && audio.id === entry.ref.id &&
    audio.version === entry.version_tag && audio.edition_id === (entry.album_ref?.id ?? null) &&
    (!entry.album_ref || entry.album_ref.provider === audio.provider));
}

/** An alias alone does not prove that a saved recording is the selected remote item. */
export function recordingMatchesQueueSource(entry: MusicQueueEntry, recording?: MusicRecording): boolean {
  if (entry.catalogOccurrence && !matchesOccurrence(entry)) return false;
  if (entry.kind !== 'song' || !entry.ref || entry.ref.provider === 'device') return true;
  const source = recording?.source_ref;
  if (!source?.external_id || source.external_id !== entry.ref.id) return false;
  const sourceProvider = normalizeMusicProvider(source.provider);
  if (sourceProvider !== entry.ref.provider) return false;
  if (entry.catalogOccurrence && entry.catalogOccurrence.audio.version !== (recording?.version_tag ?? null)) return false;
  if (entry.version_tag && recording?.version_tag && entry.version_tag !== recording.version_tag) return false;
  return true;
}

/** The recording metadata may have changed since the offline bytes were saved. */
export function offlineAudioMatchesQueueSource(entry: MusicQueueEntry, offline?: OfflineIndexRecord): boolean {
  if (entry.catalogOccurrence && !matchesOccurrence(entry)) return false;
  if (entry.kind !== 'song' || !entry.ref || entry.ref.provider === 'device') return true;
  const audio = entry.catalogOccurrence?.audio;
  const source = offline?.audio_source;
  if (!source || source.provider !== entry.ref.provider || source.id !== entry.ref.id) return false;
  return !audio || (audio.edition_id === source.edition_id && audio.version === source.version);
}

/**
 * Classifies a stored offline record without weakening catalog occurrence safety.
 * Legacy blobs saved without `audio_source` are `legacy_local_offline` so personal
 * library/offline views can route them through `provider: 'device'` while catalog
 * views never claim unverified edition provenance.
 */
export function classifyOfflineRecord(
  recording: MusicRecording | undefined,
  offline: OfflineIndexRecord | undefined,
  opts?: {
    catalogId?: string | null;
    occurrenceAudio?: {
      provider: string;
      id: string;
      edition_id?: string | null;
      version?: string | null;
    } | null;
  },
): OfflineEligibility {
  if (!offline?.blob_key) return 'not_offline';
  const saved = offline.audio_source;
  const occ = opts?.occurrenceAudio ?? null;
  const catalogId = opts?.catalogId ?? null;

  if (occ) {
    if (!saved) return 'legacy_local_offline';
    const savedProvider = normalizeMusicProvider(saved.provider);
    const occProvider = normalizeMusicProvider(occ.provider);
    const matches =
      savedProvider === occProvider &&
      saved.id === occ.id &&
      (saved.edition_id ?? null) === (occ.edition_id ?? null) &&
      (saved.version ?? null) === (occ.version ?? null);
    return matches ? 'verified_edition_offline' : 'not_offline';
  }

  if (catalogId) {
    if (!saved) return 'legacy_local_offline';
    const savedProvider = normalizeMusicProvider(saved.provider);
    const matches =
      savedProvider === 'youtube_music' &&
      (saved.edition_id ?? null) === catalogId &&
      (saved.version ?? null) === (recording?.version_tag ?? null) &&
      Boolean(recording?.source_ref?.external_id && saved.id === recording.source_ref.external_id);
    return matches ? 'verified_edition_offline' : 'not_offline';
  }

  if (!saved) return 'legacy_local_offline';
  const recExt = recording?.source_ref?.external_id ?? null;
  const recProvider = normalizeMusicProvider(recording?.source_ref?.provider);
  const savedProvider = normalizeMusicProvider(saved.provider);
  if (recExt && recProvider && savedProvider === recProvider && saved.id === recExt) {
    return 'verified_edition_offline';
  }
  if (!recExt && recording?.track_id) return 'verified_edition_offline';
  return 'legacy_local_offline';
}

/**
 * Returns true when a non-catalog library/personal-playlist song with a local
 * offline blob should be queued as `provider: 'device'` so legacy/unnormalized
 * offline records play reliably from local IndexedDB.
 */
export function shouldUseDeviceRefForOfflineSong(
  recording: MusicRecording | undefined,
  offline: OfflineIndexRecord | undefined,
  hasCatalogOccurrence = false,
): boolean {
  if (hasCatalogOccurrence || !offline?.blob_key) return false;
  const saved = offline.audio_source;
  if (!saved) return true;
  if (saved.provider === 'youtube') return true;
  const recExt = recording?.source_ref?.external_id ?? null;
  const recProvider = normalizeMusicProvider(recording?.source_ref?.provider);
  const savedProvider = normalizeMusicProvider(saved.provider);
  if (recExt && recProvider === 'youtube_music' && (savedProvider !== 'youtube_music' || saved.id !== recExt)) {
    return true;
  }
  return false;
}

export function resolveMatchingOfflineBlobKey(
  entry: MusicQueueEntry | null | undefined,
  state: {
    recordings: Record<string, MusicRecording>;
    offlineIndex: Record<string, OfflineIndexRecord>;
    podcastEpisodes?: Record<string, PodcastEpisodeRecord>;
  },
): string | null {
  if (!entry) return null;
  const recId = entry.recording_id;
  const rec = recId ? state.recordings[recId] : undefined;
  const candidateOffline = recId ? state.offlineIndex[recId] : undefined;
  const offEntry =
    recordingMatchesQueueSource(entry, rec) &&
    offlineAudioMatchesQueueSource(entry, candidateOffline)
      ? candidateOffline
      : undefined;
  const epRec =
    entry.kind === 'episode' && entry.ref?.id
      ? state.podcastEpisodes?.[entry.ref.id]
      : undefined;
  return offEntry?.blob_key || epRec?.offline_blob_key || null;
}

export function hasMatchingOfflineCopy(
  entry: MusicQueueEntry | null | undefined,
  state: {
    recordings: Record<string, MusicRecording>;
    offlineIndex: Record<string, OfflineIndexRecord>;
    podcastEpisodes?: Record<string, PodcastEpisodeRecord>;
  },
): boolean {
  return Boolean(resolveMatchingOfflineBlobKey(entry, state));
}

/** Library edits must not retarget a catalog occurrence already in the queue. */
export function patchQueueEntryForOfflineReplacement(
  entry: MusicQueueEntry,
  recordingId: string,
  patch: { provider?: string | null; externalId?: string | null; durationMs?: number | null },
): MusicQueueEntry {
  if (entry.recording_id !== recordingId || patch.durationMs === undefined) return entry;
  if (entry.ref && entry.ref.provider !== 'device') {
    const provider = normalizeMusicProvider(patch.provider);
    if (!provider || provider !== entry.ref.provider || patch.externalId !== entry.ref.id) return entry;
  }
  if (entry.duration_ms === patch.durationMs) return entry;
  return { ...entry, duration_ms: patch.durationMs };
}
