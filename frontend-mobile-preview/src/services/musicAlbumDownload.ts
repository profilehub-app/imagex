import { useSyncExternalStore } from 'react';
import type { AlbumDetail, Song } from '../types/musicCatalog';
import { refKey } from '../types/musicCatalog';
import type { MusicRecording, MusicReleaseEdition, QualityProfile } from '../types/musicLab';
import { useMusicStore } from '../store/useMusicStore';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';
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
import { getCoverUrl, saveSharedAlbum } from './musicApi';
import { normalizeMusicCoverUrl } from './musicCoverArt';
import { cacheRemoteCoverBlob } from './musicCoverBlobCache';
import { getCoverBlob } from './musicOfflineDb';
import { registerMusicSafetyCleanup } from './musicSafetySession';
import {
  emitBackgroundNotification,
  getActivityLanguage,
  removeBackgroundActivity,
  upsertBackgroundActivity,
  type BackgroundActivityStatus,
} from './backgroundActivityStore';

export type VerifiableDownloadErrorReason =
  | 'quota'
  | 'denied'
  | 'busy'
  | 'export_busy'
  | 'bot_check'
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
  queued?: boolean;
  paused?: boolean;
  queuePosition?: number;
  states: Record<string, DownloadState>;
  error?: ErrorCode;
  failedTracks?: FailedDownloadTrack[];
  errorDismissed?: boolean;
  errorRevision?: number;
  createdByBatchKeys?: string[];
  createdByBatchRecordingIds?: string[];
  preexistingRecordingIds?: string[];
}

const FATAL_BATCH_ERRORS = new Set<ErrorCode>(['quota', 'denied', 'tools_unavailable', 'bot_check']);

const INTER_TRACK_PACE_MIN_MS = 1200;
const INTER_TRACK_PACE_JITTER_MS = 600;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function classifyDownloadError(error: unknown): VerifiableDownloadErrorReason | undefined {
  if (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'QuotaExceededError') ||
    (error && typeof error === 'object' && (error as { name?: string }).name === 'QuotaExceededError')
  ) {
    return 'quota';
  }
  if (error instanceof MusicCatalogApiError) {
    if (error.status === 401 || error.status === 403) return 'denied';
    if (
      error.detail === 'stream_bot_check' ||
      (error.status === 503 && typeof error.detail === 'string' && error.detail.includes('bot'))
    ) {
      return 'bot_check';
    }
    if (error.status === 429 || error.detail === 'audio_export_busy' || error.detail === 'stream_rate_limited') {
      return 'export_busy';
    }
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

interface QueuedCollectionTask {
  id: string;
  initialSongs: Song[];
  quality: QualityProfile;
  prepare: (signal: AbortSignal) => Promise<Song[]>;
  coverUrl: string | null | undefined;
  releaseForSong: (song: Song) => string | null;
  perTrackCover?: boolean;
}

const listeners = new Set<() => void>();
const batches = new Map<string, Batch>();
const active = new Map<string, AbortController>();
const pausedIds = new Set<string>();
const collectionQueue: QueuedCollectionTask[] = [];
let queueWorkerActive = false;
const collectionMeta = new Map<
  string,
  {
    title: string;
    musicRoute?: string;
    total: number;
    currentSongTitle?: string;
    resumeFn: () => void;
  }
>();
const prefix = 'imagex_music_download_v1:';

function musicActivityId(id: string): string {
  return `music-collection:${id}`;
}

function getQueuePosition(id: string): number {
  let pos = 0;
  for (const task of collectionQueue) {
    if (pausedIds.has(task.id)) continue;
    pos += 1;
    if (task.id === id) return pos;
  }
  return 0;
}

function refreshQueuedPositions(): void {
  let pos = 0;
  for (const task of collectionQueue) {
    const isPaused = pausedIds.has(task.id);
    if (!isPaused) pos += 1;
    const cur = getBatch(task.id);
    if (!cur || cur.active) continue;
    const nextQueued = !isPaused;
    const nextPos = isPaused ? undefined : pos;
    if (cur.queued !== nextQueued || cur.paused !== isPaused || cur.queuePosition !== nextPos) {
      const updated: Batch = {
        ...cur,
        active: false,
        queued: nextQueued,
        paused: isPaused,
        queuePosition: nextPos,
      };
      publish(task.id, updated);
      syncMusicActivity(task.id, updated);
    }
  }
}

export function pauseAlbumDownload(id: string): void {
  const inQueue = collectionQueue.some((t) => t.id === id);
  if (!active.has(id) && !inQueue) return;
  pausedIds.add(id);
  if (active.has(id)) {
    active.get(id)?.abort();
    return;
  }
  const cur = getBatch(id);
  if (cur) {
    const updated: Batch = { ...cur, active: false, queued: false, paused: true, queuePosition: undefined };
    publish(id, updated);
    syncMusicActivity(id, updated);
  }
  refreshQueuedPositions();
}

export function resumeAlbumDownload(id: string): void {
  if (active.has(id)) return;
  const meta = collectionMeta.get(id);
  const inQueue = collectionQueue.some((t) => t.id === id);
  if (!meta && !inQueue) return;
  pausedIds.delete(id);
  if (inQueue) {
    const pos = getQueuePosition(id);
    const cur = getBatch(id);
    if (cur) {
      const updated: Batch = {
        ...cur,
        active: false,
        queued: true,
        paused: false,
        queuePosition: pos || 1,
        error: undefined,
        errorDismissed: false,
      };
      publish(id, updated);
      syncMusicActivity(id, updated);
    }
    refreshQueuedPositions();
    void drainCollectionQueue();
    return;
  }
  meta?.resumeFn();
}

function syncMusicActivity(id: string, batch: Batch, currentSongTitle?: string): void {
  const meta = collectionMeta.get(id);
  const title = meta?.title || id;
  const states = Object.values(batch.states || {});
  const total = Math.max(meta?.total || 0, states.length);
  const saved = states.filter((s) => s === 'saved').length;
  const failed = states.filter((s) => s === 'failed').length;
  const isPaused = !batch.active && (Boolean(batch.paused) || pausedIds.has(id));
  const isQueued = !batch.active && !isPaused && (Boolean(batch.queued) || getQueuePosition(id) > 0);
  let status: BackgroundActivityStatus;
  if (batch.active) status = 'running';
  else if (isPaused) status = 'paused';
  else if (isQueued) status = 'queued';
  else if (batch.error && (failed > 0 || batch.error === 'bot_check')) status = 'failed';
  else if (states.some((s) => s === 'cancelled') && saved < total) status = 'cancelled';
  else if (total > 0 && saved >= total) status = 'completed';
  else status = 'cancelled';

  const isEn = getActivityLanguage() === 'en-US';
  const queuePos = batch.queuePosition || getQueuePosition(id);
  const percent = total > 0 ? Math.round((saved / total) * 100) : (batch.active ? null : 0);
  const subtitle =
    status === 'paused'
      ? (isEn ? 'Paused' : 'Pausado')
      : status === 'queued'
      ? (isEn ? `Queued (#${queuePos || 1})` : `Na fila (#${queuePos || 1})`)
      : status === 'completed'
      ? (isEn ? 'Available offline' : 'Disponível offline')
      : status === 'failed'
      ? (batch.error === 'bot_check'
          ? (isEn ? 'YouTube anti-bot pause' : 'Pausa anti-bot do YouTube')
          : (isEn ? `${failed} track(s) failed` : `${failed} faixa(s) falharam`))
      : status === 'cancelled'
      ? (isEn ? 'Cancelled' : 'Cancelado')
      : (currentSongTitle || meta?.currentSongTitle || (isEn ? 'Downloading tracks...' : 'Baixando faixas...'));

  upsertBackgroundActivity({
    id: musicActivityId(id),
    kind: 'music_collection',
    title,
    subtitle,
    status,
    current: saved,
    total,
    percent,
    linkViewId: 'music-lab',
    musicRoute: meta?.musicRoute,
    updatedAt: Date.now(),
    onPause: status === 'running' || status === 'queued' ? () => pauseAlbumDownload(id) : undefined,
    onResume: status === 'paused' && (meta || collectionQueue.some((t) => t.id === id)) ? () => resumeAlbumDownload(id) : undefined,
    onCancel:
      status === 'running' || status === 'queued' || status === 'paused'
        ? () => cancelAlbumDownload(id)
        : undefined,
    onRetry:
      (status === 'failed' || status === 'cancelled') && meta
        ? () => {
            pausedIds.delete(id);
            meta.resumeFn();
          }
        : undefined,
    onDismiss:
      status === 'completed' || status === 'failed' || status === 'cancelled'
        ? () => removeBackgroundActivity(musicActivityId(id))
        : undefined,
  });
}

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
        queued: false,
        paused: false,
        queuePosition: undefined,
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
  const wasPaused = pausedIds.delete(id);
  const qIdx = collectionQueue.findIndex((t) => t.id === id);
  const wasQueued = qIdx >= 0;
  if (wasQueued) {
    collectionQueue.splice(qIdx, 1);
  }
  if (active.has(id)) {
    active.get(id)?.abort();
    return;
  }
  if (wasQueued || wasPaused) {
    const cur = getBatch(id);
    const nextStates: Record<string, DownloadState> = {};
    for (const [k, st] of Object.entries(cur?.states || {})) {
      nextStates[k] = st === 'queued' || st === 'downloading' ? 'cancelled' : st;
    }
    const cancelledBatch: Batch = {
      ...cur,
      active: false,
      queued: false,
      paused: false,
      queuePosition: undefined,
      states: nextStates,
    };
    publish(id, cancelledBatch);
    syncMusicActivity(id, cancelledBatch);
    const meta = collectionMeta.get(id);
    const title = meta?.title || id;
    const total = Math.max(meta?.total || 0, Object.values(nextStates).length);
    const savedCnt = Object.values(nextStates).filter((s) => s === 'saved').length;
    const isEnCancel = getActivityLanguage() === 'en-US';
    emitBackgroundNotification({
      type: 'info',
      title: isEnCancel ? 'Music download canceled' : 'Download de música cancelado',
      message: `"${title}" (${savedCnt}/${total})`,
      linkViewId: 'music-lab',
      musicRoute: meta?.musicRoute,
      category: 'music',
      silent: true,
    });
    refreshQueuedPositions();
  }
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
  if (!batch || batch.active || batch.queued || isFullyDownloaded || batch.errorDismissed) return false;
  if (batch.paused && batch.error !== 'bot_check') return false;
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
    const deviceRecIdsToDelete = new Set<string>();
    for (const key of keysToDelete) {
      if (key.startsWith('device:song:')) {
        deviceRecIdsToDelete.add(key.slice('device:song:'.length));
      }
    }
    const nextCreatedKeys = Array.isArray(current.createdByBatchKeys)
      ? current.createdByBatchKeys.filter((k) => !keysToDelete.has(k))
      : current.createdByBatchKeys;
    if (Array.isArray(current.createdByBatchKeys) && nextCreatedKeys && nextCreatedKeys.length !== current.createdByBatchKeys.length) {
      changed = true;
    }
    const nextCreatedRecs = Array.isArray(current.createdByBatchRecordingIds)
      ? current.createdByBatchRecordingIds.filter((rid) => !deviceRecIdsToDelete.has(rid))
      : current.createdByBatchRecordingIds;
    if (Array.isArray(current.createdByBatchRecordingIds) && nextCreatedRecs && nextCreatedRecs.length !== current.createdByBatchRecordingIds.length) {
      changed = true;
    }
    const nextPreexistingRecs = Array.isArray(current.preexistingRecordingIds)
      ? current.preexistingRecordingIds.filter((rid) => !deviceRecIdsToDelete.has(rid))
      : current.preexistingRecordingIds;
    if (Array.isArray(current.preexistingRecordingIds) && nextPreexistingRecs && nextPreexistingRecs.length !== current.preexistingRecordingIds.length) {
      changed = true;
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
        ...(nextCreatedKeys !== undefined ? { createdByBatchKeys: nextCreatedKeys } : {}),
        ...(nextCreatedRecs !== undefined ? { createdByBatchRecordingIds: nextCreatedRecs } : {}),
        ...(nextPreexistingRecs !== undefined ? { preexistingRecordingIds: nextPreexistingRecs } : {}),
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

export async function completeAlbum(
  detail: AlbumDetail,
  signal?: AbortSignal,
  options?: { locale?: 'pt-BR' | 'en-US'; market?: string; onPage?: (detail: AlbumDetail) => void },
): Promise<AlbumDetail> {
  if (detail.manifest) {
    if (!detail.manifest.origin_exhausted || detail.tracks.next_cursor || detail.tracks.items.length > 2000 ||
        detail.tracks.items.some(row => !row.resolution || row.resolution.status === 'pending' ||
          row.resolution.status === 'retryable_error')) throw new Error('album_manifest_incomplete');
    return detail;
  }
  if (!detail.tracks.next_cursor) return detail;
  const items = [...detail.tracks.items];
  const cursors = new Set<string>();
  let cursor: string | null = detail.tracks.next_cursor;
  while (cursor) {
    if (cursors.has(cursor) || items.length >= 2000) throw new Error('album_manifest_incomplete');
    cursors.add(cursor);
    const { provider, id } = detail.album.ref;
    const result = await getCatalogAlbum(provider, id, { cursor, limit: 50, signal, locale: options?.locale, market: options?.market, allowPersistentSnapshot: false });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (result.data.album.ref.id !== id || result.data.album.ref.provider !== provider) throw new Error('album_manifest_changed');
    if (result.partial || result.issues?.some((issue) => issue.retryable)) throw new Error('album_manifest_incomplete');
    for (const row of result.data.tracks.items) {
      const existing = row.disc_number != null && row.track_number != null
        ? items.find((item) => item.disc_number === row.disc_number && item.track_number === row.track_number)
        : undefined;
      if (existing) {
        if (existing.song.ref.provider !== row.song.ref.provider || existing.song.ref.id !== row.song.ref.id) {
          throw new Error('album_manifest_changed');
        }
        continue;
      }
      items.push(row);
    }
    if (items.length > 2000) throw new Error('album_manifest_incomplete');
    cursor = result.data.tracks.next_cursor;
    options?.onPage?.({ ...detail, tracks: { items: [...items], next_cursor: cursor } });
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
  if (enrichedShared.cover_art?.cover_id) {
    const hasCachedCover = await getCoverBlob(`catalog-cover:${id}`).catch(() => undefined);
    if (!hasCachedCover?.blob) {
      await cacheCover(getCoverUrl(enrichedShared.cover_art.cover_id), id, signal).catch(() => null);
    }
  }
  return enrichedShared;
}

export async function saveAlbumMetadata(detail: AlbumDetail): Promise<string | null> {
  const full = await completeAlbum(detail);
  const id = albumDownloadId(full.album.ref);
  let coverKey = await cacheCover(full.album.art?.path, id).catch(() => null);
  const persisted = await persistAlbum(full);
  if (!coverKey && persisted?.cover_art?.cover_id) {
    const cachedAfterPersist = await getCoverBlob(`catalog-cover:${id}`).catch(() => undefined);
    if (cachedAfterPersist?.blob) {
      coverKey = `catalog-cover:${id}`;
    }
  }
  return coverKey;
}

async function cacheCover(path: string | null | undefined, id: string, signal?: AbortSignal): Promise<string | null> {
  const normalizedPath = normalizeMusicCoverUrl(path);
  if (!normalizedPath) return null;
  const key = `catalog-cover:${id}`;
  const cached = await cacheRemoteCoverBlob(normalizedPath, key, { releaseIdToLink: id, signal });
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
  const route = `#/music-lab?screen=album&p=${encodeURIComponent(source.album.ref.provider)}&id=${encodeURIComponent(source.album.ref.id)}`;
  collectionMeta.set(id, {
    title: source.album.title || id,
    musicRoute: route,
    total: source.tracks.items.length,
    resumeFn: () => { void startAlbumDownload(source, quality); },
  });
  return startCollectionDownload(id, source.tracks.items.map(row => row.song), quality, async signal => {
    const detail = await completeAlbum(source, signal);
    await cacheCover(detail.album.art?.path ?? source.album.art?.path, id, signal).catch(() => null);
    await persistAlbum(detail, signal);
    return detail.tracks.items.map(row => row.song);
  }, source.album.art?.path, () => id);
}

export function startPlaylistDownload(
  playlistId: string,
  songs: Song[],
  coverUrl: string | null | undefined,
  quality: QualityProfile,
  meta?: { title?: string; musicRoute?: string },
): Promise<void> {
  collectionMeta.set(playlistId, {
    title: meta?.title || playlistId,
    musicRoute: meta?.musicRoute,
    total: songs.length,
    resumeFn: () => { void startPlaylistDownload(playlistId, songs, coverUrl, quality, meta); },
  });
  return startCollectionDownload(playlistId, songs, quality, async () => songs, coverUrl, song => song.album?.id ?? null, true);
}

export function likedDownloadId(): string {
  return 'liked::all';
}

export function startLikedDownload(
  songs: Song[],
  coverUrl: string | null | undefined,
  quality: QualityProfile,
  meta?: { title?: string; musicRoute?: string },
): Promise<void> {
  const id = likedDownloadId();
  return startPlaylistDownload(id, songs, coverUrl, quality, {
    title: meta?.title || 'Liked Songs',
    musicRoute: meta?.musicRoute || '#/music-lab?screen=library&tab=liked',
  });
}

async function executeCollectionTask(task: QueuedCollectionTask): Promise<void> {
  const { id, initialSongs, quality, prepare, coverUrl, releaseForSong } = task;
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
  const createdByBatchKeySet = new Set<string>(prevBatch?.createdByBatchKeys || []);
  const createdByBatchRecSet = new Set<string>(prevBatch?.createdByBatchRecordingIds || []);
  const preexistingRecSet = new Set<string>(prevBatch?.preexistingRecordingIds || []);
  const batch: Batch = {
    active: true,
    queued: false,
    paused: false,
    queuePosition: undefined,
    states: cleanedStates,
    error: undefined,
    failedTracks: [],
    errorDismissed: false,
    errorRevision: prevRev,
    createdByBatchKeys: Array.from(createdByBatchKeySet),
    createdByBatchRecordingIds: Array.from(createdByBatchRecSet),
    preexistingRecordingIds: Array.from(preexistingRecSet),
  };
  const notify = (currentSongTitle?: string) => {
    const m = collectionMeta.get(id);
    if (m && currentSongTitle !== undefined) m.currentSongTitle = currentSongTitle;
    const snapshot: Batch = {
      ...batch,
      states: { ...batch.states },
      failedTracks: batch.failedTracks ? [...batch.failedTracks] : [],
      createdByBatchKeys: Array.from(createdByBatchKeySet),
      createdByBatchRecordingIds: Array.from(createdByBatchRecSet),
      preexistingRecordingIds: Array.from(preexistingRecSet),
    };
    publish(id, snapshot);
    syncMusicActivity(id, snapshot, currentSongTitle);
  };
  const store = useMusicStore.getState;
  const pending = (song: Song) => !store().offlineIndex[songRecordingId(song)] && canDownloadAlbumSong(song);
  const markPreexistingIfNeeded = (key: string, recId: string) => {
    if (!createdByBatchRecSet.has(recId) && !createdByBatchKeySet.has(key)) {
      preexistingRecSet.add(recId);
    }
  };
  const seedSongStates = (list: readonly Song[]) => {
    for (const song of list) {
      const key = refKey(song.ref);
      const recId = songRecordingId(song);
      if (pending(song)) {
        batch.states[key] = 'queued';
      } else if (store().offlineIndex[recId]) {
        batch.states[key] = 'saved';
        markPreexistingIfNeeded(key, recId);
      }
    }
  };
  try {
    seedSongStates(initialSongs);
    notify();
    void navigator.storage?.persist?.().catch(() => false);
    const songs = [...new Map((await prepare(controller.signal)).map(song => [refKey(song.ref), song])).values()];
    const m = collectionMeta.get(id);
    if (m) m.total = songs.length;
    seedSongStates(songs);
    notify();
    const normalizedCoverUrl = normalizeMusicCoverUrl(coverUrl);
    let coverKey = normalizedCoverUrl
      ? await cacheCover(normalizedCoverUrl, id, controller.signal).catch(() => null)
      : null;
    if (!coverKey) {
      const rel = store().releases[id];
      if (rel?.cover_art?.cover_id) {
        coverKey = await cacheCover(getCoverUrl(rel.cover_art.cover_id), id, controller.signal).catch(() => null);
      }
    }
    if (!coverKey) {
      const existingBlob = await getCoverBlob(`catalog-cover:${id}`).catch(() => undefined);
      if (existingBlob?.blob) coverKey = `catalog-cover:${id}`;
    }
    let downloadedRemoteInBatch = 0;
    for (const song of songs) {
      if (controller.signal.aborted) break;
      const key = refKey(song.ref);
      if (!pending(song)) {
        const existingRecId = songRecordingId(song);
        if (store().offlineIndex[existingRecId]) {
          batch.states[key] = 'saved';
          markPreexistingIfNeeded(key, existingRecId);
        }
        continue;
      }
      const recordingId = songRecordingId(song);
      const current = store().recordings[recordingId];
      const candidate = song.ref.provider === 'device' && current?.source_ref?.external_id && !current.track_id
        ? { ...song, ref: { provider: 'youtube_music', kind: 'song' as const, id: current.source_ref.external_id } }
        : song;
      const isRemoteTrack = !(current?.track_id);
      if (isRemoteTrack && downloadedRemoteInBatch > 0) {
        const paceMs = INTER_TRACK_PACE_MIN_MS + Math.floor(Math.random() * INTER_TRACK_PACE_JITTER_MS);
        await sleepAbortable(paceMs, controller.signal);
        if (controller.signal.aborted) break;
      }
      batch.states[key] = 'downloading';
      const releaseId = releaseForSong(song);
      store().setOfflineJobState(recordingId, 'downloading', { releaseId, qualityProfile: quality, progress: 0 });
      notify(song.title);
      try {
        let trackCoverKey: string | null = coverKey;
        let fallbackCoverKey: string | null | undefined = undefined;
        if (task.perTrackCover) {
          fallbackCoverKey = coverKey;
          trackCoverKey = null;
          const ownKey = releaseId ? `catalog-cover:${releaseId}` : `track-cover:${recordingId}`;
          const existingOwn = await getCoverBlob(ownKey).catch(() => undefined);
          if (existingOwn?.blob) {
            trackCoverKey = ownKey;
          } else if (releaseId && !releaseId.startsWith('catalog:')) {
            const prefixedKey = `catalog-cover:catalog:youtube_music:${releaseId}`;
            const existingPrefixed = await getCoverBlob(prefixedKey).catch(() => undefined);
            if (existingPrefixed?.blob) {
              trackCoverKey = prefixedKey;
            }
          }
          if (!trackCoverKey && releaseId) {
            const ownUrl = normalizeMusicCoverUrl(song.art?.path ?? current?.cover_url ?? null);
            if (ownUrl && ownUrl.startsWith('/api/music/') && !ownUrl.startsWith('//')) {
              const cachedOwn = await cacheCover(ownUrl, releaseId, controller.signal).catch(() => null);
              if (cachedOwn) trackCoverKey = cachedOwn;
            }
          }
        }
        const result = await saveDiscoveredSongOffline(candidate, {
          quality, existingRecordingId: recordingId, existingRecording: current, releaseId,
          coverKey: trackCoverKey,
          fallbackCoverKey,
          signal: controller.signal,
          commitOffline: (index, blob, recording) => store().commitOfflineTrack(index, blob, null, recording, { source: 'batch' }),
          onPersisting: () => store().setOfflineJobState(recordingId, 'persisting_client'),
        });
        if (isRemoteTrack) downloadedRemoteInBatch += 1;
        await store().recordEntityAlias(result.alias).catch(() => undefined);
        batch.states[key] = 'saved';
        createdByBatchKeySet.add(key);
        createdByBatchRecSet.add(recordingId);
        preexistingRecSet.delete(recordingId);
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
          if (reason === 'bot_check') {
            useMusicPlayerStore.getState().reportOfflineBotCheckFailure();
          }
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
      if (reason === 'bot_check') {
        useMusicPlayerStore.getState().reportOfflineBotCheckFailure();
      }
      batch.error = reason ?? 'failed';
      batch.errorDismissed = false;
      batch.errorRevision = (batch.errorRevision ?? 0) + 1;
    }
  } finally {
    const isPaused = pausedIds.has(id);
    for (const [key, state] of Object.entries(batch.states)) {
      if (state === 'queued' || state === 'downloading') {
        batch.states[key] = isPaused ? 'queued' : (controller.signal.aborted ? 'cancelled' : 'failed');
      }
    }
    batch.active = false;
    batch.queued = false;
    batch.paused = isPaused;
    batch.queuePosition = undefined;
    active.delete(id);
    cleanUp();
    notify('');

    const m = collectionMeta.get(id);
    const isEn = getActivityLanguage() === 'en-US';
    const title = m?.title || id;
    const values = Object.values(batch.states);
    const savedCount = values.filter((s) => s === 'saved').length;
    const totalCount = Math.max(m?.total || 0, values.length);
    if (isPaused) {
      emitBackgroundNotification({
        type: 'info',
        title: isEn ? 'Music download paused' : 'Download de música pausado',
        message: `"${title}" (${savedCount}/${totalCount})`,
        linkViewId: 'music-lab',
        musicRoute: m?.musicRoute,
        category: 'music',
        silent: true,
      });
    } else if (!controller.signal.aborted && !batch.error && totalCount > 0 && savedCount >= totalCount) {
      emitBackgroundNotification({
        type: 'success',
        title: isEn ? 'Music saved offline' : 'Música salva offline',
        message: isEn
          ? `"${title}" (${savedCount} tracks) is ready offline.`
          : `"${title}" (${savedCount} faixas) está disponível offline.`,
        linkViewId: 'music-lab',
        musicRoute: m?.musicRoute,
        category: 'music',
      });
    } else if (controller.signal.aborted && !batch.error) {
      emitBackgroundNotification({
        type: 'info',
        title: isEn ? 'Music download canceled' : 'Download de música cancelado',
        message: `"${title}" (${savedCount}/${totalCount})`,
        linkViewId: 'music-lab',
        musicRoute: m?.musicRoute,
        category: 'music',
        silent: true,
      });
    } else if (batch.error) {
      emitBackgroundNotification({
        type: 'error',
        title: batch.error === 'bot_check'
          ? (isEn ? 'YouTube anti-bot pause' : 'Verificação anti-bot do YouTube')
          : (isEn ? 'Music offline download failed' : 'Falha ao salvar música offline'),
        message: `"${title}" (${savedCount}/${totalCount})`,
        linkViewId: 'music-lab',
        musicRoute: m?.musicRoute,
        category: 'music',
      });
    }
  }
}

async function drainCollectionQueue(): Promise<void> {
  if (queueWorkerActive) return;
  queueWorkerActive = true;
  const runLoop = async () => {
    try {
      while (true) {
        if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) break;
        const nextIndex = collectionQueue.findIndex((t) => !pausedIds.has(t.id));
        if (nextIndex < 0) break;
        const [nextTask] = collectionQueue.splice(nextIndex, 1);
        refreshQueuedPositions();
        await executeCollectionTask(nextTask);
        // If bot_check tripped, pause all remaining queued albums cleanly so none stay stuck in 'queued'.
        const finishedBatch = getBatch(nextTask.id);
        if (finishedBatch?.error === 'bot_check') {
          let pausedQueueCount = 0;
          for (const pendingTask of collectionQueue) {
            if (pausedIds.has(pendingTask.id)) continue;
            pausedIds.add(pendingTask.id);
            pausedQueueCount += 1;
            const cur = getBatch(pendingTask.id);
            if (cur) {
              const pausedBatch: Batch = {
                ...cur,
                active: false,
                queued: false,
                paused: true,
                queuePosition: undefined,
                error: 'bot_check',
                errorDismissed: false,
                errorRevision: (cur.errorRevision ?? 0) + 1,
              };
              publish(pendingTask.id, pausedBatch);
              syncMusicActivity(pendingTask.id, pausedBatch);
            }
          }
          if (pausedQueueCount > 0) {
            const isEnPause = getActivityLanguage() === 'en-US';
            emitBackgroundNotification({
              type: 'warning',
              title: isEnPause ? 'Download queue paused (anti-bot)' : 'Fila de downloads pausada (anti-bot)',
              message: isEnPause
                ? `${pausedQueueCount} queued item(s) paused after YouTube anti-bot check. Resume when ready.`
                : `${pausedQueueCount} item(ns) na fila foram pausados após verificação anti-bot do YouTube. Retome quando quiser.`,
              linkViewId: 'music-lab',
              category: 'music',
            });
          }
          break;
        }
      }
    } finally {
      queueWorkerActive = false;
      refreshQueuedPositions();
    }
  };
  if (typeof navigator !== 'undefined' && navigator.locks) {
    await navigator.locks.request('imagex-music-collection-download', async () => {
      await runLoop();
    });
  } else {
    await runLoop();
  }
}

async function startCollectionDownload(
  id: string, initialSongs: Song[], quality: QualityProfile,
  prepare: (signal: AbortSignal) => Promise<Song[]>, coverUrl: string | null | undefined,
  releaseForSong: (song: Song) => string | null,
  perTrackCover = false,
): Promise<void> {
  if (active.has(id) || selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
  const existingIdx = collectionQueue.findIndex((t) => t.id === id);
  if (existingIdx >= 0) {
    if (pausedIds.has(id)) {
      resumeAlbumDownload(id);
    }
    return;
  }
  pausedIds.delete(id);
  const isAnotherRunning = active.size > 0 || queueWorkerActive;
  collectionQueue.push({ id, initialSongs, quality, prepare, coverUrl, releaseForSong, perTrackCover });
  const pos = getQueuePosition(id) || 1;
  const prev = getBatch(id);
  const cleanedStates: Record<string, DownloadState> = {};
  for (const [k, st] of Object.entries(prev?.states || {})) {
    if (st !== 'failed' && st !== 'cancelled') cleanedStates[k] = st;
  }
  for (const song of initialSongs) {
    const key = refKey(song.ref);
    const recId = songRecordingId(song);
    if (useMusicStore.getState().offlineIndex[recId]) {
      cleanedStates[key] = 'saved';
    } else if (canDownloadAlbumSong(song)) {
      cleanedStates[key] = 'queued';
    }
  }
  const queuedBatch: Batch = {
    ...prev,
    active: false,
    queued: true,
    paused: false,
    queuePosition: pos,
    states: cleanedStates,
    error: undefined,
    failedTracks: [],
    errorDismissed: false,
    errorRevision: prev?.errorRevision ?? 0,
  };
  publish(id, queuedBatch);
  syncMusicActivity(id, queuedBatch);
  refreshQueuedPositions();
  if (isAnotherRunning) {
    const m = collectionMeta.get(id);
    const isEn = getActivityLanguage() === 'en-US';
    emitBackgroundNotification({
      type: 'info',
      title: isEn ? 'Added to download queue' : 'Adicionado à fila de downloads',
      message: isEn
        ? `"${m?.title || id}" queued (#${pos}).`
        : `"${m?.title || id}" entrou na fila (#${pos}).`,
      linkViewId: 'music-lab',
      musicRoute: m?.musicRoute,
      category: 'music',
      silent: true,
    });
  }
  await drainCollectionQueue();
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
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Only select an unambiguous row from the requested edition. */
export function selectAlbumReplacementRow(
  rows: AlbumDetail['tracks']['items'],
  expected: { title: string; versionTag: string | null; externalId: string | null; disc: number | null; track: number | null },
): AlbumDetail['tracks']['items'][number] | undefined {
  const title = normalizeTrackTitle(expected.title);
  const version = normalizeTrackTitle(expected.versionTag || '');
  const compatible = rows.filter(({ song }) => {
    const rowVersion = normalizeTrackTitle(song.version_tag || '');
    return (!version || version === rowVersion || normalizeTrackTitle(song.title).includes(version)) &&
      (!rowVersion || rowVersion === version || title.includes(rowVersion));
  });
  if (expected.externalId) {
    const exact = compatible.filter(({ song }) => song.ref.id === expected.externalId);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return undefined;
  }
  if (!title) return undefined;
  const matches = compatible.filter(({ song }) => normalizeTrackTitle(song.title) === title);
  if (expected.track != null) {
    const positioned = matches.filter(row => (row.disc_number ?? 1) === (expected.disc ?? 1) && row.track_number === expected.track);
    return positioned.length === 1 ? positioned[0] : undefined;
  }
  return matches.length === 1 ? matches[0] : undefined;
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
        const { MusicCollectionReader } = await import('./musicCollectionReader');
        const { useAppStore } = await import('../store/useAppStore');
        const locale = useAppStore.getState().settings.language;
        const { useMusicPreferencesStore } = await import('../store/useMusicPreferencesStore');
        const { resolveEffectiveMusicMarket } = await import('./musicMarket');
        const prefs = useMusicPreferencesStore.getState();
        const resolvedMarket = resolveEffectiveMusicMarket(prefs.chartsMarketMode, prefs.chartsMarket, {
          appLocale: locale,
          localGeoHint: prefs.localGeoHint ?? null,
        });
        const reader = await MusicCollectionReader.open('album', {
          provider: 'youtube_music', id: normalizedAlbumId, locale,
          market: resolvedMarket, refresh: true,
        }, params.signal ?? new AbortController().signal);
        const snapshot = await reader.awaitSettled().finally(() => reader.close());
        const fullAlbum = await completeAlbum(snapshot.detail, params.signal);

        const localRelease =
          (rawReleaseId ? store.releases[rawReleaseId] : undefined) ??
          store.releases[`catalog:youtube_music:${normalizedAlbumId}`] ??
          store.releases[normalizedAlbumId];
        const localTrackEntry = localRelease?.tracks.find((tr) => tr.recording_id === recordingId);
        const currentExtId = rec?.source_ref?.external_id || (params.song?.ref.provider !== 'device' ? params.song?.ref.id : null);
        const foundRow = selectAlbumReplacementRow(fullAlbum.tracks.items, {
          title: rec?.title || params.song?.title || '',
          versionTag: rec?.version_tag ?? params.song?.version_tag ?? null,
          externalId: currentExtId ?? null,
          disc: localTrackEntry?.disc_number ?? null,
          track: localTrackEntry?.track_number ?? null,
        });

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

      const audioRes = await downloadCatalogAudio('youtube_music', newExternalId, quality, params.signal, matchedSong?.catalogOccurrence);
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
        audio_source: {
          provider: 'youtube_music',
          id: newExternalId,
          ...(matchedSong?.catalogOccurrence
            ? {
                edition_id: matchedSong.catalogOccurrence.audio.edition_id,
                version: matchedSong.catalogOccurrence.audio.version,
              }
            : {}),
        },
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


// ============================================================================
// Collection-level batch offline removal with shared-ownership protection
// ============================================================================

const INDIVIDUAL_OFFLINE_KEY = 'imagex.music.individual-offline.v1';
const individualOfflineMemory = new Set<string>();

function readIndividualOfflineSet(): Set<string> {
  const result = new Set<string>(individualOfflineMemory);
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(INDIVIDUAL_OFFLINE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item) result.add(item);
          }
        }
      }
    } catch {
      /* Ignore storage read errors. */
    }
  }
  return result;
}

function writeIndividualOfflineSet(next: Set<string>): void {
  individualOfflineMemory.clear();
  for (const id of next) individualOfflineMemory.add(id);
  if (typeof localStorage !== 'undefined') {
    try {
      if (next.size === 0) localStorage.removeItem(INDIVIDUAL_OFFLINE_KEY);
      else localStorage.setItem(INDIVIDUAL_OFFLINE_KEY, JSON.stringify(Array.from(next)));
    } catch {
      /* Ignore storage write errors. */
    }
  }
}

export function markIndividualOfflineDownload(recordingId: string): void {
  if (!recordingId) return;
  const next = readIndividualOfflineSet();
  next.add(recordingId);
  writeIndividualOfflineSet(next);
}

export function clearIndividualOfflineDownload(recordingId: string): void {
  if (!recordingId) return;
  const next = readIndividualOfflineSet();
  if (!next.delete(recordingId)) return;
  writeIndividualOfflineSet(next);
}

export interface PartitionCollectionOfflineRemovalsInput {
  collectionId: string;
  songs: readonly Song[];
  offlineIndex: Record<string, OfflineIndexRecord>;
  recordings: Record<string, MusicRecording>;
  entityAliases: Record<string, EntityAliasRecord>;
  playlists?: ReadonlyArray<{ playlist_id: string; entries: ReadonlyArray<{ recording_id: string }> }>;
  releases?: Record<string, MusicReleaseEdition>;
  allBatches: Record<string, Batch | undefined>;
  individualRecordingIds?: ReadonlySet<string> | readonly string[];
}

export interface PartitionCollectionOfflineRemovalsResult {
  removableRecordingIds: string[];
  keptSharedRecordingIds: string[];
  totalOfflineCount: number;
}

export interface RemoveCollectionDownloadsParams {
  collectionId: string;
  songs: readonly Song[];
  /** Explicit confirmation from the dialog; never widens beyond the displayed copies. */
  confirmedAllRecordingIds?: readonly string[];
}

export interface RemoveCollectionDownloadsResult {
  removedCount: number;
  keptSharedCount: number;
  failedCount: number;
  totalOfflineBefore: number;
}

function stripCatalogPrefix(id: string): string {
  const match = /^catalog:[^:]+:(.+)$/.exec(id);
  return match ? match[1] : id;
}

function getCollectionIdAliases(collectionId: string): string[] {
  const trimmed = (collectionId || '').trim();
  if (!trimmed) return [];
  const aliases = new Set<string>([trimmed]);
  const catalogMatch = /^catalog:([^:]+):(.+)$/.exec(trimmed);
  if (catalogMatch) {
    const bare = catalogMatch[2];
    if (bare) aliases.add(bare);
  } else if (!trimmed.startsWith('catalog-playlist:') && !trimmed.includes(':')) {
    aliases.add(`catalog:youtube_music:${trimmed}`);
  }
  return Array.from(aliases);
}

function resolveSongRecordingIdPure(
  song: Pick<Song, 'ref'>,
  recordings: Record<string, MusicRecording>,
  entityAliases: Record<string, EntityAliasRecord>,
): string {
  if (song.ref.provider === 'device') return song.ref.id;
  return findLocalRecordingIdForSong(song, recordings, entityAliases) || `rec:${song.ref.provider}:${song.ref.id}`;
}

function resolveRefKeyToRecordingIds(
  key: string,
  recordings: Record<string, MusicRecording>,
  entityAliases: Record<string, EntityAliasRecord>,
  offlineIndex: Record<string, OfflineIndexRecord>,
): string[] {
  const firstColon = key.indexOf(':');
  const secondColon = firstColon >= 0 ? key.indexOf(':', firstColon + 1) : -1;
  if (firstColon <= 0 || secondColon <= firstColon + 1) return [];
  const provider = key.slice(0, firstColon);
  const id = key.slice(secondColon + 1);
  if (!id) return [];

  const resolved = new Set<string>();
  if (provider === 'device') {
    resolved.add(id);
    return Array.from(resolved);
  }

  const found = findLocalRecordingIdForSong(
    { ref: { provider, kind: 'song', id } },
    recordings,
    entityAliases,
  );
  if (found) resolved.add(found);

  const aliasHit = entityAliases[key];
  if (aliasHit?.local_id) resolved.add(aliasHit.local_id);

  const syntheticId = `rec:${provider}:${id}`;
  if (offlineIndex[syntheticId] || recordings[syntheticId]) {
    resolved.add(syntheticId);
  }

  for (const rec of Object.values(recordings)) {
    if (rec.track_id === id || rec.recording_id === id || rec.source_ref?.external_id === id) {
      resolved.add(rec.recording_id);
    }
  }

  return Array.from(resolved);
}

function getAllPersistedBatches(): Record<string, Batch> {
  const result: Record<string, Batch> = {};
  if (typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const storageKey = localStorage.key(i);
        if (!storageKey || !storageKey.startsWith(prefix)) continue;
        const batchId = storageKey.slice(prefix.length);
        const batch = getBatch(batchId);
        if (batch) result[batchId] = batch;
      }
    } catch {
      /* Ignore storage enumeration errors. */
    }
  }
  for (const [batchId, batch] of batches.entries()) {
    result[batchId] = batch;
  }
  return result;
}

export function partitionCollectionOfflineRemovals(
  input: PartitionCollectionOfflineRemovalsInput,
): PartitionCollectionOfflineRemovalsResult {
  const {
    collectionId,
    songs,
    offlineIndex,
    recordings,
    entityAliases,
    playlists = [],
    releases = {},
    allBatches,
    individualRecordingIds,
  } = input;

  const selfAliases = new Set(getCollectionIdAliases(collectionId));
  const isSelfCollection = (otherId: string): boolean => {
    if (!otherId) return false;
    return selfAliases.has(otherId) || selfAliases.has(stripCatalogPrefix(otherId));
  };

  const protectedRecordingIds = new Set<string>();
  const selfCreatedRecordingIds = new Set<string>();
  const selfPreexistingRecordingIds = new Set<string>();

  // 1. Inspect persisted batch histories:
  //    - For the target collection, ONLY positive batch-creation provenance
  //      (createdByBatchRecordingIds / createdByBatchKeys, excluding preexistingRecordingIds)
  //      proves that this collection's batch created the offline copy.
  //      Plain `states[key] === 'saved'` without creation provenance (legacy batches or tracks
  //      already offline before "download remaining") is never treated as proof of batch creation.
  //    - For any OTHER collection's batch, any saved or batch-created track is protected.
  for (const [batchId, batch] of Object.entries(allBatches || {})) {
    if (!batch) continue;
    if (isSelfCollection(batchId)) {
      if (Array.isArray(batch.createdByBatchRecordingIds)) {
        for (const recId of batch.createdByBatchRecordingIds) {
          if (recId) selfCreatedRecordingIds.add(recId);
        }
      }
      if (Array.isArray(batch.createdByBatchKeys)) {
        for (const key of batch.createdByBatchKeys) {
          for (const recId of resolveRefKeyToRecordingIds(key, recordings, entityAliases, offlineIndex)) {
            selfCreatedRecordingIds.add(recId);
          }
        }
      }
      if (Array.isArray(batch.preexistingRecordingIds)) {
        for (const recId of batch.preexistingRecordingIds) {
          if (recId) selfPreexistingRecordingIds.add(recId);
        }
      }
      continue;
    }

    for (const [key, state] of Object.entries(batch.states || {})) {
      if (state !== 'saved') continue;
      for (const recId of resolveRefKeyToRecordingIds(key, recordings, entityAliases, offlineIndex)) {
        protectedRecordingIds.add(recId);
      }
    }
    if (Array.isArray(batch.createdByBatchRecordingIds)) {
      for (const recId of batch.createdByBatchRecordingIds) {
        if (recId) protectedRecordingIds.add(recId);
      }
    }
    if (Array.isArray(batch.createdByBatchKeys)) {
      for (const key of batch.createdByBatchKeys) {
        for (const recId of resolveRefKeyToRecordingIds(key, recordings, entityAliases, offlineIndex)) {
          protectedRecordingIds.add(recId);
        }
      }
    }
  }

  // 2. Always protect offline recordings referenced in any OTHER playlist in the library,
  //    even when allBatches is empty or lacks batch history for that playlist.
  for (const pl of playlists) {
    if (!pl || isSelfCollection(pl.playlist_id)) continue;
    for (const ent of pl.entries) {
      if (offlineIndex[ent.recording_id]) {
        protectedRecordingIds.add(ent.recording_id);
      }
    }
  }

  // 3. Always protect offline recordings referenced in any OTHER release/album in the library,
  //    even when allBatches is empty or lacks batch history for that release.
  for (const [releaseId, rel] of Object.entries(releases)) {
    if (!rel || isSelfCollection(releaseId)) continue;
    for (const tr of rel.tracks) {
      if (offlineIndex[tr.recording_id]) {
        protectedRecordingIds.add(tr.recording_id);
      }
    }
  }

  // 4. Protect recordings with proven individual download ownership.
  if (individualRecordingIds) {
    for (const recId of individualRecordingIds) {
      if (offlineIndex[recId]) {
        protectedRecordingIds.add(recId);
      }
    }
  }

  const seen = new Set<string>();
  const removableRecordingIds: string[] = [];
  const keptSharedRecordingIds: string[] = [];

  for (const song of songs) {
    const recId = resolveSongRecordingIdPure(song, recordings, entityAliases);
    if (!offlineIndex[recId] || seen.has(recId)) continue;
    seen.add(recId);

    // 5. Only remove a recording when positively proven created by this collection's batch,
    //    not preexisting before the batch, and not protected by another collection or individual download.
    //    Legacy/unknown origin (e.g. empty allBatches, pre-V3 batch without creation provenance,
    //    or pre-existing individual download) is always preserved.
    const provenCreatedBySelfBatch =
      selfCreatedRecordingIds.has(recId) && !selfPreexistingRecordingIds.has(recId);

    if (provenCreatedBySelfBatch && !protectedRecordingIds.has(recId)) {
      removableRecordingIds.push(recId);
    } else {
      keptSharedRecordingIds.push(recId);
    }
  }

  return {
    removableRecordingIds,
    keptSharedRecordingIds,
    totalOfflineCount: removableRecordingIds.length + keptSharedRecordingIds.length,
  };
}

export function previewCollectionOfflineRemoval(
  collectionId: string,
  songs: readonly Song[],
): PartitionCollectionOfflineRemovalsResult {
  const store = useMusicStore.getState();
  return partitionCollectionOfflineRemovals({
    collectionId,
    songs,
    offlineIndex: store.offlineIndex,
    recordings: store.recordings,
    entityAliases: store.entityAliases,
    playlists: store.playlists,
    releases: store.releases,
    allBatches: getAllPersistedBatches(),
    individualRecordingIds: readIndividualOfflineSet(),
  });
}

const inflightCollectionRemovals = new Map<string, Promise<RemoveCollectionDownloadsResult>>();

export function removeCollectionDownloads(
  params: RemoveCollectionDownloadsParams,
): Promise<RemoveCollectionDownloadsResult> {
  const { collectionId, songs, confirmedAllRecordingIds } = params;
  const aliases = getCollectionIdAliases(collectionId);

  for (const alias of aliases) {
    const existing = inflightCollectionRemovals.get(alias);
    if (existing) return existing;
  }

  const isDownloadingSameCollection = aliases.some((alias) => active.has(alias));
  if (isDownloadingSameCollection) {
    const preview = previewCollectionOfflineRemoval(collectionId, songs);
    return Promise.resolve({
      removedCount: 0,
      keptSharedCount: preview.keptSharedRecordingIds.length,
      failedCount: 0,
      totalOfflineBefore: preview.totalOfflineCount,
    });
  }

  const runPromise = (async (): Promise<RemoveCollectionDownloadsResult> => {
    const preview = previewCollectionOfflineRemoval(collectionId, songs);
    const { removableRecordingIds, keptSharedRecordingIds, totalOfflineCount } = preview;
    const confirmed = confirmedAllRecordingIds ? new Set(confirmedAllRecordingIds) : null;
    const toRemove = confirmed
      ? [...removableRecordingIds, ...keptSharedRecordingIds].filter((id) => confirmed.has(id))
      : removableRecordingIds;
    const keptSharedCount = confirmed
      ? keptSharedRecordingIds.filter((id) => !confirmed.has(id)).length
      : keptSharedRecordingIds.length;

    let removedCount = 0;
    let failedCount = 0;

    for (const recId of toRemove) {
      try {
        await useMusicStore.getState().removeOffline(recId, { skipQuotaRefresh: true });
        removedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    await useMusicStore.getState().refreshStorageQuota().catch(() => undefined);

    if (failedCount === 0) {
      for (const alias of aliases) {
        batches.delete(alias);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(prefix + alias);
          }
        } catch {
          /* Ignore storage removal errors. */
        }
      }
    } else {
      const latestStore = useMusicStore.getState();
      for (const alias of aliases) {
        const current = getBatch(alias);
        if (!current) continue;
        const nextStates: Record<string, DownloadState> = {};
        for (const [key, state] of Object.entries(current.states || {})) {
          if (state !== 'saved') {
            nextStates[key] = state;
            continue;
          }
          const recIds = resolveRefKeyToRecordingIds(
            key,
            latestStore.recordings,
            latestStore.entityAliases,
            latestStore.offlineIndex,
          );
          if (recIds.some((id) => Boolean(latestStore.offlineIndex[id]))) {
            nextStates[key] = 'saved';
          }
        }
        if (Object.keys(nextStates).length === 0) {
          batches.delete(alias);
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.removeItem(prefix + alias);
            }
          } catch {
            /* Ignore storage removal errors. */
          }
        } else {
          const nextCreatedKeys = Array.isArray(current.createdByBatchKeys)
            ? current.createdByBatchKeys.filter((k) => Boolean(nextStates[k]))
            : current.createdByBatchKeys;
          const nextCreatedRecs = Array.isArray(current.createdByBatchRecordingIds)
            ? current.createdByBatchRecordingIds.filter((rid) => Boolean(latestStore.offlineIndex[rid]))
            : current.createdByBatchRecordingIds;
          const nextPreexistingRecs = Array.isArray(current.preexistingRecordingIds)
            ? current.preexistingRecordingIds.filter((rid) => Boolean(latestStore.offlineIndex[rid]))
            : current.preexistingRecordingIds;
          const updated: Batch = {
            ...current,
            active: false,
            states: nextStates,
            ...(nextCreatedKeys !== undefined ? { createdByBatchKeys: nextCreatedKeys } : {}),
            ...(nextCreatedRecs !== undefined ? { createdByBatchRecordingIds: nextCreatedRecs } : {}),
            ...(nextPreexistingRecs !== undefined ? { preexistingRecordingIds: nextPreexistingRecs } : {}),
          };
          batches.set(alias, updated);
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(prefix + alias, JSON.stringify(updated));
            }
          } catch {
            /* Ignore storage write errors. */
          }
        }
      }
    }

    for (const listener of listeners) listener();

    return {
      removedCount,
      keptSharedCount,
      failedCount,
      totalOfflineBefore: totalOfflineCount,
    };
  })();

  for (const alias of aliases) {
    inflightCollectionRemovals.set(alias, runPromise);
  }
  void runPromise.finally(() => {
    for (const alias of aliases) {
      if (inflightCollectionRemovals.get(alias) === runPromise) {
        inflightCollectionRemovals.delete(alias);
      }
    }
  });

  return runPromise;
}
