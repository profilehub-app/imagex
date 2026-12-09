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
  AudioTelemetry,
  OfflineIndexRecord,
  QualityProfile,
  StoredAudioBlob,
} from '../types/musicLab';
import { getTrackAudioUrl, rememberMusicAccess } from './musicApi';
import {
  exportCatalogSong,
  getCatalogSongActions,
  downloadCatalogAudio,
} from './musicCatalogApi';
import { cacheRemoteCoverBlob } from './musicCoverBlobCache';
import { putEntityAlias } from './musicOfflineDb';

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


const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexFallback(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + (i << 2), false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export async function computeSha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexFallback(bytes);
}

export async function saveDiscoveredSongOffline(
  song: Song,
  opts: {
    quality: QualityProfile;
    existingRecordingId?: string | null;
    existingRecording?: MusicRecording | null;
    releaseId?: string | null;
    coverKey?: string | null;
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
  const localTrackId = existing?.track_id;
  const audioRes = localTrackId
    ? await fetch(getTrackAudioUrl(localTrackId), { cache: 'no-store', credentials: 'same-origin', signal: opts.signal })
    : await downloadCatalogAudio(song.ref.provider, song.ref.id, opts.quality, opts.signal);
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

  const coverUrl = existing?.cover_url || song.art?.path || null;
  const recording: MusicRecording = existing
    ? (existing.cover_url || !coverUrl ? existing : { ...existing, cover_url: coverUrl })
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
          provider: song.ref.provider,
          external_id: song.ref.id,
          source_url: null,
        },
        cover_url: coverUrl,
        manual_override_fields: [],
      };

  let resolvedCoverKey = opts.coverKey ?? null;
  if (!resolvedCoverKey && song.art?.path && song.art.path.startsWith('/api/music/') && !song.art.path.startsWith('//')) {
    const cachedCover = await cacheRemoteCoverBlob(song.art.path, `track-cover:${recordingId}`, {
      signal: opts.signal,
    }).catch(() => null);
    if (cachedCover?.coverKey) resolvedCoverKey = cachedCover.coverKey;
  }

  const indexRecord: OfflineIndexRecord = {
    recording_id: recordingId,
    release_id: opts.releaseId ?? (song.album ? song.album.id : null),
    quality_profile: effectiveQuality,
    blob_key: blobKey,
    cover_blob_key: resolvedCoverKey,
    telemetry,
    saved_at: Date.now(),
    byte_size: audioBlobData.size,
    integrity_sha256: digest,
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
  return exportCatalogSong(song.ref.provider, song.ref.id, { quality });
}
