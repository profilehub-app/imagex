/**
 * Global Background Playlist Sync Manager (SWR + Cooldown + Concurrency=1 + In-Flight Dedup).
 *
 * Designed for fast multi-playlist navigation without request storms:
 * - Decoupled from React component mount/unmount lifecycles.
 * - Auto-sync debounces 2s on playlist entry (passing through a playlist quickly cancels cleanly).
 * - Enforces a 15-minute cooldown per playlist so revisiting recently synced lists costs 0 network calls.
 * - Processes at most 1 sync job at a time globally (concurrency = 1 queue).
 * - Deduplicates concurrent/queued requests for the same `playlistId` (returns same Promise).
 * - Strictly respects Safe Mode, Manual Offline Mode, and `navigator.onLine`.
 * - Updates the playlist atomically in place (preserving `playlist_id` and active audio playback).
 */

import type { ImportLinkRecord } from '../types/musicHub';
import type { MusicRecording } from '../types/musicLab';
import { syncMusicImportSourceApi, type MusicImportSyncResponse } from './musicApi';
import { useMusicStore } from '../store/useMusicStore';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../store/useContentSafetyStore';

export const DEFAULT_SYNC_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_AUTO_SYNC_DEBOUNCE_MS = 2_000; // 2 seconds

export interface PlaylistSyncOutcome {
  playlistId: string;
  status: 'synced' | 'skipped_cooldown' | 'skipped_disabled' | 'skipped_offline' | 'skipped_unlinked' | 'error';
  totalTracks?: number;
  newlyResolved?: number;
  error?: string;
}

export interface PlaylistSyncUiState {
  syncingPlaylistIds: ReadonlySet<string>;
  queuedPlaylistIds: ReadonlySet<string>;
  lastErrorByPlaylist: Readonly<Record<string, string>>;
}

export function normalizeImportSourceKey(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('spotify.com')) {
      const segs = parsed.pathname.split('/').filter(Boolean);
      while (segs.length && (segs[0].startsWith('intl-') || segs[0] === 'embed')) {
        segs.shift();
      }
      if (segs.length >= 2 && (segs[0] === 'playlist' || segs[0] === 'album')) {
        return `spotify:${segs[0]}:${segs[1]}`;
      }
    }
    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      const listId = parsed.searchParams.get('list');
      if (listId) return `youtube_music:playlist:${listId}`;
    }
    return `${host}${parsed.pathname}`.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export interface PlaylistSyncCoordinatorDeps {
  cooldownMs?: number;
  debounceMs?: number;
  now?: () => number;
  isSafeModeLocked: () => boolean;
  isOffline: () => boolean;
  isAutoSyncEnabled: () => boolean;
  getImportLinkForPlaylist: (playlistId: string) => ImportLinkRecord | null;
  fetchRemoteSnapshot: (sourceUrl: string) => Promise<MusicImportSyncResponse>;
  applySnapshot: (playlistId: string, link: ImportLinkRecord, snapshot: MusicImportSyncResponse) => Promise<void>;
}

interface QueueTask {
  playlistId: string;
  force: boolean;
  resolve: (outcome: PlaylistSyncOutcome) => void;
}

export function createPlaylistSyncCoordinator(deps: PlaylistSyncCoordinatorDeps) {
  const cooldownMs = deps.cooldownMs ?? DEFAULT_SYNC_COOLDOWN_MS;
  const debounceMs = deps.debounceMs ?? DEFAULT_AUTO_SYNC_DEBOUNCE_MS;
  const nowFn = deps.now ?? (() => Date.now());

  const inflight = new Map<string, Promise<PlaylistSyncOutcome>>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue: QueueTask[] = [];
  const syncingIds = new Set<string>();
  const queuedIds = new Set<string>();
  const lastErrorByPlaylist: Record<string, string> = {};
  const listeners = new Set<(state: PlaylistSyncUiState) => void>();

  let running = false;

  const emit = () => {
    const snap: PlaylistSyncUiState = {
      syncingPlaylistIds: new Set(syncingIds),
      queuedPlaylistIds: new Set(queuedIds),
      lastErrorByPlaylist: { ...lastErrorByPlaylist },
    };
    for (const fn of listeners) {
      fn(snap);
    }
  };

  const getState = (): PlaylistSyncUiState => ({
    syncingPlaylistIds: new Set(syncingIds),
    queuedPlaylistIds: new Set(queuedIds),
    lastErrorByPlaylist: { ...lastErrorByPlaylist },
  });

  const subscribe = (listener: (state: PlaylistSyncUiState) => void): (() => void) => {
    listeners.add(listener);
    listener(getState());
    return () => {
      listeners.delete(listener);
    };
  };

  const evaluateGuards = (playlistId: string, force: boolean): { link: ImportLinkRecord | null; skip: PlaylistSyncOutcome | null } => {
    if (deps.isSafeModeLocked() || deps.isOffline()) {
      return { link: null, skip: { playlistId, status: 'skipped_offline' } };
    }
    if (!force && !deps.isAutoSyncEnabled()) {
      return { link: null, skip: { playlistId, status: 'skipped_disabled' } };
    }
    const link = deps.getImportLinkForPlaylist(playlistId);
    if (!link || !link.source_url) {
      return { link: null, skip: { playlistId, status: 'skipped_unlinked' } };
    }
    if (!force && nowFn() - (link.updated_at || 0) < cooldownMs) {
      return { link, skip: { playlistId, status: 'skipped_cooldown' } };
    }
    return { link, skip: null };
  };

  const pumpQueue = async () => {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const task = queue.shift()!;
        queuedIds.delete(task.playlistId);

        const { link, skip } = evaluateGuards(task.playlistId, task.force);
        if (skip || !link) {
          inflight.delete(task.playlistId);
          emit();
          task.resolve(skip || { playlistId: task.playlistId, status: 'skipped_unlinked' });
          continue;
        }

        syncingIds.add(task.playlistId);
        delete lastErrorByPlaylist[task.playlistId];
        emit();

        let outcome: PlaylistSyncOutcome;
        try {
          const snapshot = await deps.fetchRemoteSnapshot(link.source_url);
          if (deps.isSafeModeLocked()) {
            outcome = { playlistId: task.playlistId, status: 'skipped_offline' };
          } else {
            await deps.applySnapshot(task.playlistId, link, snapshot);
            outcome = {
              playlistId: task.playlistId,
              status: 'synced',
              totalTracks: snapshot.items.length,
              newlyResolved: snapshot.newly_resolved,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'sync_failed';
          lastErrorByPlaylist[task.playlistId] = msg;
          outcome = { playlistId: task.playlistId, status: 'error', error: msg };
        } finally {
          syncingIds.delete(task.playlistId);
          inflight.delete(task.playlistId);
          emit();
        }
        task.resolve(outcome);
      }
    } finally {
      running = false;
    }
  };

  const syncNow = (playlistId: string, opts?: { force?: boolean }): Promise<PlaylistSyncOutcome> => {
    const force = opts?.force !== false;
    cancelScheduledAutoSync(playlistId);

    // Deduplicate in-flight or already queued sync for this exact playlist
    const existing = inflight.get(playlistId);
    if (existing) {
      return existing;
    }

    const { skip } = evaluateGuards(playlistId, force);
    if (skip) {
      return Promise.resolve(skip);
    }

    const promise = new Promise<PlaylistSyncOutcome>((resolve) => {
      queuedIds.add(playlistId);
      queue.push({ playlistId, force, resolve });
      emit();
      void pumpQueue();
    });
    inflight.set(playlistId, promise);
    return promise;
  };

  const scheduleAutoSync = (playlistId: string): void => {
    if (!playlistId) return;
    if (inflight.has(playlistId)) return;
    const { skip } = evaluateGuards(playlistId, false);
    if (skip) return;

    cancelScheduledAutoSync(playlistId);
    const timer = setTimeout(() => {
      debounceTimers.delete(playlistId);
      void syncNow(playlistId, { force: false });
    }, debounceMs);
    debounceTimers.set(playlistId, timer);
  };

  const cancelScheduledAutoSync = (playlistId: string): void => {
    const t = debounceTimers.get(playlistId);
    if (t !== undefined) {
      clearTimeout(t);
      debounceTimers.delete(playlistId);
    }
  };

  const resetAll = (): void => {
    for (const t of debounceTimers.values()) clearTimeout(t);
    debounceTimers.clear();
    while (queue.length > 0) {
      const task = queue.shift()!;
      queuedIds.delete(task.playlistId);
      inflight.delete(task.playlistId);
      task.resolve({ playlistId: task.playlistId, status: 'skipped_offline' });
    }
    emit();
  };

  return {
    syncNow,
    scheduleAutoSync,
    cancelScheduledAutoSync,
    resetAll,
    getState,
    subscribe,
  };
}

export function buildRecordingsFromSyncSnapshot(
  playlistId: string,
  snapshot: MusicImportSyncResponse,
): {
  recordingsToUpsert: MusicRecording[];
  orderedRefs: Array<{ recording_id: string; release_id: string | null }>;
} {
  const sorted = [...snapshot.items].sort((a, b) => a.position - b.position);
  const recordingsToUpsert: MusicRecording[] = [];
  const orderedRefs: Array<{ recording_id: string; release_id: string | null }> = [];

  for (const entry of sorted) {
    if (entry.kind === 'unavailable') continue;
    const selected = entry.selected_ref;
    const recId = selected
      ? selected.provider === 'device'
        ? selected.id
        : `rec:${selected.provider}:${selected.id}`
      : `rec:import:${playlistId}:${entry.position}`;
    const metaCover =
      typeof entry.metadata.cover_url === 'string' && entry.metadata.cover_url
        ? entry.metadata.cover_url
        : null;
    recordingsToUpsert.push({
      recording_id: recId,
      track_id: null,
      title: String(entry.metadata.title || recId),
      version_tag: (entry.metadata.version_tag as string | null) ?? null,
      recording_type: 'unknown',
      track_artists: Array.isArray(entry.metadata.artists) ? entry.metadata.artists : [],
      featuring_artists: [],
      duration_ms: typeof entry.metadata.duration_ms === 'number' ? entry.metadata.duration_ms : null,
      recording_year: null,
      isrc: null,
      source_ref:
        selected?.provider === 'youtube_music'
          ? { provider: 'youtube', external_id: selected.id, source_url: null }
          : null,
      cover_url: metaCover,
      manual_override_fields: [],
    });
    orderedRefs.push({ recording_id: recId, release_id: null });
  }

  return { recordingsToUpsert, orderedRefs };
}

export const musicPlaylistSync = createPlaylistSyncCoordinator({
  isSafeModeLocked: () => selectIsMusicLockedBySafeMode(useContentSafetyStore.getState()),
  isOffline: () =>
    useMusicPreferencesStore.getState().offlineModeManual ||
    (typeof navigator !== 'undefined' && navigator.onLine === false),
  isAutoSyncEnabled: () => useMusicPreferencesStore.getState().autoSyncImportedPlaylists !== false,
  getImportLinkForPlaylist: (playlistId) =>
    useMusicStore.getState().importLinks.find((l) => l.playlist_id === playlistId) || null,
  fetchRemoteSnapshot: (sourceUrl) => syncMusicImportSourceApi(sourceUrl),
  applySnapshot: async (playlistId, link, snapshot) => {
    const store = useMusicStore.getState();
    const { recordingsToUpsert, orderedRefs } = buildRecordingsFromSyncSnapshot(playlistId, snapshot);
    const fallbackCover =
      snapshot.cover_url ||
      recordingsToUpsert.find((r) => Boolean(r.cover_url))?.cover_url ||
      null;

    await store.replacePlaylistSnapshot(playlistId, {
      name: snapshot.title || undefined,
      description: snapshot.description ?? undefined,
      cover_url: fallbackCover,
      recordingsToUpsert,
      orderedRefs,
    });
    await store.upsertImportLinkLocal({
      ...link,
      state: snapshot.enumeration_complete ? 'completed' : 'partial',
      updated_at: snapshot.synced_at || Date.now(),
    });
  },
});

if (typeof window !== 'undefined') {
  useContentSafetyStore.subscribe((state) => {
    if (selectIsMusicLockedBySafeMode(state)) {
      musicPlaylistSync.resetAll();
    }
  });
}
