/**
 * Unified Music Action Dispatcher (Phase 3 / C4).
 *
 * Bridges discovered catalog entities (`Song` / `Ref<'song'>`) to the Plan 1
 * playback, offline storage (IDB ArrayBuffer commit), and external export pipelines
 * with idempotent alias reconciliation.
 */

import { refKey, type MediaAccess, type Song } from '../types/musicCatalog';
import type { EntityAliasRecord } from '../types/musicHub';
import type {
  MusicRecording,
  OfflineIndexRecord,
  QualityProfile,
  StoredAudioBlob,
} from '../types/musicLab';
import { getTrackAudioUrl } from './musicApi';
import {
  exportCatalogSong,
  getCatalogSongActions,
  saveCatalogSongOffline,
} from './musicCatalogApi';
import { putEntityAlias } from './musicOfflineDb';

export interface ResolvedPlaybackTarget {
  source: 'offline_blob' | 'remote_stream';
  recordingId: string | null;
  blobKey: string | null;
  url: string | null;
  access: MediaAccess | null;
}

export function findLocalRecordingIdForSong(
  song: Song,
  recordings: Record<string, MusicRecording>,
  aliases: Record<string, EntityAliasRecord>,
): string | null {
  if (song.ref.provider === 'device' && recordings[song.ref.id]) {
    return song.ref.id;
  }
  const key = refKey(song.ref);
  const aliased = aliases[key];
  if (aliased && recordings[aliased.local_id]) {
    return aliased.local_id;
  }
  // Match existing recording by exact external source_ref.external_id
  for (const rec of Object.values(recordings)) {
    if (rec.track_id === song.ref.id || rec.recording_id === song.ref.id) {
      return rec.recording_id;
    }
    if (rec.source_ref?.external_id && rec.source_ref.external_id === song.ref.id) {
      return rec.recording_id;
    }
  }
  return null;
}

export async function resolveSongPlaybackTarget(
  song: Song,
  ctx: {
    recordings: Record<string, MusicRecording>;
    offlineIndex: Record<string, OfflineIndexRecord>;
    aliases: Record<string, EntityAliasRecord>;
    signal?: AbortSignal;
  },
): Promise<ResolvedPlaybackTarget> {
  const localRecId = findLocalRecordingIdForSong(song, ctx.recordings, ctx.aliases);
  if (localRecId && ctx.offlineIndex[localRecId]) {
    return {
      source: 'offline_blob',
      recordingId: localRecId,
      blobKey: ctx.offlineIndex[localRecId].blob_key,
      url: null,
      access: null,
    };
  }
  if (localRecId && ctx.recordings[localRecId]?.track_id) {
    return {
      source: 'remote_stream',
      recordingId: localRecId,
      blobKey: null,
      url: getTrackAudioUrl(ctx.recordings[localRecId].track_id!),
      access: null,
    };
  }
  if (song.ref.provider === 'device') {
    return {
      source: 'remote_stream',
      recordingId: localRecId,
      blobKey: null,
      url: null,
      access: null,
    };
  }
  const res = await getCatalogSongActions(song.ref.provider, song.ref.id, { signal: ctx.signal });
  return {
    source: 'remote_stream',
    recordingId: localRecId,
    blobKey: null,
    url: res.data.stream_path,
    access: res.data,
  };
}

export async function saveDiscoveredSongOffline(
  song: Song,
  opts: {
    quality: QualityProfile;
    existingRecordingId?: string | null;
    releaseId?: string | null;
    commitOffline: (
      indexRecord: OfflineIndexRecord,
      audioBlob: StoredAudioBlob,
      recording: MusicRecording,
    ) => Promise<void>;
    onProgress?: (pct: number) => void;
  },
): Promise<{ recording: MusicRecording; alias: EntityAliasRecord }> {
  opts.onProgress?.(10);
  const serverSaved = await saveCatalogSongOffline(song.ref.provider, song.ref.id, {
    quality: opts.quality,
    recording_id: opts.existingRecordingId ?? null,
    release_id: opts.releaseId ?? null,
  });
  opts.onProgress?.(55);

  const audioRes = await fetch(getTrackAudioUrl(serverSaved.id), { credentials: 'same-origin' });
  if (!audioRes.ok) {
    throw new Error(`offline_audio_fetch_${audioRes.status}`);
  }
  const audioBlobData = await audioRes.blob();
  opts.onProgress?.(85);

  const recordingId = opts.existingRecordingId || `rec:${song.ref.provider}:${song.ref.id}`;
  const blobKey = `blob:${serverSaved.source_id}`;

  const recording: MusicRecording = {
    recording_id: recordingId,
    track_id: serverSaved.id,
    title: song.title,
    version_tag: song.version_tag,
    recording_type: 'unknown',
    track_artists: song.artists.map((a) => a.name),
    featuring_artists: song.featuring.map((a) => a.name),
    duration_ms: song.duration_ms,
    recording_year: null,
    isrc: null,
    source_ref: {
      provider: song.ref.provider,
      external_id: song.ref.id,
      source_url: null,
    },
    manual_override_fields: [],
  };

  const indexRecord: OfflineIndexRecord = {
    recording_id: recordingId,
    release_id: opts.releaseId ?? (song.album ? song.album.id : null),
    quality_profile: opts.quality,
    blob_key: blobKey,
    cover_blob_key: null,
    telemetry: serverSaved.telemetry,
    saved_at: Date.now(),
    byte_size: audioBlobData.size,
    integrity_sha256: serverSaved.source_id,
  };

  const storedAudio: StoredAudioBlob = {
    blob_key: blobKey,
    blob: audioBlobData,
    mime_type: audioBlobData.type || 'audio/mp4',
    byte_size: audioBlobData.size,
    sha256: serverSaved.source_id,
  };

  await opts.commitOffline(indexRecord, storedAudio, recording);

  const alias: EntityAliasRecord = {
    ref_key: refKey(song.ref),
    provider: song.ref.provider,
    kind: song.ref.kind,
    external_id: song.ref.id,
    local_id: recordingId,
    updated_at: Date.now(),
  };
  await putEntityAlias(alias);
  opts.onProgress?.(100);

  return { recording, alias };
}

export async function exportDiscoveredSongToFile(
  song: Song,
  quality: QualityProfile = 'source_original',
): Promise<{ blob: Blob; filename: string }> {
  if (!song.can_export) {
    throw new Error('catalog_capability_unavailable');
  }
  return exportCatalogSong(song.ref.provider, song.ref.id, { quality });
}
