import { useSyncExternalStore } from 'react';
import type { AlbumDetail, Song } from '../types/musicCatalog';
import { refKey } from '../types/musicCatalog';
import type { MusicRecording, MusicReleaseEdition, QualityProfile } from '../types/musicLab';
import { useMusicStore } from '../store/useMusicStore';
import { useContentSafetyStore } from '../store/useContentSafetyStore';
import { findLocalRecordingIdForSong, saveDiscoveredSongOffline } from './musicActions';
import { getCatalogAlbum, MusicCatalogApiError } from './musicCatalogApi';
import { saveSharedAlbum } from './musicApi';
import { cacheRemoteCoverBlob } from './musicCoverBlobCache';
import { getCoverBlob } from './musicOfflineDb';
import { registerMusicSafetyCleanup } from './musicSafetySession';

type DownloadState = 'queued' | 'downloading' | 'saved' | 'failed' | 'cancelled';
type ErrorCode = 'failed' | 'quota' | 'denied' | 'busy';
interface Batch {
  active: boolean;
  states: Record<string, DownloadState>;
  error?: ErrorCode;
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
      const states = Object.fromEntries(Object.entries(saved.states).map(([key, state]) =>
        [key, state === 'queued' || state === 'downloading' ? 'cancelled' : state]));
      batches.set(id, { ...saved, states, active: false });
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

export function songRecordingId(song: Song) {
  if (song.ref.provider === 'device') return song.ref.id;
  const { recordings, entityAliases } = useMusicStore.getState();
  return findLocalRecordingIdForSong(song, recordings, entityAliases) || `rec:${song.ref.provider}:${song.ref.id}`;
}

function toRecording(song: Song, recordingId: string, coverUrl?: string | null): MusicRecording {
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
    source_ref: { provider: song.ref.provider, external_id: song.ref.id, source_url: null },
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
  if (active.has(id) || useContentSafetyStore.getState().enabled) return;
  const run = async () => {
    if (active.has(id) || useContentSafetyStore.getState().enabled) return;
    const controller = new AbortController();
    active.set(id, controller);
    const cleanUp = registerMusicSafetyCleanup(() => controller.abort());
    const batch: Batch = { active: true, states: { ...getBatch(id)?.states } };
    const notify = () => publish(id, { ...batch, states: { ...batch.states } });
    const stateForError = (error: unknown): ErrorCode => {
      if (error instanceof DOMException && error.name === 'QuotaExceededError') return 'quota';
      if (error instanceof MusicCatalogApiError && [401, 403].includes(error.status)) return 'denied';
      return 'failed';
    };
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
          if (!controller.signal.aborted) batch.error = stateForError(error);
          store().setOfflineJobState(recordingId, 'error', { errorCode: batch.error || 'cancelled', retryable: true });
          if (batch.error && batch.error !== 'failed') controller.abort();
        }
        notify();
      }
    } catch (error) {
      if (!controller.signal.aborted) batch.error = stateForError(error);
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
  if (navigator.locks) {
    await navigator.locks.request('imagex-music-collection-download', { ifAvailable: true }, async lock => {
      if (lock) await run();
      else if (!active.has(id)) publish(id, { ...getBatch(id), states: getBatch(id)?.states || {}, active: false, error: 'busy' });
    });
  } else if (active.size === 0) {
    await run();
  } else {
    publish(id, { ...getBatch(id), states: getBatch(id)?.states || {}, active: false, error: 'busy' });
  }
}
