/**
 * Cross-device Music Library Sync Service (Frente B).
 *
 * - Persists offline-safe outbox in `localStorage` (`imagex_music_library_sync_outbox_v1`)
 *   deduplicated by `${entity_type}:${entity_id}` (last-write-wins).
 * - Persists sync cursor `lastRevision` in `localStorage` (`imagex_music_library_sync_rev_v1`).
 * - Strictly sanitizes outgoing payloads: NEVER sends `cover_blob_key`, `offline_blob_key`,
 *   `offline_byte_size`, `offline_saved_at`, `blob_key`, or `blob:`/`data:`/`idb-cover:` URLs.
 * - Automatically bundles matching `recording` records whenever a `playlist` or `liked_track`
 *   is enqueued so remote devices can immediately render and stream tracks online.
 * - Safe first-boot bootstrap (`lastRevision === 0`): pulls server state first, applies it
 *   locally without overwriting local `cover_blob_key` or `offlineIndex`, then pushes only
 *   local entities missing from the server (respecting server `deleted: true` tombstones).
 * - Reacts to boot (`start()`), `imagex:music-library-changed` SSE event (200ms debounce),
 *   `window` `online`, and `document` `visibilitychange`.
 * - Registered in `registerMusicSafetyCleanup` for immediate Safe Mode teardown.
 */

import type {
  LikedTrackRecord,
  MusicRecording,
  MusicUserPlaylist,
} from '../types/musicLab';
import type {
  PinnedItemRecord,
  PlaylistFolderRecord,
  SavedAlbumRecord,
  SavedArtistRecord,
} from '../types/musicHub';
import { getOrCreateMusicDeviceId } from './musicDeviceHandoff';
import { registerMusicSafetyCleanup } from './musicSafetySession';

export const OUTBOX_STORAGE_KEY = 'imagex_music_library_sync_outbox_v1';
export const REVISION_STORAGE_KEY = 'imagex_music_library_sync_rev_v1';
export const CONFLICTS_STORAGE_KEY = 'imagex_music_library_sync_conflicts_v1';
export const OUTBOX_FLUSH_DEBOUNCE_MS = 300;
export const MAX_MUTATIONS_PER_PUSH = 250;
export const MAX_ENTITY_ID_LEN = 240;
export const SSE_PULL_DEBOUNCE_MS = 200;

export type SyncEntityType =
  | 'recording'
  | 'playlist'
  | 'liked_track'
  | 'saved_album'
  | 'saved_artist'
  | 'playlist_folder'
  | 'pinned_item';

export const VALID_SYNC_ENTITY_TYPES: ReadonlySet<SyncEntityType> = new Set<SyncEntityType>([
  'recording',
  'playlist',
  'liked_track',
  'saved_album',
  'saved_artist',
  'playlist_folder',
  'pinned_item',
]);

export interface SyncEntityRecord {
  entity_type: SyncEntityType;
  entity_id: string;
  payload: Record<string, unknown> | null;
  deleted: boolean;
  revision: number;
  updated_by?: string | null;
  updated_at?: number;
}

export interface SyncMutation {
  completion_id?: string;
  completionConflict?: boolean;
  entity_type: SyncEntityType;
  entity_id: string;
  payload: Record<string, unknown> | null;
  deleted: boolean;
  base_revision?: number;
}

export interface SyncConflictRecord {
  conflict_id: string;
  entity_type: SyncEntityType;
  entity_id: string;
  server_revision: number;
  base_revision: number;
  server_payload: Record<string, unknown> | null;
  server_deleted: boolean;
  client_payload: Record<string, unknown> | null;
  client_deleted: boolean;
  client_device_id: string | null;
  reason: string;
  created_at: number;
}

export interface SyncPullResponse {
  revision: number;
  full?: boolean;
  entities: SyncEntityRecord[];
}

export interface SyncPushResponse {
  completion_acks?: string[];
  completion_rebase?: Record<string, number>;
  revision: number;
  applied: number;
  merged_keys?: string[];
  conflict_keys?: string[];
  conflicts?: SyncConflictRecord[];
  entities: SyncEntityRecord[];
}

export interface MusicLibrarySyncStoreBridge {
  getState: () => {
    hydrated?: boolean;
    hydrating?: boolean;
    recordings: Record<string, MusicRecording>;
    likedTracks: Record<string, LikedTrackRecord>;
    playlists: MusicUserPlaylist[];
    savedAlbums: Record<string, SavedAlbumRecord>;
    savedArtists: Record<string, SavedArtistRecord>;
    playlistFolders: PlaylistFolderRecord[];
    pinnedItems: PinnedItemRecord[];
    hydrateOfflineLibrary?: () => Promise<void>;
    applySyncedLibraryEntities: (entities: SyncEntityRecord[]) => Promise<void>;
    acknowledgeCompletion?: (id: string, mutationId: string) => Promise<void>;
  };
  subscribe?: (listener: (state: { hydrated?: boolean }) => void) => () => void;
}

const FORBIDDEN_KEYS = new Set([
  'completionPending',
  'binding_id',
  'cover_blob_key',
  'offline_blob_key',
  'offline_byte_size',
  'offline_saved_at',
  'blob_key',
  'offline_index',
  'audio_blobs',
  'cover_blobs',
]);

export function sanitizeShareableUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 2000) return null;
  if (cleaned.startsWith('/api/music/')) return cleaned;
  if (/^https:\/\/\S+$/i.test(cleaned)) return cleaned;
  return null;
}

function stripForbiddenDeep(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenDeep(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (k === 'cover_url') {
        out[k] = sanitizeShareableUrl(v);
        continue;
      }
      if (k === 'art') {
        if (v && typeof v === 'object') {
          const artObj = v as Record<string, unknown>;
          const safePath = sanitizeShareableUrl(artObj.path);
          if (safePath) {
            const cleanArt = stripForbiddenDeep(artObj) as Record<string, unknown>;
            cleanArt.path = safePath;
            out[k] = cleanArt;
          } else {
            out[k] = null;
          }
        } else {
          out[k] = null;
        }
        continue;
      }
      out[k] = stripForbiddenDeep(v);
    }
    return out;
  }
  return value;
}

export function sanitizeSyncPayload(
  entityType: SyncEntityType,
  payload: unknown,
): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const cleaned = stripForbiddenDeep(payload) as Record<string, unknown>;
  if (entityType === 'recording' && 'cover_url' in cleaned) {
    cleaned.cover_url = sanitizeShareableUrl(cleaned.cover_url);
  }
  if (entityType === 'playlist') {
    if ('cover_url' in cleaned) {
      cleaned.cover_url = sanitizeShareableUrl(cleaned.cover_url);
    }
    if (!('folder_id' in cleaned)) {
      cleaned.folder_id = null;
    }
  }
  return cleaned;
}

export function makeEntityKey(entityType: SyncEntityType, entityId: string): string {
  return `${entityType}:${entityId}`;
}

export class MusicLibrarySyncService {
  private storeBridge: MusicLibrarySyncStoreBridge | null = null;
  private running = false;
  private inFlightAbort: AbortController | null = null;
  private flushTimer: number | null = null;
  private ssePullTimer: number | null = null;
  private safetyUnregister: (() => void) | null = null;
  private listenersBound = false;
  private syncing = false;
  private syncQueued = false;
  private outboxSeq = 0;
  private outboxKeySeq = new Map<string, number>();
  private cachedDeviceId: string | null = null;

  public bindStore(bridge: MusicLibrarySyncStoreBridge): void {
    this.storeBridge = bridge;
  }

  public getDeviceId(): string {
    if (!this.cachedDeviceId) {
      this.cachedDeviceId = getOrCreateMusicDeviceId();
    }
    return this.cachedDeviceId;
  }

  public getLastRevision(): number {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(REVISION_STORAGE_KEY);
        if (raw !== null) {
          const parsed = Number.parseInt(raw, 10);
          if (Number.isFinite(parsed) && parsed >= 0) return parsed;
        }
      }
    } catch {
      // Storage unavailable
    }
    return 0;
  }

  public setLastRevision(revision: number): void {
    if (!Number.isFinite(revision) || revision < 0) return;
    const rev = Math.floor(revision);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(REVISION_STORAGE_KEY, String(rev));
      }
    } catch {
      // Storage unavailable
    }
  }

  public readOutbox(): SyncMutation[] {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const deduped = new Map<string, SyncMutation>();
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const et = item.entity_type as SyncEntityType;
          const eid = typeof item.entity_id === 'string' ? item.entity_id.trim() : '';
          if (!VALID_SYNC_ENTITY_TYPES.has(et) || !eid || eid.length > MAX_ENTITY_ID_LEN) continue;
          const deleted = Boolean(item.deleted);
          const payload = deleted ? null : sanitizeSyncPayload(et, item.payload);
          if (!deleted && !payload) continue;
          const baseRev =
            typeof item.base_revision === 'number' && Number.isFinite(item.base_revision) && item.base_revision >= 0
              ? Math.floor(item.base_revision)
              : undefined;
          deduped.set(makeEntityKey(et, eid), {
            ...(item.completion_id && item.completionConflict === true && { completionConflict: true }),
            ...(et === 'playlist' && typeof item.completion_id === 'string' && { completion_id: item.completion_id }),
            entity_type: et,
            entity_id: eid,
            payload,
            deleted,
            ...(baseRev !== undefined ? { base_revision: baseRev } : {}),
          });
        }
        return Array.from(deduped.values());
      }
    } catch {
      // Corrupt or unavailable storage
    }
    return [];
  }

  private writeOutbox(mutations: SyncMutation[]): void {
    try {
      if (typeof localStorage !== 'undefined') {
        if (mutations.length === 0) {
          localStorage.removeItem(OUTBOX_STORAGE_KEY);
        } else {
          localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(mutations));
        }
      }
    } catch {
      // Storage unavailable / quota exceeded
    }
  }

  private upsertOutboxMutation(mutation: SyncMutation): void {
    const key = makeEntityKey(mutation.entity_type, mutation.entity_id);
    const current = this.readOutbox();
    const map = new Map<string, SyncMutation>();
    for (const item of current) {
      map.set(makeEntityKey(item.entity_type, item.entity_id), item);
    }
    const prevPending = map.get(key);
    const capturedBaseRev =
      typeof mutation.base_revision === 'number'
        ? mutation.base_revision
        : prevPending && typeof prevPending.base_revision === 'number'
          ? prevPending.base_revision
          : this.getLastRevision();
    map.delete(key);
    map.set(key, {
      ...mutation,
      base_revision: capturedBaseRev,
    });
    this.outboxSeq += 1;
    this.outboxKeySeq.set(key, this.outboxSeq);
    this.writeOutbox(Array.from(map.values()));
  }

  private bundleRecordingIfPresent(recordingId: string | null | undefined): void {
    if (!recordingId || !this.storeBridge) return;
    const rec = this.storeBridge.getState().recordings?.[recordingId];
    if (!rec) return;
    const sanitized = sanitizeSyncPayload('recording', rec);
    if (!sanitized) return;
    this.upsertOutboxMutation({
      entity_type: 'recording',
      entity_id: rec.recording_id,
      payload: sanitized,
      deleted: false,
    });
  }

  public enqueueMutation(
    entityType: SyncEntityType,
    entityId: string,
    payload: unknown | null,
    deleted = false,
  ): void {
    if (!VALID_SYNC_ENTITY_TYPES.has(entityType)) return;
    const cleanId = (entityId || '').trim();
    if (!cleanId || cleanId.length > MAX_ENTITY_ID_LEN) return;

    if (deleted) {
      this.upsertOutboxMutation({
        entity_type: entityType,
        entity_id: cleanId,
        payload: null,
        deleted: true,
      });
      this.scheduleFlush();
      return;
    }

    const sanitized = sanitizeSyncPayload(entityType, payload);
    if (!sanitized) return;
    const completion = entityType === 'playlist' ? (payload as MusicUserPlaylist)?.completionPending : undefined;

    // Guarantee playback on remote devices by bundling matching recordings
    if (entityType === 'liked_track') {
      const recId =
        typeof sanitized.recording_id === 'string' && sanitized.recording_id
          ? sanitized.recording_id
          : cleanId;
      this.bundleRecordingIfPresent(recId);
    } else if (entityType === 'playlist' && Array.isArray(sanitized.entries)) {
      const seenRecIds = new Set<string>();
      for (const entry of sanitized.entries) {
        if (entry && typeof entry === 'object') {
          const recId = (entry as Record<string, unknown>).recording_id;
          if (typeof recId === 'string' && recId && !seenRecIds.has(recId) &&
              (!completion || completion.recordingIds.includes(recId))) {
            seenRecIds.add(recId);
            this.bundleRecordingIfPresent(recId);
          }
        }
      }
    }

    this.upsertOutboxMutation({
      entity_type: entityType,
      entity_id: cleanId,
      payload: sanitized,
      deleted: false,
      ...(completion && { completion_id: completion.mutationId, base_revision: completion.baseRevision }),
    });
    this.scheduleFlush();
  }

  public enqueueUpsert(entityType: SyncEntityType, entityId: string, payload: unknown): void {
    this.enqueueMutation(entityType, entityId, payload, false);
  }

  public enqueueDelete(entityType: SyncEntityType, entityId: string): void {
    this.enqueueMutation(entityType, entityId, null, true);
  }

  private isOnline(): boolean {
    if (typeof navigator === 'undefined') return true;
    return navigator.onLine !== false;
  }

  private scheduleFlush(): void {
    if (!this.running || !this.isOnline() || typeof window === 'undefined') return;
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
    }
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.syncNow();
    }, OUTBOX_FLUSH_DEBOUNCE_MS);
  }

  private handleLibraryChangedEvent = (ev: Event): void => {
    if (!this.running || typeof window === 'undefined') return;
    const detail = (ev as CustomEvent)?.detail as Record<string, unknown> | undefined;
    if (
      detail &&
      typeof detail.source_device_id === 'string' &&
      detail.source_device_id === this.getDeviceId() &&
      typeof detail.revision === 'number' &&
      detail.revision <= this.getLastRevision()
    ) {
      return;
    }
    if (this.ssePullTimer !== null) {
      window.clearTimeout(this.ssePullTimer);
    }
    this.ssePullTimer = window.setTimeout(() => {
      this.ssePullTimer = null;
      void this.syncNow();
    }, SSE_PULL_DEBOUNCE_MS);
  };

  private handleOnlineEvent = (): void => {
    if (!this.running) return;
    void this.syncNow();
  };

  private handleVisibilityChange = (): void => {
    if (!this.running) return;
    if (typeof document !== 'undefined' && !document.hidden) {
      void this.syncNow();
    }
  };

  public start(): void {
    if (this.running || typeof window === 'undefined') return;
    this.running = true;

    if (!this.safetyUnregister) {
      this.safetyUnregister = registerMusicSafetyCleanup(() => this.stopForSafeMode());
    }

    if (!this.listenersBound) {
      this.listenersBound = true;
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('imagex:music-library-changed', this.handleLibraryChangedEvent);
        window.addEventListener('online', this.handleOnlineEvent);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', this.handleVisibilityChange);
      }
    }

    void this.syncNow();
  }

  public stop(): void {
    this.running = false;
    this.syncQueued = false;

    if (this.flushTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.ssePullTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.ssePullTimer);
      this.ssePullTimer = null;
    }
    if (this.inFlightAbort) {
      const ctrl = this.inFlightAbort;
      this.inFlightAbort = null;
      ctrl.abort();
    }
    if (this.listenersBound) {
      this.listenersBound = false;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('imagex:music-library-changed', this.handleLibraryChangedEvent);
        window.removeEventListener('online', this.handleOnlineEvent);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', this.handleVisibilityChange);
      }
    }
  }

  public stopForSafeMode(): void {
    this.stop();
  }

  private async ensureStoreHydrated(): Promise<void> {
    if (!this.storeBridge) return;
    const state = this.storeBridge.getState();
    if (state.hydrated !== false) return;
    if (typeof state.hydrateOfflineLibrary === 'function' && !state.hydrating) {
      try {
        await state.hydrateOfflineLibrary();
      } catch {
        // Proceed best-effort
      }
      return;
    }
    if (typeof this.storeBridge.subscribe === 'function') {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          unsub();
          resolve();
        };
        const unsub = this.storeBridge!.subscribe!((next) => {
          if (next.hydrated !== false) finish();
        });
        if (this.storeBridge!.getState().hydrated !== false) {
          finish();
          return;
        }
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          window.setTimeout(finish, 3000);
        } else {
          finish();
        }
      });
    }
  }

  private collectLocalMissingMutations(
    serverEntities: readonly SyncEntityRecord[],
  ): SyncMutation[] {
    if (!this.storeBridge) return [];
    const serverKeys = new Set<string>();
    for (const ent of serverEntities) {
      serverKeys.add(makeEntityKey(ent.entity_type, ent.entity_id));
    }

    const state = this.storeBridge.getState();
    const mutations: SyncMutation[] = [];
    const addedKeys = new Set<string>();

    const maybeAdd = (entityType: SyncEntityType, entityId: string, rawPayload: unknown) => {
      const key = makeEntityKey(entityType, entityId);
      if (serverKeys.has(key) || addedKeys.has(key)) return;
      const sanitized = sanitizeSyncPayload(entityType, rawPayload);
      if (!sanitized) return;
      addedKeys.add(key);
      mutations.push({
        entity_type: entityType,
        entity_id: entityId,
        payload: sanitized,
        deleted: false,
      });
    };

    // 1. Recordings first so playlists/liked_tracks always have playable metadata
    for (const rec of Object.values(state.recordings || {})) {
      if (rec?.recording_id) maybeAdd('recording', rec.recording_id, rec);
    }
    // 2. Playlist folders
    for (const folder of state.playlistFolders || []) {
      if (folder?.folder_id) maybeAdd('playlist_folder', folder.folder_id, folder);
    }
    // 3. Playlists
    for (const pl of state.playlists || []) {
      if (pl?.playlist_id) maybeAdd('playlist', pl.playlist_id, pl);
    }
    // 4. Liked tracks
    for (const liked of Object.values(state.likedTracks || {})) {
      if (liked?.recording_id) maybeAdd('liked_track', liked.recording_id, liked);
    }
    // 5. Saved albums
    for (const alb of Object.values(state.savedAlbums || {})) {
      if (alb?.album_key) maybeAdd('saved_album', alb.album_key, alb);
    }
    // 6. Saved artists
    for (const art of Object.values(state.savedArtists || {})) {
      if (art?.artist_key) maybeAdd('saved_artist', art.artist_key, art);
    }
    // 7. Pinned items
    for (const pin of state.pinnedItems || []) {
      if (pin?.pin_key) maybeAdd('pinned_item', pin.pin_key, pin);
    }

    return mutations;
  }

  public getConflicts(): SyncConflictRecord[] {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(CONFLICTS_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as SyncConflictRecord[]) : [];
      }
    } catch {
      // Storage unavailable
    }
    return [];
  }

  private recordConflicts(incoming: SyncConflictRecord[]): void {
    if (!incoming.length) return;
    const existing = this.getConflicts();
    const byId = new Map<string, SyncConflictRecord>();
    for (const c of existing) {
      if (c?.conflict_id) byId.set(c.conflict_id, c);
    }
    for (const c of incoming) {
      if (c?.conflict_id) byId.set(c.conflict_id, c);
    }
    const merged = Array.from(byId.values());
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CONFLICTS_STORAGE_KEY, JSON.stringify(merged));
      }
    } catch {
      // Storage unavailable
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('imagex:music-library-conflicts', { detail: merged }));
      } catch {
        // Ignore
      }
    }
  }

  private async pushChunkWithIsolation(
    chunk: SyncMutation[],
    baseRevision: number,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    revision: number;
    entities: SyncEntityRecord[];
    mergedKeys: string[];
    conflictKeys: string[];
    conflicts: SyncConflictRecord[];
    completionAcks?: string[];
    completionRebase?: Record<string, number>;
  }> {
    const res = await fetch('/api/music/library/sync', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        device_id: this.getDeviceId(),
        base_revision: baseRevision,
        mutations: chunk,
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as SyncPushResponse;
      return {
        ok: true,
        completionAcks: data.completion_acks ?? [],
        completionRebase: data.completion_rebase ?? {},
        revision: typeof data?.revision === 'number' ? data.revision : baseRevision,
        entities: Array.isArray(data?.entities) ? data.entities : [],
        mergedKeys: Array.isArray(data?.merged_keys) ? data.merged_keys : [],
        conflictKeys: Array.isArray(data?.conflict_keys) ? data.conflict_keys : [],
        conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [],
      };
    }
    // B-01: Never poison the entire outbox if a single malformed/oversized entity returns 413/422
    if ((res.status === 413 || res.status === 422) && chunk.length > 1) {
      const mid = Math.floor(chunk.length / 2);
      const left = await this.pushChunkWithIsolation(chunk.slice(0, mid), baseRevision, signal);
      if (!left.ok) return left;
      const right = await this.pushChunkWithIsolation(chunk.slice(mid), left.revision, signal);
      return {
        ok: right.ok,
        revision: right.revision,
        entities: [...left.entities, ...right.entities],
        mergedKeys: [...left.mergedKeys, ...right.mergedKeys],
        conflictKeys: [...left.conflictKeys, ...right.conflictKeys],
        conflicts: [...left.conflicts, ...right.conflicts],
        completionRebase: { ...left.completionRebase, ...right.completionRebase },
        completionAcks: [...(left.completionAcks ?? []), ...(right.completionAcks ?? [])],
      };
    }
    if ((res.status === 413 || res.status === 422) && chunk.length === 1) {
      // Drop the single permanently invalid mutation so remaining mutations can sync
      return { ok: true, revision: baseRevision, entities: [], mergedKeys: [], conflictKeys: [], conflicts: [] };
    }
    return { ok: false, revision: baseRevision, entities: [], mergedKeys: [], conflictKeys: [], conflicts: [] };
  }

  public async syncNow(): Promise<void> {
    if (!this.isOnline()) return;
    if (this.syncing) {
      this.syncQueued = true;
      return;
    }
    this.syncing = true;
    const ctrl = new AbortController();
    this.inFlightAbort = ctrl;

    try {
      // I-01: Always ensure store is hydrated before pull or bootstrap so hydrateOfflineLibrary cannot overwrite RAM
      if (this.storeBridge && !this.storeBridge.getState().hydrated) {
        await this.ensureStoreHydrated();
      }
      if (ctrl.signal.aborted) return;

      const lastRev = this.getLastRevision();
      if (lastRev === 0) {
        await this.runBootstrapSync(ctrl.signal);
      } else {
        await this.runPull(lastRev, ctrl.signal);
      }
      if (!ctrl.signal.aborted) {
        await this.flushOutbox(ctrl.signal);
      }
    } catch {
      // Network error or aborted; outbox stays persisted for retry
    } finally {
      if (this.inFlightAbort === ctrl) {
        this.inFlightAbort = null;
      }
      this.syncing = false;
      if (this.syncQueued && this.running && this.isOnline()) {
        this.syncQueued = false;
        void this.syncNow();
      }
    }
  }

  private async runBootstrapSync(signal: AbortSignal): Promise<void> {
    if (this.storeBridge && !this.storeBridge.getState().hydrated) {
      // I-01: Do not mark bootstrap complete while local IDB is not yet hydrated
      return;
    }
    if (signal.aborted) return;

    const pullRes = await fetch('/api/music/library/sync?since=0', {
      method: 'GET',
      credentials: 'same-origin',
      signal,
    });
    if (!pullRes.ok || signal.aborted) return;
    const pullData = (await pullRes.json()) as SyncPullResponse;
    const serverEntities = Array.isArray(pullData?.entities) ? pullData.entities : [];
    const serverRev = typeof pullData?.revision === 'number' ? pullData.revision : 0;

    // 1. Apply server state locally FIRST (preserving local cover_blob_key, pending outbox & never touching offlineIndex)
    const pendingKeys = new Set(
      this.readOutbox().map((m) => makeEntityKey(m.entity_type, m.entity_id)),
    );
    const toApply = serverEntities.filter(
      (e) => !pendingKeys.has(makeEntityKey(e.entity_type, e.entity_id)),
    );
    if (toApply.length > 0 && this.storeBridge) {
      await this.storeBridge.getState().applySyncedLibraryEntities(toApply);
    }
    if (signal.aborted) return;

    // 2. Push ONLY local entities not present on server (and not tombstoned as deleted: true) in chunks <= 250
    const missingLocal = this.collectLocalMissingMutations(serverEntities);
    if (missingLocal.length === 0) {
      this.setLastRevision(serverRev);
      return;
    }

    let currentRev = serverRev;
    for (let i = 0; i < missingLocal.length; i += MAX_MUTATIONS_PER_PUSH) {
      if (signal.aborted) return;
      const chunk = missingLocal.slice(i, i + MAX_MUTATIONS_PER_PUSH);
      const pushResult = await this.pushChunkWithIsolation(chunk, currentRev, signal);
      if (!pushResult.ok || signal.aborted) {
        // B-02: Do NOT advance lastRevision on partial/failed bootstrap so next sync retries cleanly
        return;
      }
      if (pushResult.conflicts.length > 0) {
        this.recordConflicts(pushResult.conflicts);
      }
      if (pushResult.entities.length > 0 && this.storeBridge) {
        const forceApplyKeys = new Set([
          ...pushResult.mergedKeys,
          ...pushResult.conflictKeys,
        ]);
        const remoteOnly = pushResult.entities.filter(
          (e) =>
            e.updated_by !== this.getDeviceId() ||
            forceApplyKeys.has(makeEntityKey(e.entity_type, e.entity_id)),
        );
        if (remoteOnly.length > 0) {
          await this.storeBridge.getState().applySyncedLibraryEntities(remoteOnly);
        }
      }
      currentRev = pushResult.revision;
    }

    // B-02: Only persist cursor once ALL bootstrap chunks succeeded
    this.setLastRevision(currentRev);
  }

  private async runPull(sinceRev: number, signal: AbortSignal): Promise<void> {
    const res = await fetch(`/api/music/library/sync?since=${encodeURIComponent(String(sinceRev))}`, {
      method: 'GET',
      credentials: 'same-origin',
      signal,
    });
    if (!res.ok || signal.aborted) return;
    const data = (await res.json()) as SyncPullResponse;
    const entities = Array.isArray(data?.entities) ? data.entities : [];

    // Avoid overwriting locally pending outbox mutations with stale server state
    const pendingKeys = new Set(
      this.readOutbox().map((m) => makeEntityKey(m.entity_type, m.entity_id)),
    );
    const toApply = entities.filter(
      (e) => !pendingKeys.has(makeEntityKey(e.entity_type, e.entity_id)),
    );
    if (toApply.length > 0 && this.storeBridge) {
      await this.storeBridge.getState().applySyncedLibraryEntities(toApply);
    }
    if (typeof data?.revision === 'number') {
      // I-02: Auto-heal when server DB was reset / cursor is ahead of server
      if (data.full || data.revision < sinceRev) {
        this.setLastRevision(data.revision);
        if (data.full && data.revision === 0 && !signal.aborted) {
          await this.runBootstrapSync(signal);
        }
      } else {
        this.setLastRevision(Math.max(sinceRev, data.revision));
      }
    }
  }

  public async flushOutbox(signal?: AbortSignal): Promise<boolean> {
    if (!this.isOnline()) return false;
    const queue = this.readOutbox();
    const snapshot = queue.filter(item => !item.completionConflict);
    let complete = snapshot.length === queue.length;
    if (snapshot.length === 0) return complete;

    let baseRevision = this.getLastRevision();

    // B-01: Flush in chunks <= MAX_MUTATIONS_PER_PUSH (250) and remove each succeeded chunk immediately
    for (let i = 0; i < snapshot.length; i += MAX_MUTATIONS_PER_PUSH) {
      if (signal?.aborted) return false;
      const chunk = snapshot.slice(i, i + MAX_MUTATIONS_PER_PUSH);
      const sentSeqByKey = new Map<string, number>();
      for (const m of chunk) {
        const k = makeEntityKey(m.entity_type, m.entity_id);
        sentSeqByKey.set(k, this.outboxKeySeq.get(k) ?? 0);
      }

      const pushResult = await this.pushChunkWithIsolation(chunk, baseRevision, signal);
      if (!pushResult.ok) return false;
      const unconfirmed = new Set<string>();
      for (const item of chunk) {
        if (!item.completion_id) continue;
        const key = makeEntityKey(item.entity_type, item.entity_id);
        const revision = pushResult.completionRebase?.[item.completion_id];
        if (revision !== undefined && Number.isSafeInteger(revision) && revision > (item.base_revision ?? 0) &&
            (this.outboxKeySeq.get(key) ?? 0) === sentSeqByKey.get(key)) {
          const retry = await this.pushChunkWithIsolation([{ ...item, base_revision: revision }], pushResult.revision, signal);
          if (retry.ok) {
            pushResult.revision = retry.revision;
            pushResult.entities.push(...retry.entities);
            pushResult.completionAcks?.push(...(retry.completionAcks ?? []));
          }
        }
        if (!pushResult.completionAcks?.includes(item.completion_id)) {
          complete = false;
          unconfirmed.add(key);
          continue;
        }
        if ((this.outboxKeySeq.get(key) ?? 0) === sentSeqByKey.get(key)) {
          await this.storeBridge?.getState().acknowledgeCompletion?.(item.entity_id, item.completion_id);
        }
      }

      // Remove only mutations from this chunk that were not superseded while POST was in flight
      const latest = this.readOutbox();
      const remaining = latest.filter((m) => {
        const k = makeEntityKey(m.entity_type, m.entity_id);
        const sentSeq = sentSeqByKey.get(k);
        if (unconfirmed.has(k)) {
          if (pushResult.conflictKeys.includes(k) && (this.outboxKeySeq.get(k) ?? 0) === sentSeq)
            m.completionConflict = true;
          return true;
        }
        if (sentSeq === undefined) return true;
        const currentSeq = this.outboxKeySeq.get(k) ?? 0;
        return currentSeq !== sentSeq;
      });
      this.writeOutbox(remaining);

      if (pushResult.conflicts.length > 0) {
        this.recordConflicts(pushResult.conflicts);
      }
      if (pushResult.entities.length > 0 && this.storeBridge) {
        const remainingKeys = new Set(
          remaining.map((m) => makeEntityKey(m.entity_type, m.entity_id)),
        );
        const forceApplyKeys = new Set([
          ...pushResult.mergedKeys,
          ...pushResult.conflictKeys,
        ]);
        const deltasToApply = pushResult.entities.filter((e) => {
          const ek = makeEntityKey(e.entity_type, e.entity_id);
          if (remainingKeys.has(ek)) return false;
          return e.updated_by !== this.getDeviceId() || forceApplyKeys.has(ek);
        });
        if (deltasToApply.length > 0) {
          await this.storeBridge.getState().applySyncedLibraryEntities(deltasToApply);
        }
      }
      baseRevision = pushResult.revision;
      this.setLastRevision(baseRevision);
    }

    return complete;
  }
}

export const musicLibrarySync = new MusicLibrarySyncService();
