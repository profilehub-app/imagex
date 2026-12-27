/**
 * Unified Music Action Dispatcher (Phase 3 / C4).
 *
 * Bridges discovered catalog entities (`Song` / `Ref<'song'>`) to the Plan 1
 * playback, offline storage (IDB ArrayBuffer commit), and external export pipelines
 * with idempotent alias reconciliation.
 */

import { computeSha256Hex } from './musicSha256';
export { computeSha256Hex } from './musicSha256';
import { normalizeMusicProvider } from './musicPlaybackIdentity';
import { refKey, type MediaAccess, type Song } from '../types/musicCatalog';
import type { EntityAliasRecord } from '../types/musicHub';
import type {
  MusicRecording,
  AudioTelemetry,
  OfflineIndexRecord,
  QualityProfile,
  StoredAudioBlob,
} from '../types/musicLab';
import { getTrackAudioUrl, rememberMusicAccess } from './musicApi';
import {
  exportCatalogSong,
  getCatalogSong,
  getCatalogSongActions,
  downloadCatalogAudio,
} from './musicCatalogApi';
import {
  cacheRemoteCoverBlob,
  getCachedRemoteCoverBlob,
  notifyCoverBlobSaved,
} from './musicCoverBlobCache';
import {
  extractIdbCoverKey,
  isIdbCoverUri,
  normalizeMusicCoverUrl,
} from './musicCoverArt';
import {
  getCoverBlob,
  putCoverBlob,
  putEntityAlias,
  saveCoverAndLinkReleaseOffline,
  sniffImageMime,
} from './musicOfflineDb';
import { getPersistentCoverBlob } from './musicPersistentCoverCache';

export interface ResolvedPlaybackTarget {
  source: 'offline_blob' | 'remote_stream';
  recordingId: string | null;
  blobKey: string | null;
  url: string | null;
  access: MediaAccess | null;
}

export function findLocalRecordingIdForSong(
  song: Pick<Song, 'ref'>,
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

export function getOfflineSongIds(
  offline: Record<string, OfflineIndexRecord>,
  recordings: Record<string, MusicRecording>,
  aliases: Record<string, EntityAliasRecord>,
): ReadonlySet<string> {
  const ids = new Set(Object.keys(offline));
  for (const id of ids) {
    const externalId = recordings[id]?.source_ref?.external_id;
    if (externalId) ids.add(externalId);
  }
  for (const alias of Object.values(aliases)) if (offline[alias.local_id]) ids.add(alias.external_id);
  return ids;
}

export function getLikedSongIds(
  likedTracks: Record<string, unknown>,
  recordings: Record<string, MusicRecording>,
  aliases: Record<string, EntityAliasRecord>,
): ReadonlySet<string> {
  const ids = new Set(Object.keys(likedTracks));
  for (const id of Array.from(ids)) {
    const rec = recordings[id];
    const externalId = rec?.source_ref?.external_id;
    if (externalId) ids.add(externalId);
    if (rec?.track_id) ids.add(rec.track_id);
    if (!externalId && id.startsWith('rec:')) {
      const parts = id.split(':');
      if (parts.length >= 3) {
        const rawExt = parts.slice(2).join(':');
        if (rawExt) ids.add(rawExt);
      }
    }
  }
  for (const alias of Object.values(aliases)) {
    if (ids.has(alias.local_id)) ids.add(alias.external_id);
    if (ids.has(alias.external_id)) ids.add(alias.local_id);
  }
  return ids;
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
    existingRecording?: MusicRecording | null;
    releaseId?: string | null;
    coverKey?: string | null;
    fallbackCoverKey?: string | null;
    signal?: AbortSignal;
    commitOffline: (
      indexRecord: OfflineIndexRecord,
      audioBlob: StoredAudioBlob,
      recording: MusicRecording,
    ) => Promise<void>;
    onPersisting?: () => void;
  },
): Promise<{ recording: MusicRecording; alias: EntityAliasRecord }> {
  const existing = opts.existingRecording;
  // A catalog selection must fetch that catalog item. An associated local
  // track can be another recording even when an alias links both records.
  const localTrackId = song.ref.provider === 'device' ? existing?.track_id : null;
  const audioRes = localTrackId
    ? await fetch(getTrackAudioUrl(localTrackId), { cache: 'no-store', credentials: 'same-origin', signal: opts.signal })
    : await downloadCatalogAudio(song.ref.provider, song.ref.id, opts.quality, opts.signal, song.catalogOccurrence);
  rememberMusicAccess(audioRes.status, true);
  if (audioRes.status !== 200) {
    throw new Error(`offline_audio_fetch_${audioRes.status}`);
  }
  const mime = audioRes.headers.get('Content-Type')?.split(';')[0] || '';
  const expectedDigest = audioRes.headers.get('X-ImageX-Audio-SHA256') || '';
  const expectedLength = audioRes.headers.get('Content-Length');
  const bytes = await audioRes.arrayBuffer();
  if (!bytes.byteLength || (expectedLength !== null && Number(expectedLength) !== bytes.byteLength) ||
      !/^[a-f0-9]{64}$/.test(expectedDigest) || !/^(audio\/|video\/(mp4|webm)$)/i.test(mime)) {
    throw new Error('offline_audio_invalid');
  }
  const digest = await computeSha256Hex(bytes);
  if (digest !== expectedDigest) throw new Error('offline_audio_integrity');
  const rawTelemetry = audioRes.headers.get('X-ImageX-Audio-Telemetry');
  const effectiveQuality = localTrackId ? 'source_original' : opts.quality;
  const telemetry: AudioTelemetry = rawTelemetry ? JSON.parse(rawTelemetry) : {
    quality_profile: effectiveQuality,
    processing_mode: 'stream_copy',
    fallback_reason: null,
    source: { codec: null, container: null, bitrate_kbps: null, bitrate_mode: 'unknown', sample_rate_hz: null, channels: null, size_bytes: bytes.byteLength, is_lossless: /flac|wav/.test(mime) },
    saved_file: null,
  };
  const audioBlobData = new Blob([bytes], { type: mime });
  const recordingId = opts.existingRecordingId || `rec:${song.ref.provider}:${song.ref.id}`;
  const blobKey = `blob:${digest}`;

  const normalizedProvider = normalizeMusicProvider(song.ref.provider) ?? song.ref.provider;
  const existingSourceProvider = normalizeMusicProvider(existing?.source_ref?.provider);
  const existingHasDifferentSource = Boolean(
    existing?.source_ref?.external_id &&
      (existing.source_ref.external_id !== song.ref.id ||
        (existingSourceProvider && existingSourceProvider !== normalizedProvider)),
  );
  const YT_RECORDING_ID_RE = /^rec:(?:youtube_music|yt):([A-Za-z0-9_-]{6,32})$/;
  const normalizedExistingCover = normalizeMusicCoverUrl(existing?.cover_url);
  const normalizedSongArt = normalizeMusicCoverUrl(song.art?.path);
  const coverUrl = normalizedExistingCover || normalizedSongArt || null;
  let recording: MusicRecording = existing
    ? {
        ...existing,
        ...(existing.cover_url || !coverUrl ? {} : { cover_url: coverUrl }),
        ...(localTrackId || existingHasDifferentSource || existing.source_ref?.external_id
          ? {}
          : {
              source_ref: {
                provider: normalizedProvider,
                external_id: song.ref.id,
                source_url: existing.source_ref?.source_url ?? null,
              },
            }),
      }
    : {
        recording_id: recordingId,
        track_id: null,
        title: song.title,
        version_tag: song.version_tag,
        recording_type: 'unknown',
        track_artists: song.artists.map((a) => a.name),
        featuring_artists: song.featuring.map((a) => a.name),
        duration_ms: song.duration_ms,
        recording_year: null,
        isrc: null,
        source_ref: {
          provider: normalizedProvider,
          external_id: song.ref.id,
          source_url: null,
        },
        cover_url: coverUrl,
        manual_override_fields: [],
      };

  const targetReleaseId = opts.releaseId ?? (song.album ? song.album.id : null);
  let resolvedCoverKey = opts.coverKey ?? null;
  if (!resolvedCoverKey) {
    const ownCoverKey = targetReleaseId ? `catalog-cover:${targetReleaseId}` : `track-cover:${recordingId}`;
    const existingOwn = await getCoverBlob(ownCoverKey).catch(() => undefined);
    if (existingOwn?.blob) {
      resolvedCoverKey = ownCoverKey;
    } else if (targetReleaseId && !targetReleaseId.startsWith('catalog:')) {
      const prefixedKey = `catalog-cover:catalog:youtube_music:${targetReleaseId}`;
      const existingPrefixed = await getCoverBlob(prefixedKey).catch(() => undefined);
      if (existingPrefixed?.blob) {
        resolvedCoverKey = prefixedKey;
      }
    }
    if (!resolvedCoverKey && targetReleaseId) {
      const existingTrack = await getCoverBlob(`track-cover:${recordingId}`).catch(() => undefined);
      if (existingTrack?.blob) {
        resolvedCoverKey = `track-cover:${recordingId}`;
      }
    }

    if (!resolvedCoverKey) {
      const coverCandidates: string[] = [];
      const seenCandidates = new Set<string>();
      const addCandidate = (value: string | null | undefined) => {
        const cleaned = normalizeMusicCoverUrl(value);
        if (!cleaned || seenCandidates.has(cleaned)) return;
        seenCandidates.add(cleaned);
        coverCandidates.push(cleaned);
      };
      addCandidate(song.art?.path);
      addCandidate(existing?.cover_url);

      const persistBlob = async (
        blob: Blob,
        key: string,
        linkReleaseId: string | null,
      ): Promise<string | null> => {
        if (!blob || !blob.size) return null;
        let mime = (blob.type || '').split(';')[0].trim().toLowerCase();
        if (mime === 'image/jpg') mime = 'image/jpeg';
        if (!mime || mime === 'application/octet-stream') {
          const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
          mime = sniffImageMime(header) || 'image/jpeg';
        }
        if (!/^image\/(?:jpeg|png|webp|avif)$/i.test(mime)) return null;
        const normalizedBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
        const payload = {
          cover_key: key,
          blob: normalizedBlob,
          mime_type: mime,
          width: 0,
          height: 0,
        };
        if (linkReleaseId) {
          await saveCoverAndLinkReleaseOffline(linkReleaseId, payload);
        } else {
          await putCoverBlob(payload);
        }
        notifyCoverBlobSaved(key);
        return key;
      };

      const tryCacheCandidate = async (
        candidate: string,
        key: string,
        linkReleaseId: string | null,
      ): Promise<string | null> => {
        if (isIdbCoverUri(candidate)) {
          const sourceKey = extractIdbCoverKey(candidate);
          if (sourceKey) {
            const sourceRecord = await getCoverBlob(sourceKey).catch(() => undefined);
            if (sourceRecord?.blob) return sourceKey;
          }
          return null;
        }
        const ramBlob = getCachedRemoteCoverBlob(candidate);
        if (ramBlob) {
          const saved = await persistBlob(ramBlob, key, linkReleaseId).catch(() => null);
          if (saved) return saved;
        }
        const persistentHit = await getPersistentCoverBlob(candidate).catch(() => null);
        if (persistentHit?.blob) {
          const saved = await persistBlob(persistentHit.blob, key, linkReleaseId).catch(() => null);
          if (saved) return saved;
        }
        if (candidate.startsWith('/api/music/') && !candidate.startsWith('//')) {
          const cachedCover = await cacheRemoteCoverBlob(candidate, key, {
            releaseIdToLink: linkReleaseId,
            signal: opts.signal,
          }).catch(() => null);
          if (cachedCover?.coverKey) return cachedCover.coverKey;
        }
        return null;
      };

      for (const candidate of coverCandidates) {
        if (opts.signal?.aborted) break;
        const saved = await tryCacheCandidate(candidate, ownCoverKey, targetReleaseId);
        if (saved) {
          resolvedCoverKey = saved;
          break;
        }
      }

      // Best-effort catalog lookup when no cover candidate exists on a YouTube Music track.
      if (!resolvedCoverKey && coverCandidates.length === 0 && !opts.signal?.aborted) {
        const ytMatch = YT_RECORDING_ID_RE.exec(recordingId);
        const ytId =
          song.ref.provider === 'youtube_music' && song.ref.id
            ? song.ref.id
            : ytMatch?.[1] ?? null;
        if (ytId) {
          try {
            const songRes = await getCatalogSong('youtube_music', ytId, { signal: opts.signal });
            const discoveredCover = normalizeMusicCoverUrl(songRes?.data?.art?.path);
            if (discoveredCover) {
              if (!recording.cover_url) {
                recording = { ...recording, cover_url: discoveredCover };
              }
              const trackCoverKey = `track-cover:${recordingId}`;
              const saved = await tryCacheCandidate(discoveredCover, trackCoverKey, null);
              if (saved) {
                resolvedCoverKey = saved;
              }
            }
          } catch {
            // Best-effort lookup; never break offline audio download.
          }
        }
      }
    }

    if (!resolvedCoverKey && opts.fallbackCoverKey) {
      resolvedCoverKey = opts.fallbackCoverKey;
    }
  }

  const indexRecord: OfflineIndexRecord = {
    recording_id: recordingId,
    release_id: targetReleaseId,
    quality_profile: effectiveQuality,
    blob_key: blobKey,
    cover_blob_key: resolvedCoverKey,
    telemetry,
    saved_at: Date.now(),
    byte_size: audioBlobData.size,
    integrity_sha256: digest,
    audio_source: localTrackId ? null : { provider: normalizedProvider, id: song.ref.id,
      ...(song.catalogOccurrence ? { edition_id: song.catalogOccurrence.audio.edition_id,
        version: song.catalogOccurrence.audio.version } : {}) },
  };

  const storedAudio: StoredAudioBlob = {
    blob_key: blobKey,
    blob: audioBlobData,
    mime_type: audioBlobData.type || 'audio/mp4',
    byte_size: audioBlobData.size,
    sha256: digest,
  };

  opts.signal?.throwIfAborted();
  opts.onPersisting?.();
  await opts.commitOffline(indexRecord, storedAudio, recording);

  const alias: EntityAliasRecord = {
    ref_key: refKey(song.ref),
    provider: song.ref.provider,
    kind: song.ref.kind,
    external_id: song.ref.id,
    local_id: recordingId,
    updated_at: Date.now(),
  };
  await putEntityAlias(alias).catch(() => undefined);
  return { recording, alias };
}

export async function exportDiscoveredSongToFile(
  song: Song,
  quality: QualityProfile = 'source_original',
): Promise<{ blob: Blob; filename: string }> {
  if (!song.can_export) {
    throw new Error('catalog_capability_unavailable');
  }
  return exportCatalogSong(song.ref.provider, song.ref.id, { quality, occurrence: song.catalogOccurrence });
}
