import { useSyncExternalStore } from 'react';
import type { AlbumDetail, Song } from '../types/musicCatalog';
import { refKey } from '../types/musicCatalog';
import type { MusicRecording, MusicReleaseEdition, QualityProfile } from '../types/musicLab';
import { useMusicStore } from '../store/useMusicStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../store/useContentSafetyStore';
import { computeSha256Hex, findLocalRecordingIdForSong, saveDiscoveredSongOffline } from './musicActions';
import {
  downloadCatalogAudio,
  getCatalogAlbum,
  invalidateCatalogAlbumCache,
  MusicCatalogApiError,
} from './musicCatalogApi';
import type { AudioTelemetry, OfflineIndexRecord, StoredAudioBlob } from '../types/musicLab';
import type { EntityAliasRecord } from '../types/musicHub';
import { saveSharedAlbum } from './musicApi';
import { cacheRemoteCoverBlob } from './musicCoverBlobCache';
import { getCoverBlob } from './musicOfflineDb';
import { registerMusicSafetyCleanup } from './musicSafetySession';

export type VerifiableDownloadErrorReason =
  | 'quota'
  | 'denied'
  | 'busy'
  | 'export_busy'
  | 'unavailable'
  | 'tools_unavailable'
  | 'network'
  | 'integrity';

type DownloadState = 'queued' | 'downloading' | 'saved' | 'failed' | 'cancelled';
type ErrorCode = 'failed' | VerifiableDownloadErrorReason;

export interface FailedDownloadTrack {
  key: string;
  title: string;
  reason?: VerifiableDownloadErrorReason;
}

export interface Batch {
  active: boolean;
  states: Record<string, DownloadState>;
  error?: ErrorCode;
  failedTracks?: FailedDownloadTrack[];
  errorDismissed?: boolean;
  errorRevision?: number;
}

const FATAL_BATCH_ERRORS = new Set<ErrorCode>(['quota', 'denied', 'tools_unavailable']);

export function classifyDownloadError(error: unknown): VerifiableDownloadErrorReason | undefined {
  if (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'QuotaExceededError') ||
    (error && typeof error === 'object' && (error as { name?: string }).name === 'QuotaExceededError')
  ) {
    return 'quota';
  }
  if (error instanceof MusicCatalogApiError) {
    if (error.status === 401 || error.status === 403) return 'denied';
    if (error.status === 429 || error.detail === 'audio_export_busy') return 'export_busy';
    if (error.detail === 'audio_tools_unavailable') return 'tools_unavailable';
    if (
      error.status === 404 ||
      error.status === 410 ||
      error.detail === 'youtube_audio_unavailable' ||
      error.detail === 'invalid_youtube_video_link' ||
      error.detail === 'album_audio_unavailable_only_music_video'
    ) {
      return 'unavailable';
    }
    return undefined;
  }
  if (
    error instanceof Error &&
    (error.message === 'offline_audio_integrity' || error.message === 'offline_audio_invalid')
  ) {
    return 'integrity';
  }
  if (error instanceof TypeError || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return 'network';
  }
  return undefined;
}

const listeners = new Set<() => void>();
const batches = new Map<string, Batch>();
const active = new Map<string, AbortController>();
const prefix = 'imagex_music_download_v1:';

export function albumDownloadId(ref: AlbumDetail['album']['ref']): string {
  if (ref.provider === 'device' || ref.id.startsWith('catalog:')) return ref.id;
  return `catalog:${ref.provider}:${ref.id}`;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getBatch(id: string): Batch | undefined {
  if (batches.has(id)) return batches.get(id);
  try {
    const json = localStorage.getItem(prefix + id);
    if (json) {
      const saved: Batch = JSON.parse(json);
      const rawStates = saved?.states && typeof saved.states === 'object' ? saved.states : {};
      const states = Object.fromEntries(
        Object.entries(rawStates).map(([key, state]) => [
          key,
          state === 'queued' || state === 'downloading' ? 'cancelled' : state,
        ]),
      ) as Record<string, DownloadState>;
      batches.set(id, {
        ...saved,
        states,
        active: false,
        failedTracks: Array.isArray(saved.failedTracks) ? saved.failedTracks : undefined,
        errorDismissed: Boolean(saved.errorDismissed),
        errorRevision: typeof saved.errorRevision === 'number' ? saved.errorRevision : 0,
      });
    }
  } catch { /* A missing journal leaves the confirmed offline index usable. */ }
  return batches.get(id);
}

function publish(id: string, batch: Batch) {
  batches.set(id, batch);
  try { localStorage.setItem(prefix + id, JSON.stringify(batch)); } catch { /* The audio transaction remains authoritative. */ }
  for (const listener of listeners) listener();
}

export function useAlbumDownload(id: string) {
  return useSyncExternalStore(subscribe, () => getBatch(id));
}

export function cancelAlbumDownload(id: string) {
  active.get(id)?.abort();
}

export function dismissAlbumDownloadError(id: string): void {
  const current = getBatch(id);
  if (!current || current.active) return;
  publish(id, {
    ...current,
    errorDismissed: true,
  });
}

export function getActiveFailedTracks(
  batch: Batch | undefined,
  songs: readonly Song[],
  offlineIds: ReadonlySet<string>,
): FailedDownloadTrack[] {
  if (!batch) return [];
  const songByKey = new Map<string, Song>();
  for (const song of songs) {
    songByKey.set(refKey(song.ref), song);
  }
  const result: FailedDownloadTrack[] = [];
  const seen = new Set<string>();

  if (Array.isArray(batch.failedTracks)) {
    for (const item of batch.failedTracks) {
      const song = songByKey.get(item.key);
      if (!song || offlineIds.has(song.ref.id)) continue;
      seen.add(item.key);
      result.push({
        key: item.key,
        title: item.title || song.title,
        ...(item.reason ? { reason: item.reason } : {}),
      });
    }
  }

  for (const [key, st] of Object.entries(batch.states || {})) {
    if (st !== 'failed' || seen.has(key)) continue;
    const song = songByKey.get(key);
    if (!song || offlineIds.has(song.ref.id)) continue;
    seen.add(key);
    result.push({
      key,
      title: song.title,
    });
  }

  return result;
}

export function hasActiveBatchError(
  batch: Batch | undefined,
  isFullyDownloaded: boolean,
  activeFailedTracks: readonly FailedDownloadTrack[],
): boolean {
  if (!batch || batch.active || isFullyDownloaded || batch.errorDismissed) return false;
  if (activeFailedTracks.length > 0) return true;
  if (!batch.error) return false;
  if (batch.error === 'busy') return true;
  const hadTrackFailures =
    (Array.isArray(batch.failedTracks) && batch.failedTracks.length > 0) ||
    Object.values(batch.states || {}).some((st) => st === 'failed');
  return !hadTrackFailures;
}

export function clearTrackBatchState(releaseId: string | null | undefined, songRefKeys: string[]): void {
  if (!releaseId || !songRefKeys.length) return;
  const keysToDelete = new Set(songRefKeys.filter(Boolean));
  if (!keysToDelete.size) return;
  const candidateBatchIds = Array.from(
    new Set([
      releaseId,
      releaseId.startsWith('catalog:') ? releaseId.replace(/^catalog:[^:]+:/, '') : `catalog:youtube_music:${releaseId}`,
    ]),
  );
  for (const batchId of candidateBatchIds) {
    const current = getBatch(batchId);
    if (!current) continue;
    let changed = false;
    const nextStates: Record<string, DownloadState> = { ...current.states };
    for (const key of keysToDelete) {
      if (key in nextStates) {
        delete nextStates[key];
        changed = true;
      }
    }
    const nextFailedTracks = Array.isArray(current.failedTracks)
      ? current.failedTracks.filter((item) => !keysToDelete.has(item.key))
      : current.failedTracks;
    if (
      Array.isArray(current.failedTracks) &&
      Array.isArray(nextFailedTracks) &&
      nextFailedTracks.length !== current.failedTracks.length
    ) {
      changed = true;
    }
    if (changed) {
      const hadTrackFailures =
        (Array.isArray(current.failedTracks) && current.failedTracks.length > 0) ||
        Object.values(current.states || {}).some((st) => st === 'failed');
      const hasRemainingTrackFailures =
        (Array.isArray(nextFailedTracks) && nextFailedTracks.length > 0) ||
        Object.values(nextStates).some((st) => st === 'failed');
      const nextError =
        hadTrackFailures && !hasRemainingTrackFailures && current.error !== 'busy'
          ? undefined
          : current.error;
      publish(batchId, {
        ...current,
        states: nextStates,
        failedTracks: nextFailedTracks,
        error: nextError,
      });
    }
  }
}

export function songRecordingId(song: Song) {
  if (song.ref.provider === 'device') return song.ref.id;
  const { recordings, entityAliases } = useMusicStore.getState();
  return findLocalRecordingIdForSong(song, recordings, entityAliases) || `rec:${song.ref.provider}:${song.ref.id}`;
}

const VALID_YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function toRecording(song: Song, recordingId: string, coverUrl?: string | null): MusicRecording {
  const hasValidSource = Boolean(song.available && VALID_YT_VIDEO_ID_RE.test(song.ref.id));
  return {
    recording_id: recordingId,
    track_id: null,
    title: song.title,
    version_tag: song.version_tag,
    recording_type: 'unknown',
    track_artists: song.artists.map(artist => artist.name),
    featuring_artists: song.featuring.map(artist => artist.name),
    duration_ms: song.duration_ms || null,
    recording_year: null,
    isrc: null,
    source_ref: hasValidSource
      ? { provider: song.ref.provider, external_id: song.ref.id, source_url: null }
      : null,
    ...(coverUrl !== undefined ? { cover_url: coverUrl } : {}),
    manual_override_fields: [],
  };
}

export async function completeAlbum(detail: AlbumDetail, signal?: AbortSignal): Promise<AlbumDetail> {
  if (!detail.tracks.next_cursor) return detail;
  const items = [...detail.tracks.items];
  const cursors = new Set<string>();
  let cursor: string | null = detail.tracks.next_cursor;
  while (cursor) {
    if (cursors.has(cursor) || items.length >= 2000) throw new Error('album_manifest_incomplete');
    cursors.add(cursor);
    const { provider, id } = detail.album.ref;
    const result = await getCatalogAlbum(provider, id, { cursor, limit: 50, signal, allowPersistentSnapshot: false });
    if (result.data.album.ref.id !== id || result.data.album.ref.provider !== provider) throw new Error('album_manifest_changed');
    items.push(...result.data.tracks.items);
    cursor = result.data.tracks.next_cursor;
  }
  return { ...detail, tracks: { items, next_cursor: null } };
}

const MAX_SERVER_COVER_DATA_URL_BYTES = 2 * 1024 * 1024;

async function blobToCoverDataUrl(blob: Blob | null | undefined): Promise<string | null> {
  if (!blob || !blob.size || blob.size > MAX_SERVER_COVER_DATA_URL_BYTES) return null;
  const mime = (blob.type || '').toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp)$/.test(mime)) return null;
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve) => {
      try {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      } catch {
        resolve(null);
      }
    });
  }
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return `data:${mime};base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

async function persistAlbum(detail: AlbumDetail, signal?: AbortSignal): Promise<MusicReleaseEdition | undefined> {
  const id = albumDownloadId(detail.album.ref);
  const store = useMusicStore.getState();
  if (detail.album.ref.provider === 'device') return store.releases[id];
  const albumCoverUrl = detail.album.art?.path ?? null;
  const trackCoverMap = new Map<string, string | null>();
  const used = new Set<string>();
  const tracks = detail.tracks.items.map(({ song, disc_number, track_number }, index) => {
    const disc = disc_number || 1;
    let number = track_number || index + 1;
    while (used.has(`${disc}:${number}`)) number++;
    used.add(`${disc}:${number}`);
    const recordingId = songRecordingId(song);
    trackCoverMap.set(recordingId, song.art?.path ?? albumCoverUrl);
    return { release_id: id, recording_id: recordingId, disc_number: disc,
      track_number: number, recording: toRecording(song, recordingId) };
  });
  const edition: MusicReleaseEdition = {
    release_id: id,
    album_title: detail.album.title,
    edition_label: detail.album.edition_label,
    album_artist: detail.album.artists.map(artist => artist.name).join(', ') || detail.album.title,
    release_year: detail.album.year,
    release_date: detail.release_date,
    total_tracks: Math.max(detail.album.track_count || 0, tracks.length),
    total_discs: detail.total_discs || 1,
    cover_art: null,
    match_confidence: 0,
    verification_status: 'unmatched',
    manual_override_fields: [],
    tracks,
  };
  if (!tracks.length) return store.releases[id];
  let coverDataUrl: string | null = null;
  try {
    const cachedRecord = await getCoverBlob(`catalog-cover:${id}`);
    coverDataUrl = await blobToCoverDataUrl(cachedRecord?.blob);
  } catch {
    coverDataUrl = null;
  }
  const sharedPayload = {
    ...edition,
    ...(albumCoverUrl ? { cover_source_url: albumCoverUrl } : {}),
    ...(coverDataUrl ? { cover_data_url: coverDataUrl } : {}),
  };
  let shared: MusicReleaseEdition;
  try {
    shared = await saveSharedAlbum(sharedPayload, signal);
  } catch (error) {
    // Graceful degradation: if sending cover payload fails (e.g. transient proxy/body error),
    // retry saving the album metadata cleanly without cover_data_url.
    if (!coverDataUrl || signal?.aborted) throw error;
    shared = await saveSharedAlbum(
      { ...edition, ...(albumCoverUrl ? { cover_source_url: albumCoverUrl } : {}) },
      signal,
    );
  }
  if (shared.release_id !== id || !shared.tracks.length) throw new Error('album_manifest_incomplete');
  signal?.throwIfAborted();
  const enrichedShared: MusicReleaseEdition = {
    ...shared,
    tracks: shared.tracks.map((tr) => {
      const coverUrl = tr.recording?.cover_url ?? trackCoverMap.get(tr.recording_id) ?? albumCoverUrl;
      return tr.recording && coverUrl && !tr.recording.cover_url
        ? { ...tr, recording: { ...tr.recording, cover_url: coverUrl } }
        : tr;
    }),
  };
  await store.upsertReleaseLocal(enrichedShared);
  return enrichedShared;
}

export async function saveAlbumMetadata(detail: AlbumDetail): Promise<string | null> {
  const full = await completeAlbum(detail);
  const id = albumDownloadId(full.album.ref);
  const coverKey = await cacheCover(full.album.art?.path, id).catch(() => null);
  await persistAlbum(full);
  return coverKey;
}

async function cacheCover(path: string | null | undefined, id: string, signal?: AbortSignal): Promise<string | null> {
  const key = `catalog-cover:${id}`;
  const cached = await cacheRemoteCoverBlob(path, key, { releaseIdToLink: id, signal });
  if (!cached) return null;
  if (cached.updatedOfflineRecords.length > 0) {
    useMusicStore.setState((s) => {
      const nextIndex = { ...s.offlineIndex };
      for (const rec of cached.updatedOfflineRecords) {
        nextIndex[rec.recording_id] = rec;
      }
      return { offlineIndex: nextIndex };
    });
  }
  return cached.coverKey;
}

export function canDownloadAlbumSong(song: Song): boolean {
  if (!song.available || !song.can_save_offline) return false;
  const recording = useMusicStore.getState().recordings[songRecordingId(song)];
  return Boolean(recording?.track_id || (recording?.source_ref?.external_id &&
    ['youtube', 'youtube_music'].includes(recording.source_ref.provider))) || song.ref.provider === 'youtube_music';
}

export function startAlbumDownload(source: AlbumDetail, quality: QualityProfile): Promise<void> {
  const id = albumDownloadId(source.album.ref);
  return startCollectionDownload(id, source.tracks.items.map(row => row.song), quality, async signal => {
    const detail = await completeAlbum(source, signal);
    await cacheCover(detail.album.art?.path ?? source.album.art?.path, id, signal).catch(() => null);
    await persistAlbum(detail, signal);
    return detail.tracks.items.map(row => row.song);
  }, source.album.art?.path, () => id);
}

export function startPlaylistDownload(
  playlistId: string, songs: Song[], coverUrl: string | null | undefined, quality: QualityProfile,
): Promise<void> {
  return startCollectionDownload(playlistId, songs, quality, async () => songs, coverUrl, song => song.album?.id ?? null);
}

async function startCollectionDownload(
  id: string, initialSongs: Song[], quality: QualityProfile,
  prepare: (signal: AbortSignal) => Promise<Song[]>, coverUrl: string | null | undefined,
  releaseForSong: (song: Song) => string | null,
): Promise<void> {
  if (active.has(id) || selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
  const run = async () => {
    if (active.has(id) || selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
    const controller = new AbortController();
    active.set(id, controller);
    const cleanUp = registerMusicSafetyCleanup(() => controller.abort());
    const prevBatch = getBatch(id);
    const prevRev = prevBatch?.errorRevision ?? 0;
    const cleanedStates: Record<string, DownloadState> = {};
    for (const [k, st] of Object.entries(prevBatch?.states || {})) {
      if (st !== 'failed' && st !== 'cancelled') {
        cleanedStates[k] = st;
      }
    }
    const batch: Batch = {
      active: true,
      states: cleanedStates,
      error: undefined,
      failedTracks: [],
      errorDismissed: false,
      errorRevision: prevRev,
    };
    const notify = () =>
      publish(id, {
        ...batch,
        states: { ...batch.states },
        failedTracks: batch.failedTracks ? [...batch.failedTracks] : [],
      });
    const store = useMusicStore.getState;
    const pending = (song: Song) => !store().offlineIndex[songRecordingId(song)] && canDownloadAlbumSong(song);
    try {
      for (const song of initialSongs) if (pending(song)) batch.states[refKey(song.ref)] = 'queued';
      notify();
      void navigator.storage?.persist?.().catch(() => false);
      const songs = [...new Map((await prepare(controller.signal)).map(song => [refKey(song.ref), song])).values()];
      for (const song of songs) if (pending(song)) batch.states[refKey(song.ref)] = 'queued';
      notify();
      const coverKey = await cacheCover(coverUrl, id, controller.signal).catch(() => null);
      for (const song of songs) {
        if (controller.signal.aborted) break;
        const key = refKey(song.ref);
        if (!pending(song)) continue;
        const recordingId = songRecordingId(song);
        const current = store().recordings[recordingId];
        const candidate = song.ref.provider === 'device' && current?.source_ref?.external_id && !current.track_id
          ? { ...song, ref: { provider: 'youtube_music', kind: 'song' as const, id: current.source_ref.external_id } }
          : song;
        batch.states[key] = 'downloading';
        const releaseId = releaseForSong(song);
        store().setOfflineJobState(recordingId, 'downloading', { releaseId, qualityProfile: quality, progress: 0 });
        notify();
        try {
          const result = await saveDiscoveredSongOffline(candidate, {
            quality, existingRecordingId: recordingId, existingRecording: current, releaseId,
            coverKey, signal: controller.signal,
            commitOffline: (index, blob, recording) => store().commitOfflineTrack(index, blob, null, recording),
            onPersisting: () => store().setOfflineJobState(recordingId, 'persisting_client'),
          });
          await store().recordEntityAlias(result.alias).catch(() => undefined);
          batch.states[key] = 'saved';
        } catch (error) {
          batch.states[key] = controller.signal.aborted ? 'cancelled' : 'failed';
          let trackErrorCode: ErrorCode | 'cancelled' = 'cancelled';
          if (!controller.signal.aborted) {
            const reason = classifyDownloadError(error);
            trackErrorCode = reason ?? 'failed';
            batch.error = trackErrorCode;
            batch.errorDismissed = false;
            batch.errorRevision = (batch.errorRevision ?? 0) + 1;
            const entry: FailedDownloadTrack = {
              key,
              title: song.title,
              ...(reason ? { reason } : {}),
            };
            const list = batch.failedTracks ? [...batch.failedTracks] : [];
            const idx = list.findIndex((item) => item.key === key);
            if (idx >= 0) list[idx] = entry;
            else list.push(entry);
            batch.failedTracks = list;
            if (reason && FATAL_BATCH_ERRORS.has(reason)) {
              controller.abort();
            }
          }
          store().setOfflineJobState(recordingId, 'error', { errorCode: trackErrorCode, retryable: true });
        }
        notify();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = classifyDownloadError(error);
        batch.error = reason ?? 'failed';
        batch.errorDismissed = false;
        batch.errorRevision = (batch.errorRevision ?? 0) + 1;
      }
    } finally {
      for (const [key, state] of Object.entries(batch.states)) {
        if (state === 'queued' || state === 'downloading') batch.states[key] = controller.signal.aborted ? 'cancelled' : 'failed';
      }
      batch.active = false;
      active.delete(id);
      cleanUp();
      notify();
    }
  };
  const publishBusy = () => {
    const prev = getBatch(id);
    const cleanedStates: Record<string, DownloadState> = {};
    for (const [key, state] of Object.entries(prev?.states || {})) {
      if (state === 'failed' && prev?.errorDismissed) continue;
      cleanedStates[key] = state;
    }
    publish(id, {
      ...prev,
      states: cleanedStates,
      failedTracks: [],
      active: false,
      error: 'busy',
      errorDismissed: false,
      errorRevision: (prev?.errorRevision ?? 0) + 1,
    });
  };
  if (navigator.locks) {
    await navigator.locks.request('imagex-music-collection-download', { ifAvailable: true }, async lock => {
      if (lock) await run();
      else if (!active.has(id)) publishBusy();
    });
  } else if (active.size === 0) {
    await run();
  } else {
    publishBusy();
  }
}

export interface ReplaceAlbumTrackParams {
  recordingId: string;
  releaseId?: string | null;
  song?: Song | null;
  quality?: QualityProfile;
  signal?: AbortSignal;
}

export interface ReplaceAlbumTrackResult {
  ok: boolean;
  recordingId: string;
  newExternalId?: string;
  durationMs?: number | null;
  errorCode?: string;
  retryAfterSec?: number | null;
}

const inflightReplacements = new Map<string, Promise<ReplaceAlbumTrackResult>>();

function normalizeTrackTitle(raw: string): string {
  return (raw || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function replaceAlbumTrackOffline(
  params: ReplaceAlbumTrackParams,
): Promise<ReplaceAlbumTrackResult> {
  const { recordingId } = params;
  const existingInflight = inflightReplacements.get(recordingId);
  if (existingInflight) {
    return existingInflight;
  }

  const runPromise = (async (): Promise<ReplaceAlbumTrackResult> => {
    if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      return { ok: false, recordingId, errorCode: 'safe_mode_blocked' };
    }

    const store = useMusicStore.getState();
    const rec = store.recordings[recordingId];
    const offIdx = store.offlineIndex[recordingId];
    const quality: QualityProfile = params.quality ?? offIdx?.quality_profile ?? store.preferredQuality ?? 'balanced';
    const rawReleaseId = params.releaseId ?? offIdx?.release_id ?? params.song?.album?.id ?? null;
    const normalizedAlbumId = rawReleaseId
      ? rawReleaseId.replace(/^catalog:youtube_music:/, '').replace(/^catalog:[^:]+:/, '').trim()
      : null;

    store.setOfflineJobState(recordingId, 'resolving', {
      releaseId: rawReleaseId,
      qualityProfile: quality,
      progress: 10,
      messageKey: 'replacing_audio',
    });

    try {
      let matchedSong: Song | null = params.song ?? null;
      let newExternalId: string | null = null;

      if (normalizedAlbumId) {
        await invalidateCatalogAlbumCache('youtube_music', normalizedAlbumId).catch(() => undefined);
        const albumRes = await getCatalogAlbum('youtube_music', normalizedAlbumId, {
          refresh: true,
          allowPersistentSnapshot: false,
          signal: params.signal,
        });
        const fullAlbum = albumRes.data.tracks.next_cursor
          ? await completeAlbum(albumRes.data, params.signal)
          : albumRes.data;

        const localRelease =
          (rawReleaseId ? store.releases[rawReleaseId] : undefined) ??
          store.releases[`catalog:youtube_music:${normalizedAlbumId}`] ??
          store.releases[normalizedAlbumId];
        const localTrackEntry = localRelease?.tracks.find((tr) => tr.recording_id === recordingId);
        const expectedTitle = normalizeTrackTitle(rec?.title || params.song?.title || '');
        const currentExtId = rec?.source_ref?.external_id || (params.song?.ref.provider !== 'device' ? params.song?.ref.id : null);

        const rows = fullAlbum.tracks.items;
        const foundRow =
          (localTrackEntry
            ? rows.find(
                (r) =>
                  (r.disc_number ?? 1) === (localTrackEntry.disc_number ?? 1) &&
                  r.track_number === localTrackEntry.track_number &&
                  (!expectedTitle || normalizeTrackTitle(r.song.title) === expectedTitle),
              )
            : undefined) ??
          (expectedTitle
            ? rows.find((r) => normalizeTrackTitle(r.song.title) === expectedTitle)
            : undefined) ??
          (currentExtId ? rows.find((r) => r.song.ref.id === currentExtId) : undefined) ??
          (localTrackEntry
            ? rows.find(
                (r) =>
                  (r.disc_number ?? 1) === (localTrackEntry.disc_number ?? 1) &&
                  r.track_number === localTrackEntry.track_number,
              )
            : undefined);

        if (!foundRow) {
          store.setOfflineJobState(recordingId, 'error', {
            errorCode: 'album_track_not_found',
            retryable: true,
          });
          return { ok: false, recordingId, errorCode: 'album_track_not_found' };
        }

        matchedSong = foundRow.song;
        // Strict block with NO fallback when album audio is unavailable
        if (matchedSong.available === false || !matchedSong.can_save_offline) {
          const reason = matchedSong.unavailable_reason || 'album_audio_unavailable_only_music_video';
          store.setOfflineJobState(recordingId, 'error', {
            errorCode: reason,
            retryable: false,
          });
          return { ok: false, recordingId, errorCode: reason };
        }
        newExternalId = matchedSong.ref.id;
      } else {
        if (matchedSong && matchedSong.available === false) {
          const reason = matchedSong.unavailable_reason || 'album_audio_unavailable_only_music_video';
          store.setOfflineJobState(recordingId, 'error', {
            errorCode: reason,
            retryable: false,
          });
          return { ok: false, recordingId, errorCode: reason };
        }
        newExternalId =
          rec?.source_ref?.external_id ||
          (matchedSong && matchedSong.ref.provider !== 'device' ? matchedSong.ref.id : null);
      }

      if (!newExternalId || !VALID_YT_VIDEO_ID_RE.test(newExternalId)) {
        store.setOfflineJobState(recordingId, 'error', {
          errorCode: 'album_audio_unavailable_only_music_video',
          retryable: false,
        });
        return { ok: false, recordingId, errorCode: 'album_audio_unavailable_only_music_video' };
      }

      store.setOfflineJobState(recordingId, 'downloading', {
        releaseId: rawReleaseId,
        qualityProfile: quality,
        progress: 35,
        messageKey: 'replacing_audio',
      });

      const audioRes = await downloadCatalogAudio('youtube_music', newExternalId, quality, params.signal);
      const mime = audioRes.headers.get('Content-Type')?.split(';')[0] || '';
      const expectedDigest = audioRes.headers.get('X-ImageX-Audio-SHA256') || '';
      const expectedLength = audioRes.headers.get('Content-Length');
      const rawDurationHeader = audioRes.headers.get('X-ImageX-Audio-Duration-Ms');
      const parsedHeaderDuration =
        rawDurationHeader && /^\d+$/.test(rawDurationHeader.trim())
          ? Number(rawDurationHeader.trim())
          : null;

      const bytes = await audioRes.arrayBuffer();
      if (
        !bytes.byteLength ||
        (expectedLength !== null && Number(expectedLength) !== bytes.byteLength) ||
        !/^[a-f0-9]{64}$/.test(expectedDigest) ||
        !/^(audio\/|video\/(mp4|webm)$)/i.test(mime)
      ) {
        throw new Error('offline_audio_invalid');
      }

      const digest = await computeSha256Hex(bytes);
      if (digest !== expectedDigest) {
        throw new Error('offline_audio_integrity');
      }

      const rawTelemetry = audioRes.headers.get('X-ImageX-Audio-Telemetry');
      const telemetry: AudioTelemetry = rawTelemetry
        ? JSON.parse(rawTelemetry)
        : {
            quality_profile: quality,
            processing_mode: 'stream_copy',
            fallback_reason: null,
            source: {
              codec: null,
              container: null,
              bitrate_kbps: null,
              bitrate_mode: 'unknown',
              sample_rate_hz: null,
              channels: null,
              size_bytes: bytes.byteLength,
              is_lossless: /flac|wav/.test(mime),
            },
            saved_file: null,
          };

      const resolvedDurationMs =
        parsedHeaderDuration && parsedHeaderDuration > 0
          ? parsedHeaderDuration
          : (matchedSong?.duration_ms ?? rec?.duration_ms ?? null);

      const audioBlobData = new Blob([bytes], { type: mime });
      const blobKey = `blob:${digest}`;
      const storedAudio: StoredAudioBlob = {
        blob_key: blobKey,
        blob: audioBlobData,
        mime_type: audioBlobData.type || 'audio/mp4',
        byte_size: audioBlobData.size,
        sha256: digest,
      };
      const indexRecord: Omit<OfflineIndexRecord, 'cover_blob_key'> = {
        recording_id: recordingId,
        release_id: rawReleaseId,
        quality_profile: quality,
        blob_key: blobKey,
        telemetry,
        saved_at: Date.now(),
        byte_size: audioBlobData.size,
        integrity_sha256: digest,
      };
      const alias: EntityAliasRecord = {
        ref_key: `youtube_music:song:${newExternalId}`,
        provider: 'youtube_music',
        kind: 'song',
        external_id: newExternalId,
        local_id: recordingId,
        updated_at: Date.now(),
      };

      params.signal?.throwIfAborted();
      store.setOfflineJobState(recordingId, 'persisting_client', {
        releaseId: rawReleaseId,
        qualityProfile: quality,
        progress: 85,
        messageKey: 'replacing_audio',
      });

      await useMusicStore.getState().replaceOfflineAudio({
        recordingId,
        releaseId: rawReleaseId,
        newExternalId,
        provider: 'youtube_music',
        durationMs: resolvedDurationMs,
        audioBlob: storedAudio,
        indexRecord,
        alias,
        fallbackRecording: matchedSong ? toRecording(matchedSong, recordingId) : rec ?? null,
      });

      return {
        ok: true,
        recordingId,
        newExternalId,
        durationMs: resolvedDurationMs,
      };
    } catch (error) {
      if (error instanceof MusicCatalogApiError && (error.status === 429 || error.detail === 'audio_export_busy')) {
        store.setOfflineJobState(recordingId, 'error', {
          errorCode: 'audio_export_busy',
          retryable: true,
        });
        return {
          ok: false,
          recordingId,
          errorCode: 'audio_export_busy',
          retryAfterSec: error.retryAfterSec,
        };
      }
      const code =
        error instanceof MusicCatalogApiError
          ? error.detail || `catalog_http_${error.status}`
          : error instanceof Error
            ? error.message
            : 'replace_offline_failed';
      store.setOfflineJobState(recordingId, 'error', {
        errorCode: code,
        retryable: true,
      });
      return { ok: false, recordingId, errorCode: code };
    }
  })().finally(() => {
    if (inflightReplacements.get(recordingId) === runPromise) {
      inflightReplacements.delete(recordingId);
    }
  });

  inflightReplacements.set(recordingId, runPromise);
  return runPromise;
}
