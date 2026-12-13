import type { Entry, Issue, PlaylistDetail, Result, Song } from '../../../../types/musicCatalog';
import type { MusicQueueContextSource } from '../../../../types/musicHub';
import type { TrackListRow } from '../parts/MusicTrackList';
import type { PlaylistSortMode } from '../parts/MusicPlaylistSortMenu';
import { collectionSelectionKey } from '../../../../services/musicQueueSelection';

export interface RemotePlaylistOriginStatus {
  incompleteOrigin: boolean;
  hasWindowLimit: boolean;
  hasValidationOrRetryableIncomplete: boolean;
  hasRetryableIssue: boolean;
  hasFilteredTracks: boolean;
}

/**
 * Deduplicates catalog issues while preserving first-seen order.
 */
export function mergePlaylistIssues(
  existing: readonly Issue[],
  incoming: readonly Issue[] | null | undefined,
): Issue[] {
  if (!incoming || incoming.length === 0) return [...existing];
  const seen = new Set(existing.map((i) => `${i.section}|${i.code}|${i.retryable}`));
  const merged = [...existing];
  for (const issue of incoming) {
    const key = `${issue.section}|${issue.code}|${issue.retryable}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(issue);
    }
  }
  return merged;
}

/**
 * Deduplicates remote playlist entries by `entry_id` while preserving track order
 * and legitimate duplicate song occurrences (which have distinct `entry_id`s).
 */
export function mergeRemotePlaylistEntries(
  existing: readonly Entry[],
  incoming: readonly Entry[],
): Entry[] {
  if (incoming.length === 0) return [...existing];
  const indexByEntryId = new Map(existing.map((item, index) => [item.entry_id, index]));
  const occupiedPositions = new Set(existing.map(item => item.position));
  const merged = [...existing];
  for (const item of incoming) {
    const index = indexByEntryId.get(item.entry_id);
    if (index !== undefined) {
      if (merged[index].position !== item.position) throw new Error('playlist_manifest_changed');
      merged[index] = item;
      continue;
    }
    if (occupiedPositions.has(item.position)) throw new Error('playlist_manifest_changed');
    indexByEntryId.set(item.entry_id, merged.length);
    occupiedPositions.add(item.position);
    merged.push(item);
  }
  return merged;
}

export interface PlaylistReaderSnapshot {
  detail: PlaylistDetail;
  partial: boolean;
  issues: Issue[];
}

/** One cursor owner shared by automatic paging and actions waiting for the manifest. */
export class RemotePlaylistReader {
  private readonly abort = new AbortController();
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<(snapshot: PlaylistReaderSnapshot) => void>();
  private owners = 1;
  private initialOwnerReleased = false;
  private pending: Promise<PlaylistReaderSnapshot> | null = null;
  private snapshot: PlaylistReaderSnapshot;

  constructor(
    initial: PlaylistReaderSnapshot,
    private readonly fetchPage: (cursor: string, signal: AbortSignal) => Promise<Result<PlaylistDetail>>,
    private readonly publish: (snapshot: PlaylistReaderSnapshot) => void,
  ) {
    this.snapshot = initial;
  }

  close(): void {
    if (this.initialOwnerReleased) return;
    this.initialOwnerReleased = true;
    this.releaseOwner();
  }

  /** A player consumer can outlive the screen; release is idempotent. */
  retain(): () => void {
    if (this.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    this.owners += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseOwner();
    };
  }

  subscribe(listener: (snapshot: PlaylistReaderSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private releaseOwner(): void {
    this.owners -= 1;
    if (this.owners === 0) {
      this.listeners.clear();
      this.abort.abort();
    }
  }

  current(): PlaylistReaderSnapshot {
    return this.snapshot;
  }

  readNext(): Promise<PlaylistReaderSnapshot> {
    if (this.pending) return this.pending;
    if (this.abort.signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    const cursor = this.snapshot.detail.entries.next_cursor;
    if (!cursor) return Promise.resolve(this.snapshot);
    if (this.seen.has(cursor)) return Promise.reject(new Error('playlist_cursor_repeated'));
    const before = this.snapshot;
    const task = (async () => {
      const page = await this.fetchPage(cursor, this.abort.signal);
      if (this.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const expected = before.detail.playlist.ref;
      const actual = page.data.playlist.ref;
      if (expected.provider !== actual.provider || expected.id !== actual.id) {
        throw new Error('playlist_manifest_changed');
      }
      const items = mergeRemotePlaylistEntries(before.detail.entries.items, page.data.entries.items);
      this.seen.add(cursor);
      this.snapshot = {
        detail: {
          ...before.detail,
          playlist: { ...before.detail.playlist, track_count: page.data.playlist.track_count ?? before.detail.playlist.track_count },
          entries: { items, next_cursor: page.data.entries.next_cursor ?? null },
        },
        partial: before.partial || Boolean(page.partial),
        issues: mergePlaylistIssues(before.issues, page.issues),
      };
      this.publish(this.snapshot);
      for (const listener of this.listeners) {
        try { listener(this.snapshot); } catch { /* A consumer cannot invalidate the cursor. */ }
      }
      return this.snapshot;
    })();
    this.pending = task;
    void task.finally(() => { if (this.pending === task) this.pending = null; }).catch(() => undefined);
    return task;
  }

  async readAll(): Promise<PlaylistReaderSnapshot> {
    while (this.snapshot.detail.entries.next_cursor) await this.readNext();
    if (this.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    return this.snapshot;
  }
}

/**
 * State (1): Local pagination — whether more pages remain in the backend snapshot.
 * Note: `nextCursor === null` NEVER proves origin completeness by itself.
 */
export function hasMoreLocalPages(nextCursor: string | null | undefined): boolean {
  return nextCursor != null && nextCursor !== '';
}

/**
 * State (3): Legitimately filtered non-music items omitted from a mixed collection.
 * When this is the ONLY issue (`retryable: false`) and `cursorExpired` is false,
 * the origin is NOT considered incomplete.
 */
export function hasLegitimateFilteredTracks(issues: readonly Issue[]): boolean {
  return issues.some((issue) => issue.code === 'catalog_mixed_collection_filtered');
}

function isOnlyLegitimateFilteredIssues(issues: readonly Issue[]): boolean {
  return (
    issues.length > 0 &&
    issues.every(
      (issue) => issue.code === 'catalog_mixed_collection_filtered' && issue.retryable === false,
    )
  );
}

/**
 * State (2): Incomplete origin — true when the upstream source still had unloaded/unverified
 * tracks (window limit, validation limit, retryable continuation error, expired cursor, or an
 * unknown `partial: true` reason that is not exclusively `catalog_mixed_collection_filtered`).
 */
export function hasIncompleteOrigin(
  issues: readonly Issue[],
  partial: boolean,
  cursorExpired: boolean,
): boolean {
  if (cursorExpired) return true;
  if (
    issues.some(
      (issue) =>
        issue.code === 'catalog_window_limit' ||
        issue.code === 'catalog_validation_limit' ||
        issue.retryable === true,
    )
  ) {
    return true;
  }
  if (partial && !isOnlyLegitimateFilteredIssues(issues)) {
    return true;
  }
  return false;
}

/**
 * Classifies remote playlist origin completeness vs. legitimate filtering
 * for both status banners and the save-to-library confirmation flow.
 */
export function classifyRemotePlaylistOrigin(
  issues: readonly Issue[],
  partial: boolean,
  cursorExpired: boolean,
): RemotePlaylistOriginStatus {
  const hasWindowLimit = issues.some((issue) => issue.code === 'catalog_window_limit');
  const hasRetryableIssue = issues.some((issue) => issue.retryable === true);
  const hasFilteredTracks = hasLegitimateFilteredTracks(issues);
  const hasExplicitValidationOrRetryable =
    cursorExpired ||
    issues.some((issue) => issue.code === 'catalog_validation_limit' || issue.retryable === true);
  const hasUnknownPartialReason =
    partial && !hasWindowLimit && !isOnlyLegitimateFilteredIssues(issues);
  const hasValidationOrRetryableIncomplete =
    hasExplicitValidationOrRetryable || hasUnknownPartialReason;

  return {
    incompleteOrigin: hasIncompleteOrigin(issues, partial, cursorExpired),
    hasWindowLimit,
    hasValidationOrRetryableIncomplete,
    hasRetryableIssue,
    hasFilteredTracks,
  };
}

export function remoteEntriesToTrackRows(entries: readonly Entry[]): TrackListRow[] {
  return entries.map((ent) => ({
    entryId: ent.entry_id,
    position: ent.position,
    song: ent.song,
    albumTitle: null,
    addedAt: null,
  }));
}

export function computeVisiblePlaylistRows(
  baseRows: readonly TrackListRow[],
  options: {
    filterText: string;
    onlyDownloaded: boolean;
    offlineIds: ReadonlySet<string>;
    sortMode: PlaylistSortMode;
  },
): TrackListRow[] {
  const { filterText, onlyDownloaded, offlineIds, sortMode } = options;
  const q = filterText.trim().toLowerCase();
  const list = baseRows.filter((row) => {
    if (onlyDownloaded && !offlineIds.has(row.song.ref.id)) return false;
    if (!q) return true;
    return `${row.song.title} ${row.song.artists.map((a) => a.name).join(' ')} ${row.albumTitle || ''}`
      .toLowerCase()
      .includes(q);
  });
  if (sortMode !== 'custom') list.sort((a, b) => comparePlaylistRows(a, b, sortMode));
  return list;
}

export function comparePlaylistRows(a: TrackListRow, b: TrackListRow, mode: PlaylistSortMode): number {
  const position = a.position - b.position;
  if (mode === 'recent') return (b.addedAt ?? 0) - (a.addedAt ?? 0) || -position;
  if (mode === 'artist') {
    return (a.song.artists[0]?.name || '').localeCompare(b.song.artists[0]?.name || '') || position;
  }
  if (mode === 'album') {
    const albumA = (a.albumTitle || '').trim();
    const albumB = (b.albumTitle || '').trim();
    if (!albumA && !albumB) return position;
    if (!albumA) return 1;
    if (!albumB) return -1;
    return albumA.localeCompare(albumB) || a.song.title.localeCompare(b.song.title) || position;
  }
  if (mode === 'title') return a.song.title.localeCompare(b.song.title) || position;
  return position;
}

export function computePlayablePlaylistSongs(
  visibleRows: readonly TrackListRow[],
  options: {
    offlineOnly: boolean;
    offlineIds: ReadonlySet<string>;
  },
): Song[] {
  const { offlineOnly, offlineIds } = options;
  return visibleRows
    .map((r) => r.song)
    .filter((s) => s.available && (!offlineOnly || offlineIds.has(s.ref.id)));
}

export function buildPlaylistPlaybackSource(params: {
  scope: 'remote' | 'device';
  provider: string;
  playlistId: string;
  title: string;
  locale: string;
  market: string;
  offlineOnly: boolean;
  filterText: string;
  onlyDownloaded: boolean;
  sortMode: PlaylistSortMode;
}): MusicQueueContextSource {
  const { scope, provider, playlistId, title } = params;
  return {
    kind: 'playlist',
    scope,
    id: playlistId,
    title,
    selectionKey: collectionSelectionKey({ ...params, kind: 'playlist', id: playlistId }),
  };
}

export function shuffleSongs<T>(songs: readonly T[], rng: () => number = Math.random): T[] {
  const copy = [...songs];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export interface PlaylistPlaybackActionInput {
  isPersonal: boolean;
  offlineOnly: boolean;
  playableSongsCount: number;
  nextCursor: string | null | undefined;
  cursorExpired: boolean;
  isCurrentInPlaylist: boolean;
  isPreparingQueue: boolean;
  savingRemotePlaylist: boolean;
}

export interface PlaylistPlaybackActionState {
  canStartNewQueue: boolean;
  canPlay: boolean;
  canShuffle: boolean;
  needsMultiPageLoad: boolean;
  blockedByExpiredCursor: boolean;
}

/**
 * Pure decision helper for playlist-level Play (primary + sticky hero) and Shuffle controls.
 * - Personal / offline-only playlists require at least one playable loaded track to start a new queue.
 * - Remote online playlists with an expired cursor (410) block starting a new Play/Shuffle queue so
 *   a second click never silently enqueues only the already-loaded slice; pause/resume on an
 *   already-active playlist remains allowed.
 * - Remote online playlists with remaining local pages (`hasMoreLocalPages(nextCursor)`) keep Play
 *   and Shuffle enabled even when active filters yield 0 matches on the currently loaded page(s),
 *   so clicking loads remaining pages before filtering and deciding whether to enqueue.
 */
export function getPlaylistPlaybackActionState(
  input: PlaylistPlaybackActionInput,
): PlaylistPlaybackActionState {
  const {
    isPersonal,
    offlineOnly,
    playableSongsCount,
    nextCursor,
    cursorExpired,
    isCurrentInPlaylist,
    isPreparingQueue,
    savingRemotePlaylist,
  } = input;

  const isRemoteOnline = !isPersonal && !offlineOnly;
  const hasMore = isRemoteOnline && hasMoreLocalPages(nextCursor);
  const blockedByExpiredCursor = isRemoteOnline && cursorExpired;
  const busyForNewQueue = isPreparingQueue || savingRemotePlaylist;

  const hasPlayableOrMorePages = isRemoteOnline
    ? !blockedByExpiredCursor && (playableSongsCount > 0 || hasMore)
    : playableSongsCount > 0;

  const canStartNewQueue = !busyForNewQueue && hasPlayableOrMorePages;
  const canToggleCurrent = isCurrentInPlaylist && !isPreparingQueue;

  return {
    canStartNewQueue,
    canPlay: canToggleCurrent || canStartNewQueue,
    canShuffle: canStartNewQueue,
    needsMultiPageLoad: canStartNewQueue && hasMore,
    blockedByExpiredCursor,
  };
}
