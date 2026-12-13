import type { MusicQueueEntry } from '../types/musicHub';
import type { MusicRecording, OfflineIndexRecord } from '../types/musicLab';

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
  const sourceProvider = source.provider === 'youtube' ? 'youtube_music' : source.provider;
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

/** Library edits must not retarget a catalog occurrence already in the queue. */
export function patchQueueEntryForOfflineReplacement(
  entry: MusicQueueEntry,
  recordingId: string,
  patch: { provider?: string | null; externalId?: string | null; durationMs?: number | null },
): MusicQueueEntry {
  if (entry.recording_id !== recordingId || patch.durationMs === undefined) return entry;
  if (entry.ref && entry.ref.provider !== 'device') {
    const provider = patch.provider === 'youtube' ? 'youtube_music' : patch.provider;
    if (!provider || provider !== entry.ref.provider || patch.externalId !== entry.ref.id) return entry;
  }
  if (entry.duration_ms === patch.durationMs) return entry;
  return { ...entry, duration_ms: patch.durationMs };
}
