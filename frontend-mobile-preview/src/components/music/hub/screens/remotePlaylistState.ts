import type { Entry, Issue, Song } from '../../../../types/musicCatalog';
import type { MusicQueueContextSource } from '../../../../types/musicHub';
import type { TrackListRow } from '../parts/MusicTrackList';
import type { PlaylistSortMode } from '../parts/MusicPlaylistSortMenu';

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
  const seenEntryIds = new Set(existing.map((item) => item.entry_id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seenEntryIds.has(item.entry_id)) {
      seenEntryIds.add(item.entry_id);
      merged.push(item);
    }
  }
  return merged;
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
  let list = baseRows.filter((row) => {
    if (onlyDownloaded && !offlineIds.has(row.song.ref.id)) return false;
    if (!q) return true;
    return `${row.song.title} ${row.song.artists.map((a) => a.name).join(' ')} ${row.albumTitle || ''}`
      .toLowerCase()
      .includes(q);
  });
  if (sortMode === 'title') {
    list = [...list].sort((a, b) => a.song.title.localeCompare(b.song.title));
  } else if (sortMode === 'artist') {
    list = [...list].sort((a, b) =>
      (a.song.artists[0]?.name || '').localeCompare(b.song.artists[0]?.name || ''),
    );
  } else if (sortMode === 'album') {
    list = [...list].sort((a, b) => {
      const albumA = (a.albumTitle || '').trim();
      const albumB = (b.albumTitle || '').trim();
      if (!albumA && !albumB) return a.position - b.position;
      if (!albumA) return 1;
      if (!albumB) return -1;
      return albumA.localeCompare(albumB) || a.song.title.localeCompare(b.song.title);
    });
  } else if (sortMode === 'recent') {
    list = [...list].sort((a, b) => {
      const tsA = a.addedAt ?? 0;
      const tsB = b.addedAt ?? 0;
      if (tsA !== tsB) return tsB - tsA;
      return b.position - a.position;
    });
  }
  return list;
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
  playableSongs: readonly Song[];
}): MusicQueueContextSource {
  const { scope, provider, playlistId, title, playableSongs } = params;
  return {
    kind: 'playlist',
    scope,
    id: playlistId,
    title,
    selectionKey: JSON.stringify([
      scope,
      scope === 'remote' ? provider : null,
      playlistId,
      playableSongs.map(({ ref }) => [ref.provider, ref.id]),
    ]),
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
