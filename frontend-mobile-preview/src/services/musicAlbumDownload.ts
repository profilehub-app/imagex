import { useSyncExternalStore } from 'react';
import type { AlbumDetail, Song } from '../types/musicCatalog';
import { refKey } from '../types/musicCatalog';
import type { MusicRecording, MusicReleaseEdition, QualityProfile } from '../types/musicLab';
import { useMusicStore } from '../store/useMusicStore';
import { useContentSafetyStore } from '../store/useContentSafetyStore';
import { findLocalRecordingIdForSong, saveDiscoveredSongOffline } from './musicActions';
import { getCatalogAlbum, MusicCatalogApiError } from './musicCatalogApi';
import { saveSharedAlbum } from './musicApi';
import { getCoverBlob, saveCoverAndLinkReleaseOffline } from './musicOfflineDb';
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
  return ref.provider === 'device' ? ref.id : `catalog:${ref.provider}:${ref.id}`;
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

function toRecording(song: Song, recordingId: string): MusicRecording {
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

async function persistAlbum(detail: AlbumDetail, signal?: AbortSignal): Promise<MusicReleaseEdition | undefined> {
  const id = albumDownloadId(detail.album.ref);
  const store = useMusicStore.getState();
  if (detail.album.ref.provider === 'device') return store.releases[id];
  const used = new Set<string>();
  const tracks = detail.tracks.items.map(({ song, disc_number, track_number }, index) => {
    const disc = disc_number || 1;
    let number = track_number || index + 1;
    while (used.has(`${disc}:${number}`)) number++;
    used.add(`${disc}:${number}`);
    const recordingId = songRecordingId(song);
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
  const shared = await saveSharedAlbum(edition, signal);
  if (shared.release_id !== id || !shared.tracks.length) throw new Error('album_manifest_incomplete');
  signal?.throwIfAborted();
  await store.upsertReleaseLocal(shared);
  return shared;
}

export async function saveAlbumMetadata(detail: AlbumDetail): Promise<void> {
  await persistAlbum(await completeAlbum(detail));
}

async function cacheCover(path: string | null | undefined, id: string, signal: AbortSignal): Promise<string | null> {
  const key = `catalog-cover:${id}`;
  if (await getCoverBlob(key)) return key;
  if (!path || !path.startsWith('/api/music/') || path.startsWith('//')) return null;
  const response = await fetch(path, { cache: 'no-store', signal, redirect: 'error' });
  if (response.status !== 200) return null;
  const cover = await response.blob();
  if (!cover.size || !/^image\/(jpeg|png|webp|avif)$/.test(cover.type)) return null;
  const url = URL.createObjectURL(cover);
  try {
    const probe = new Image();
    probe.src = url;
    await probe.decode();
    signal.throwIfAborted();
    await saveCoverAndLinkReleaseOffline(id, { cover_key: key, blob: cover, mime_type: cover.type, width: probe.naturalWidth, height: probe.naturalHeight });
  } finally {
    URL.revokeObjectURL(url);
  }
  return key;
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
