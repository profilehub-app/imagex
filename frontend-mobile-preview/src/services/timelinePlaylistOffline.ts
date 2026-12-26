import type { LibraryMediaItem, LibraryPlaylist } from './profileHubLibraryModel';
import { resolveApiUrl } from './apiBase';
import {
  cancelOfflineVideoSave,
  getOfflineVideoThumbnailBlob,
  listOfflineVideoIds,
  OfflineVideoPausedError,
  removeOfflineVideo,
  saveVideoOffline,
} from './videoOfflineDb';
import { emitBackgroundNotification, getActivityLanguage } from './backgroundActivityStore';
import {
  fetchWatchCommentsPage,
  fetchWatchVideoDetails,
  type WatchComment,
  type WatchVideoDetails,
} from './profileHubWatchApi';
import { fetchProfileHubComments, type SourceTimelineComment } from './profileHubComments';
import { fetchResolvedAvatars } from './profileAvatarService';
import {
  canonicalizeAvatarKey,
  canonicalizeWatchSourceUrl,
  deleteOfflineWatchMeta,
  downscaleAndEncodeAvatar,
  getOfflineAvatarUrlSync,
  getOfflineWatchMetaSummarySync,
  getOfflineWatchMetaSummaryVersion,
  type HydratedOfflineWatchMeta,
  hydrateOfflineWatchMetaSummaries,
  isMeaningfulCreatorName,
  LEGACY_OFFLINE_WATCH_META_STORAGE_KEY,
  listAllOfflineWatchMeta,
  loadOfflineWatchMetaFull,
  type OfflineCommentsStatus,
  type OfflineDetailsStatus,
  type OfflineMetaStatus,
  type OfflineSavedComment,
  type OfflineTimelineWatchMetaV2,
  type OfflineWatchMetaSummary,
  putOfflineAvatarBlob,
  putOfflineWatchMeta,
  readOfflineWatchMetaRecord,
  subscribeOfflineWatchMetaSummaries,
  teardownOfflineWatchMetaRuntime,
} from './offlineWatchMetaDb';
import type { OfflineVideoQuality, VideoItem } from '../types';

export {
  getOfflineAvatarUrlSync,
  getOfflineWatchMetaSummarySync,
  getOfflineWatchMetaSummaryVersion,
  hydrateOfflineWatchMetaSummaries,
  loadOfflineWatchMetaFull,
  subscribeOfflineWatchMetaSummaries,
  teardownOfflineWatchMetaRuntime,
  type HydratedOfflineWatchMeta,
  type OfflineCommentsStatus,
  type OfflineDetailsStatus,
  type OfflineMetaStatus,
  type OfflineSavedComment,
  type OfflineTimelineWatchMetaV2,
  type OfflineWatchMetaSummary,
};

export const OFFLINE_TIMELINE_PLAYLISTS_KEY = 'imagex_offline_timeline_playlists_v1';
export const OFFLINE_TIMELINE_WATCH_META_KEY = LEGACY_OFFLINE_WATCH_META_STORAGE_KEY;
export const PENDING_PLAYLIST_OFFLINE_QUEUE_KEY = 'imagex_pending_playlist_offline_queue_v1';
export const TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT = 'imagex:timeline-playlist-offline-changed';

const WATCH_DETAILS_TIMEOUT_MS = 22_000;
const WATCH_COMMENTS_TIMEOUT_MS = 22_000;
const AVATAR_RESOLVE_TIMEOUT_MS = 12_000;
const AVATAR_IMAGE_TIMEOUT_MS = 12_000;
const MAX_ROOT_COMMENTS = 80;
const MAX_REPLY_THREADS = 10;
const MAX_REPLIES_PER_THREAD = 10;
const MAX_TOTAL_REPLIES = 60;
const MAX_AVATAR_BATCH_SIZE = 24;
const MAX_BACKFILL_ATTEMPTS = 5;
const BACKFILL_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];

function isSafeModeLocked(): boolean {
  try {
    return Boolean((globalThis as { __imagexSafeModeLocked?: boolean }).__imagexSafeModeLocked);
  } catch {
    return false;
  }
}

export type PendingPlaylistItemStatus = 'pending' | 'completed' | 'failed';

export interface PendingPlaylistOfflineQueueItem {
  key: string;
  offlineVideoId: string;
  status: PendingPlaylistItemStatus;
  error?: string;
  updatedAt: number;
  item: LibraryMediaItem;
}

export interface PendingPlaylistOfflineQueueEntry {
  playlistId: string;
  name: string;
  description: string;
  coverUrl: string;
  items: PendingPlaylistOfflineQueueItem[];
  startedAt: number;
  updatedAt: number;
  pausedByUser: boolean;
  quality?: OfflineVideoQuality;
}

export interface OfflineTimelineWatchMeta {
  offlineVideoId: string;
  sourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  creatorAvatarDataUrl?: string;
  details?: WatchVideoDetails | null;
  comments?: SourceTimelineComment[];
  commentsReportedTotal?: number | null;
  savedAt: number;
}

export interface OfflineTimelinePlaylistItem {
  key: string;
  id: string;
  offlineVideoId: string;
  kind: 'video' | 'gif';
  title: string;
  thumbnailUrl?: string;
  sourceUrl?: string;
  creatorName?: string;
  creatorHandle?: string;
  creatorAvatar?: string;
  creatorUrl?: string;
  platform?: string;
  duration?: string;
  resolution?: string;
  savedAt: number;
}

export interface OfflineTimelinePlaylistManifest {
  id: string;
  name: string;
  description: string;
  coverUrl: string;
  updatedAt: number;
  items: OfflineTimelinePlaylistItem[];
}

export interface BatchOfflineProgress {
  completed: number;
  failed: number;
  total: number;
  currentIndex: number;
  currentTitle: string;
  currentPercent: number;
  currentItemKey: string;
  done: boolean;
  cancelled: boolean;
}

export interface BatchOfflineResult {
  savedIds: string[];
  failedItems: Array<{ key: string; title: string; error: string }>;
  cancelled: boolean;
}

export function isTimelinePlaylistSaveableItem(item: LibraryMediaItem): boolean {
  return item.kind === 'video' || item.kind === 'gif';
}

function stableSlug(raw: string): string {
  // Simple deterministic FNV-1a 32-bit hex + sanitized prefix for readable unique IDs
  let h1 = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h1 ^= raw.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  const hex = (h1 >>> 0).toString(16).padStart(8, '0');
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20);
  return clean ? `tl_${clean}_${hex}` : `tl_${hex}`;
}

export function timelineOfflineVideoId(item: Pick<LibraryMediaItem, 'key' | 'id' | 'sourceUrl'>): string {
  const seed = item.key || item.sourceUrl || item.id || 'unknown';
  return stableSlug(seed);
}

function emitOfflinePlaylistsChanged(): void {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT));
    }
  } catch {
    // Ignore environments without window events.
  }
}

export function listOfflineTimelinePlaylists(): OfflineTimelinePlaylistManifest[] {
  if (isSafeModeLocked()) return [];
  try {
    const raw = localStorage.getItem(OFFLINE_TIMELINE_PLAYLISTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOfflineTimelinePlaylists(list: OfflineTimelinePlaylistManifest[]): void {
  try {
    localStorage.setItem(OFFLINE_TIMELINE_PLAYLISTS_KEY, JSON.stringify(list));
  } catch {
    // Ignore quota/storage errors.
  }
  emitOfflinePlaylistsChanged();
}

export function getOfflineTimelinePlaylist(playlistId: string): OfflineTimelinePlaylistManifest | null {
  return listOfflineTimelinePlaylists().find((pl) => pl.id === playlistId) || null;
}

export async function getOfflineTimelineVideoIds(): Promise<Set<string>> {
  const all = await listOfflineVideoIds();
  const out = new Set<string>();
  for (const id of all) {
    if (id.startsWith('tl_')) out.add(id);
  }
  return out;
}

function upsertManifestItem(
  playlist: Pick<LibraryPlaylist, 'id' | 'name' | 'description' | 'coverUrl'>,
  item: LibraryMediaItem,
  offlineVideoId: string,
): void {
  if (item.kind !== 'video' && item.kind !== 'gif') return;
  const manifests = listOfflineTimelinePlaylists();
  const existingIdx = manifests.findIndex((pl) => pl.id === playlist.id);
  const entry: OfflineTimelinePlaylistItem = {
    key: item.key,
    id: item.id,
    offlineVideoId,
    kind: item.kind,
    title: item.title || '',
    thumbnailUrl: item.thumbnailUrl,
    sourceUrl: item.sourceUrl,
    creatorName: item.creatorName,
    creatorHandle: item.creatorHandle,
    creatorAvatar: item.creatorAvatar,
    creatorUrl: item.creatorUrl,
    platform: item.platform,
    duration: item.duration,
    resolution: item.resolution,
    savedAt: Date.now(),
  };

  if (existingIdx >= 0) {
    const existing = manifests[existingIdx];
    const items = existing.items.filter((it) => it.key !== item.key && it.offlineVideoId !== offlineVideoId);
    items.unshift(entry);
    manifests[existingIdx] = {
      ...existing,
      name: playlist.name || existing.name,
      description: playlist.description ?? existing.description,
      coverUrl: playlist.coverUrl || existing.coverUrl || item.thumbnailUrl || '',
      updatedAt: Date.now(),
      items,
    };
  } else {
    manifests.unshift({
      id: playlist.id,
      name: playlist.name,
      description: playlist.description || '',
      coverUrl: playlist.coverUrl || item.thumbnailUrl || '',
      updatedAt: Date.now(),
      items: [entry],
    });
  }
  writeOfflineTimelinePlaylists(manifests);
}

export function getOfflineTimelineWatchMeta(
  offlineVideoId?: string | null,
  sourceUrl?: string | null,
): OfflineTimelineWatchMeta | null {
  if (isSafeModeLocked()) return null;
  const summary = getOfflineWatchMetaSummarySync(offlineVideoId, sourceUrl);
  if (summary) {
    return {
      offlineVideoId: summary.offlineVideoId,
      sourceUrl: summary.canonicalSourceUrl,
      creatorName: summary.creatorName,
      creatorUrl: summary.creatorUrl,
      creatorAvatarDataUrl: getOfflineAvatarUrlSync(summary.creatorAvatarKey) || undefined,
      details: null,
      comments: undefined,
      commentsReportedTotal: summary.commentsReportedTotal ?? null,
      savedAt: Date.now(),
    };
  }
  return null;
}

export function saveOfflineTimelineWatchMeta(meta: OfflineTimelineWatchMeta): void {
  const now = Date.now();
  void putOfflineWatchMeta({
    schemaVersion: 2,
    offlineVideoId: meta.offlineVideoId,
    sourceUrl: meta.sourceUrl,
    canonicalSourceUrl: canonicalizeWatchSourceUrl(meta.sourceUrl),
    creatorName: isMeaningfulCreatorName(meta.creatorName) ? meta.creatorName!.trim() : undefined,
    creatorUrl: meta.creatorUrl,
    creatorAvatarKey: canonicalizeAvatarKey(meta.details?.author_avatar_url),
    details: meta.details ?? null,
    detailsStatus:
      meta.details?.status === 'ready'
        ? 'ready'
        : meta.details?.status === 'unsupported'
          ? 'unsupported'
          : 'missing',
    comments: Array.isArray(meta.comments)
      ? meta.comments.map((c, idx) => mapLegacySourceComment(c, 'root', idx))
      : [],
    commentsStatus: Array.isArray(meta.comments) && meta.comments.length > 0 ? 'ready' : 'missing',
    commentsReportedTotal: meta.commentsReportedTotal ?? null,
    commentsComplete: false,
    repliesTruncated: false,
    metaStatus: meta.details?.status === 'ready' ? 'partial' : 'pending_backfill',
    metaAttemptCount: 0,
    savedAt: meta.savedAt || now,
    metaUpdatedAt: now,
  }).catch(() => undefined);
}

export function removeOfflineTimelineWatchMeta(offlineVideoId: string): void {
  void deleteOfflineWatchMeta(offlineVideoId).catch(() => undefined);
}

const activeWatchMetaControllers = new Map<string, AbortController>();
const watchMetaEpochs = new Map<string, number>();

function invalidateOfflineWatchMetaFetch(offlineVideoId: string): number {
  const nextEpoch = (watchMetaEpochs.get(offlineVideoId) ?? 0) + 1;
  watchMetaEpochs.set(offlineVideoId, nextEpoch);
  const existing = activeWatchMetaControllers.get(offlineVideoId);
  if (existing) {
    activeWatchMetaControllers.delete(offlineVideoId);
    try {
      existing.abort();
    } catch {
      // ignore abort errors
    }
  }
  return nextEpoch;
}

export function abortAllOfflineWatchMetaFetches(): void {
  for (const [id, controller] of Array.from(activeWatchMetaControllers.entries())) {
    watchMetaEpochs.set(id, (watchMetaEpochs.get(id) ?? 0) + 1);
    activeWatchMetaControllers.delete(id);
    try {
      controller.abort();
    } catch {
      // ignore abort errors
    }
  }
}

function createLinkedTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function isTransientMetadataError(err: unknown): boolean {
  if (!err) return false;
  if ((err as { name?: string })?.name === 'AbortError') return false;
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\(HTTP (?:429|502|503|504)\)|\((?:429|502|503|504)\)|Failed to fetch|NetworkError|Load failed/i.test(
    msg,
  );
}

function mapLegacySourceComment(
  comment: SourceTimelineComment,
  parent = 'root',
  idx = 0,
): OfflineSavedComment {
  const id = comment.id || `legacy:${parent}:${idx}`;
  return {
    id,
    parent: comment.parent || parent,
    author: comment.author || '',
    handle: comment.handle || undefined,
    author_url: comment.author_url ?? null,
    avatarKey: canonicalizeAvatarKey(comment.avatar),
    time: comment.time || '',
    likes: comment.likes || '',
    text: comment.text || '',
    reactions: comment.reactions,
    hidden: comment.hidden === true ? true : undefined,
    reply_count: Array.isArray(comment.replies) ? comment.replies.length : null,
    replies: Array.isArray(comment.replies)
      ? comment.replies.map((r, rIdx) => mapLegacySourceComment(r, id, rIdx))
      : [],
  };
}

function mapWatchCommentToOffline(comment: WatchComment): OfflineSavedComment {
  return {
    id: comment.id,
    parent: comment.parent || 'root',
    author: comment.author || '',
    handle: comment.handle || undefined,
    author_url: comment.author_url ?? null,
    avatarKey: canonicalizeAvatarKey(comment.avatar),
    time: comment.time || '',
    likes: comment.likes || '',
    text: comment.text || '',
    reactions: comment.reactions,
    hidden: comment.hidden === true ? true : undefined,
    reply_count: comment.reply_count ?? null,
    replies: [],
  };
}

async function fetchWatchDetailsResilient(
  sourceUrl: string,
  parentSignal: AbortSignal,
): Promise<{ details: WatchVideoDetails | null; status: OfflineDetailsStatus }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (parentSignal.aborted) return { details: null, status: 'failed' };
    const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, WATCH_DETAILS_TIMEOUT_MS);
    try {
      const result = await fetchWatchVideoDetails(sourceUrl, signal);
      if (result.status === 'ready') {
        return { details: result, status: 'ready' };
      }
      return { details: result, status: 'unsupported' };
    } catch (err) {
      if (parentSignal.aborted) return { details: null, status: 'failed' };
      if (attempt === 0 && isTransientMetadataError(err)) {
        await new Promise((r) => globalThis.setTimeout(r, 500));
        continue;
      }
      return { details: null, status: 'failed' };
    } finally {
      cleanup();
    }
  }
  return { details: null, status: 'failed' };
}

async function fetchOfflineCommentsSnapshot(
  sourceUrl: string,
  parentSignal: AbortSignal,
): Promise<{
  comments: OfflineSavedComment[];
  status: OfflineCommentsStatus;
  reportedTotal: number | null;
  complete: boolean;
  repliesTruncated: boolean;
}> {
  const emptyFailed = {
    comments: [] as OfflineSavedComment[],
    status: 'failed' as OfflineCommentsStatus,
    reportedTotal: null as number | null,
    complete: false,
    repliesTruncated: false,
  };
  if (parentSignal.aborted) return emptyFailed;

  // Step 1: Modern paginated comments API (/api/profile-hub/comments-page) — up to 2 root pages + bounded replies
  let usedPaginated = false;
  try {
    const rootById = new Map<string, OfflineSavedComment>();
    const rootReplyEligible = new Map<string, boolean>();
    let cursor: string | undefined;
    let reportedTotal: number | null = null;
    let complete = false;
    let pageStatus: 'ready' | 'unsupported' | 'disabled' = 'ready';

    for (let pageIdx = 0; pageIdx < 2; pageIdx += 1) {
      if (parentSignal.aborted) return emptyFailed;
      const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, WATCH_COMMENTS_TIMEOUT_MS);
      try {
        const page = await fetchWatchCommentsPage(sourceUrl, signal, cursor);
        pageStatus = page.status;
        if (page.status === 'disabled') {
          return {
            comments: [],
            status: 'disabled',
            reportedTotal: 0,
            complete: true,
            repliesTruncated: false,
          };
        }
        if (page.status === 'unsupported') {
          break;
        }
        usedPaginated = true;
        if (page.reported_total != null) reportedTotal = page.reported_total;
        for (const entry of page.entries) {
          if (rootById.size >= MAX_ROOT_COMMENTS) break;
          if (!rootById.has(entry.id)) {
            rootById.set(entry.id, mapWatchCommentToOffline(entry));
            rootReplyEligible.set(
              entry.id,
              Boolean((entry.reply_count && entry.reply_count > 0) || entry.reply_context_available),
            );
          }
        }
        complete = Boolean(page.complete || !page.next_cursor);
        if (complete || !page.next_cursor || rootById.size >= MAX_ROOT_COMMENTS) {
          if (page.next_cursor && !page.complete) complete = false;
          break;
        }
        cursor = page.next_cursor;
      } finally {
        cleanup();
      }
    }

    if (usedPaginated && pageStatus === 'ready') {
      const roots = Array.from(rootById.values());
      let fetchedReplyThreads = 0;
      let totalRepliesFetched = 0;
      let repliesTruncated = false;

      for (const root of roots) {
        if (!rootReplyEligible.get(root.id)) continue;
        if (parentSignal.aborted) break;
        if (fetchedReplyThreads >= MAX_REPLY_THREADS || totalRepliesFetched >= MAX_TOTAL_REPLIES) {
          repliesTruncated = true;
          continue;
        }
        fetchedReplyThreads += 1;
        const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, 12_000);
        try {
          const replyPage = await fetchWatchCommentsPage(sourceUrl, signal, undefined, root.id);
          if (replyPage.status === 'ready' && replyPage.entries.length > 0) {
            const budgetLeft = Math.max(0, MAX_TOTAL_REPLIES - totalRepliesFetched);
            const cap = Math.min(MAX_REPLIES_PER_THREAD, budgetLeft);
            const slice = replyPage.entries.slice(0, cap).map(mapWatchCommentToOffline);
            root.replies = slice;
            totalRepliesFetched += slice.length;
            if (
              replyPage.entries.length > cap ||
              !replyPage.complete ||
              (root.reply_count != null && slice.length < root.reply_count)
            ) {
              repliesTruncated = true;
            }
          }
        } catch {
          repliesTruncated = true;
        } finally {
          cleanup();
        }
      }

      return {
        comments: roots,
        status: roots.length > 0 ? 'ready' : 'empty',
        reportedTotal: reportedTotal ?? (complete ? roots.length : null),
        complete,
        repliesTruncated,
      };
    }
  } catch {
    if (parentSignal.aborted) return emptyFailed;
  }

  // Step 2: Fallback to legacy /api/profile-hub/comments (includes nested replies natively)
  const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, WATCH_COMMENTS_TIMEOUT_MS);
  try {
    const legacy = await fetchProfileHubComments(sourceUrl, signal);
    if (legacy.status === 'disabled') {
      return { comments: [], status: 'disabled', reportedTotal: 0, complete: true, repliesTruncated: false };
    }
    if (legacy.status === 'unsupported') {
      return { comments: [], status: 'unsupported', reportedTotal: null, complete: true, repliesTruncated: false };
    }
    const mapped = legacy.comments
      .slice(0, MAX_ROOT_COMMENTS)
      .map((c, idx) => mapLegacySourceComment(c, 'root', idx));
    return {
      comments: mapped,
      status: mapped.length > 0 ? 'ready' : 'empty',
      reportedTotal: legacy.reported_total ?? (legacy.complete ? mapped.length : null),
      complete: Boolean(legacy.complete && legacy.comments.length <= MAX_ROOT_COMMENTS),
      repliesTruncated: false,
    };
  } catch {
    return emptyFailed;
  } finally {
    cleanup();
  }
}

async function fetchAndStoreOfflineAvatar(
  rawAvatarUrl: string | null | undefined,
  referer: string | undefined,
  parentSignal: AbortSignal,
): Promise<string | null> {
  const avatarKey = canonicalizeAvatarKey(rawAvatarUrl);
  if (!avatarKey || parentSignal.aborted) return null;
  const proxied = buildProxiedThumbnailUrl(avatarKey, referer);
  if (!proxied) return null;
  const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, AVATAR_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(resolveApiUrl(proxied), {
      cache: 'force-cache',
      signal,
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || (blob.type && !blob.type.startsWith('image/'))) return null;
    const encoded = await downscaleAndEncodeAvatar(blob, avatarKey);
    if (!encoded || parentSignal.aborted) return null;
    await putOfflineAvatarBlob(encoded);
    return avatarKey;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

async function resolveMissingProfileAvatarUrls(
  profileUrls: string[],
  parentSignal: AbortSignal,
): Promise<Record<string, string>> {
  const unique = Array.from(
    new Set(profileUrls.map((u) => (u || '').trim()).filter((u) => u.startsWith('http'))),
  );
  if (unique.length === 0 || parentSignal.aborted) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < unique.length; i += MAX_AVATAR_BATCH_SIZE) {
    if (parentSignal.aborted) break;
    const chunk = unique.slice(i, i + MAX_AVATAR_BATCH_SIZE);
    const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, AVATAR_RESOLVE_TIMEOUT_MS);
    try {
      const resolved = await fetchResolvedAvatars(chunk, { signal });
      for (const [reqUrl, entry] of Object.entries(resolved)) {
        if (entry?.status === 'found' && entry.avatar_url) {
          out[reqUrl] = entry.avatar_url;
          if (entry.url) out[entry.url] = entry.avatar_url;
        }
      }
    } catch {
      // Best-effort avatar resolution.
    } finally {
      cleanup();
    }
  }
  return out;
}

function pickPreferredString(...candidates: Array<string | null | undefined>): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function pickPreferredCreatorName(...candidates: Array<string | null | undefined>): string | undefined {
  for (const val of candidates) {
    if (isMeaningfulCreatorName(val)) return val!.trim();
  }
  return undefined;
}

function computeNextRetryAt(attemptCount: number, now: number): number {
  const idx = Math.min(Math.max(0, attemptCount - 1), BACKFILL_BACKOFF_MS.length - 1);
  return now + BACKFILL_BACKOFF_MS[idx];
}

export async function captureAndPersistOfflineWatchMeta(
  item: Pick<
    LibraryMediaItem,
    | 'key'
    | 'id'
    | 'kind'
    | 'title'
    | 'sourceUrl'
    | 'thumbnailUrl'
    | 'creatorName'
    | 'creatorHandle'
    | 'creatorAvatar'
    | 'creatorUrl'
    | 'platform'
    | 'duration'
    | 'resolution'
  >,
  offlineVideoId: string,
  options?: {
    playlist?: Pick<LibraryPlaylist, 'id' | 'name' | 'description' | 'coverUrl'>;
    signal?: AbortSignal;
  },
): Promise<OfflineTimelineWatchMetaV2 | null> {
  if (isSafeModeLocked()) return null;
  const metaEpoch = invalidateOfflineWatchMetaFetch(offlineVideoId);
  const metaController = new AbortController();
  activeWatchMetaControllers.set(offlineVideoId, metaController);
  const onParentAbort = () => metaController.abort();
  if (options?.signal) {
    if (options.signal.aborted) {
      metaController.abort();
    } else {
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const isStale = () =>
    metaController.signal.aborted ||
    watchMetaEpochs.get(offlineVideoId) !== metaEpoch ||
    isSafeModeLocked();

  try {
    const existing = await readOfflineWatchMetaRecord(offlineVideoId, item.sourceUrl);
    if (isStale()) return null;

    const sourceUrl = pickPreferredString(item.sourceUrl, existing?.sourceUrl);
    const canonicalSourceUrl = canonicalizeWatchSourceUrl(sourceUrl);
    const now = Date.now();

    // 1. Sequential step 1: /api/profile-hub/video-details (warms backend watch_html_cache.py)
    let details: WatchVideoDetails | null = existing?.details ?? null;
    let detailsStatus: OfflineDetailsStatus = existing?.detailsStatus ?? 'missing';
    if (sourceUrl && sourceUrl.startsWith('http')) {
      const detailsRes = await fetchWatchDetailsResilient(sourceUrl, metaController.signal);
      if (isStale()) return null;
      if (detailsRes.status === 'ready' && detailsRes.details) {
        details = detailsRes.details;
        detailsStatus = 'ready';
      } else if (detailsStatus !== 'ready') {
        detailsStatus = detailsRes.status;
        if (detailsRes.details) details = detailsRes.details;
      }
    }

    // 2. Sequential step 2: /api/profile-hub/comments-page (+ replies) with fallback to /api/profile-hub/comments
    let comments: OfflineSavedComment[] = existing?.comments ?? [];
    let commentsStatus: OfflineCommentsStatus = existing?.commentsStatus ?? 'missing';
    let commentsReportedTotal: number | null = existing?.commentsReportedTotal ?? null;
    let commentsComplete = existing?.commentsComplete ?? false;
    let repliesTruncated = existing?.repliesTruncated ?? false;

    if (sourceUrl && sourceUrl.startsWith('http')) {
      const commentsRes = await fetchOfflineCommentsSnapshot(sourceUrl, metaController.signal);
      if (isStale()) return null;
      if (commentsRes.status !== 'failed') {
        comments = commentsRes.comments;
        commentsStatus = commentsRes.status;
        commentsReportedTotal = commentsRes.reportedTotal;
        commentsComplete = commentsRes.complete;
        repliesTruncated = commentsRes.repliesTruncated;
      } else if (commentsStatus === 'missing') {
        commentsStatus = 'failed';
      }
    }

    // 3. Non-destructive field-by-field merge for creator identity
    const creatorName = pickPreferredCreatorName(
      details?.status === 'ready' ? details.author_name : undefined,
      item.creatorName,
      existing?.creatorName,
    );
    const creatorUrl = pickPreferredString(
      details?.status === 'ready' ? details.author_url : undefined,
      item.creatorUrl,
      existing?.creatorUrl,
    );

    // 4. Universal avatar resolution (creator + WatchArtistsRow artists) via /api/profile-hub/avatars/resolve
    const directCreatorAvatarUrl = pickPreferredString(
      details?.status === 'ready' ? details.author_avatar_url : undefined,
      item.creatorAvatar && !item.creatorAvatar.startsWith('blob:') ? item.creatorAvatar : undefined,
    );
    const artists = Array.isArray(details?.artists) ? details!.artists : [];
    const missingProfileUrls: string[] = [];
    if (!directCreatorAvatarUrl && creatorUrl) {
      missingProfileUrls.push(creatorUrl);
    }
    for (const artist of artists) {
      if (!artist.avatar_url && artist.url) {
        missingProfileUrls.push(artist.url);
      }
    }

    const resolvedProfileAvatars =
      missingProfileUrls.length > 0 && !isStale()
        ? await resolveMissingProfileAvatarUrls(missingProfileUrls, metaController.signal)
        : {};
    if (isStale()) return null;

    const finalCreatorAvatarUrl = pickPreferredString(
      directCreatorAvatarUrl,
      creatorUrl ? resolvedProfileAvatars[creatorUrl] : undefined,
    );

    let creatorAvatarKey: string | null = existing?.creatorAvatarKey ?? null;
    if (finalCreatorAvatarUrl) {
      const storedKey = await fetchAndStoreOfflineAvatar(
        finalCreatorAvatarUrl,
        creatorUrl || sourceUrl,
        metaController.signal,
      );
      if (isStale()) return null;
      if (storedKey) creatorAvatarKey = storedKey;
    }

    const artistAvatarKeys: Record<string, string> = { ...(existing?.artistAvatarKeys || {}) };
    for (const artist of artists.slice(0, 12)) {
      if (isStale()) return null;
      const artistAvatarUrl = pickPreferredString(artist.avatar_url, resolvedProfileAvatars[artist.url]);
      if (!artistAvatarUrl) continue;
      const storedKey = await fetchAndStoreOfflineAvatar(
        artistAvatarUrl,
        artist.url || sourceUrl,
        metaController.signal,
      );
      if (storedKey) artistAvatarKeys[artist.url] = storedKey;
    }
    if (isStale()) return null;

    const attemptCount = (existing?.metaAttemptCount ?? 0) + 1;
    const detailsDone = detailsStatus === 'ready' || detailsStatus === 'unsupported';
    const commentsDone =
      commentsStatus === 'ready' ||
      commentsStatus === 'empty' ||
      commentsStatus === 'disabled' ||
      commentsStatus === 'unsupported';
    const metaStatus: OfflineMetaStatus =
      detailsStatus === 'unsupported' && commentsStatus === 'unsupported'
        ? 'unsupported'
        : detailsDone && commentsDone
          ? 'complete'
          : detailsDone || commentsDone || Boolean(creatorName || creatorAvatarKey)
            ? 'partial'
            : 'pending_backfill';

    const nextRecord: OfflineTimelineWatchMetaV2 = {
      schemaVersion: 2,
      offlineVideoId,
      sourceUrl,
      canonicalSourceUrl,
      creatorName,
      creatorUrl,
      creatorAvatarKey,
      artistAvatarKeys: Object.keys(artistAvatarKeys).length > 0 ? artistAvatarKeys : undefined,
      details,
      detailsStatus,
      comments,
      commentsStatus,
      commentsReportedTotal,
      commentsComplete,
      repliesTruncated,
      metaStatus,
      metaAttemptCount: attemptCount,
      metaLastAttemptAt: now,
      metaNextRetryAt:
        metaStatus === 'complete' || metaStatus === 'unsupported' || attemptCount >= MAX_BACKFILL_ATTEMPTS
          ? undefined
          : computeNextRetryAt(attemptCount, now),
      savedAt: existing?.savedAt ?? now,
      metaUpdatedAt: now,
    };

    if (isStale()) return null;
    await putOfflineWatchMeta(nextRecord);

    // Re-check epoch before enriching playlist manifest (INV-007 / AUD-05)
    if (!isStale() && options?.playlist && (item.kind === 'video' || item.kind === 'gif')) {
      upsertManifestItem(
        options.playlist,
        {
          ...(item as LibraryMediaItem),
          creatorName: creatorName || item.creatorName,
          creatorUrl: creatorUrl || item.creatorUrl,
          creatorAvatar: finalCreatorAvatarUrl || item.creatorAvatar,
        },
        offlineVideoId,
      );
    }
    return nextRecord;
  } catch {
    // Never fail a saved offline video due to optional metadata/comments/quota errors.
    return null;
  } finally {
    options?.signal?.removeEventListener('abort', onParentAbort);
    if (activeWatchMetaControllers.get(offlineVideoId) === metaController) {
      activeWatchMetaControllers.delete(offlineVideoId);
    }
  }
}

function filterManifestsRemovingOfflineId(
  manifests: OfflineTimelinePlaylistManifest[],
  offlineVideoId: string,
  playlistId?: string,
): OfflineTimelinePlaylistManifest[] {
  return manifests
    .map((pl) => {
      if (playlistId && pl.id !== playlistId) return pl;
      const items = pl.items.filter((it) => it.offlineVideoId !== offlineVideoId);
      if (items.length === pl.items.length) return pl;
      return { ...pl, items, updatedAt: Date.now() };
    })
    .filter((pl) => pl.items.length > 0);
}

export async function removeTimelineItemOffline(
  itemOrOfflineId: string | Pick<LibraryMediaItem, 'key' | 'id' | 'sourceUrl'>,
  playlistId?: string,
): Promise<void> {
  const offlineVideoId =
    typeof itemOrOfflineId === 'string' ? itemOrOfflineId : timelineOfflineVideoId(itemOrOfflineId);
  const initialNext = filterManifestsRemovingOfflineId(
    listOfflineTimelinePlaylists(),
    offlineVideoId,
    playlistId,
  );
  const stillReferencedElsewhere = Boolean(
    playlistId && initialNext.some((pl) => pl.items.some((it) => it.offlineVideoId === offlineVideoId)),
  );
  if (!stillReferencedElsewhere) {
    invalidateOfflineWatchMetaFetch(offlineVideoId);
    cancelOfflineVideoSave(offlineVideoId);
    await removeOfflineVideo(offlineVideoId).catch(() => undefined);
    removeOfflineTimelineWatchMeta(offlineVideoId);
  }
  cleanPendingQueueForOfflineId(offlineVideoId, playlistId);
  // Re-read manifests after await so concurrent saves/removals are never overwritten by a stale snapshot.
  const latestNext = filterManifestsRemovingOfflineId(
    listOfflineTimelinePlaylists(),
    offlineVideoId,
    playlistId,
  );
  writeOfflineTimelinePlaylists(latestNext);
}

function sanitizeQueueMediaItem(item: LibraryMediaItem): LibraryMediaItem {
  return {
    key: item.key,
    id: item.id,
    kind: item.kind,
    title: item.title,
    sourceUrl: item.sourceUrl,
    thumbnailUrl: item.thumbnailUrl,
    videoUrl: item.videoUrl,
    masterHlsUrl: item.masterHlsUrl,
    qualities: item.qualities?.length ? [item.qualities[0]] : undefined,
    duration: item.duration,
    resolution: item.resolution,
    creatorId: item.creatorId,
    creatorName: item.creatorName,
    creatorHandle: item.creatorHandle,
    creatorAvatar: item.creatorAvatar,
    creatorUrl: item.creatorUrl,
    platform: item.platform,
    addedAt: item.addedAt,
  };
}

function readPendingPlaylistQueueMap(): Record<string, PendingPlaylistOfflineQueueEntry> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PENDING_PLAYLIST_OFFLINE_QUEUE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PendingPlaylistOfflineQueueEntry> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<PendingPlaylistOfflineQueueEntry>;
      if (!entry.playlistId || !Array.isArray(entry.items)) continue;
      out[key] = {
        playlistId: entry.playlistId,
        name: entry.name || 'Playlist',
        description: entry.description || '',
        coverUrl: entry.coverUrl || '',
        items: entry.items.filter(
          (it): it is PendingPlaylistOfflineQueueItem =>
            Boolean(it && it.key && it.offlineVideoId && it.item && it.status),
        ),
        startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : Date.now(),
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        pausedByUser: entry.pausedByUser === true,
        quality: entry.quality,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingPlaylistQueueMap(map: Record<string, PendingPlaylistOfflineQueueEntry>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(PENDING_PLAYLIST_OFFLINE_QUEUE_KEY);
    } else {
      localStorage.setItem(PENDING_PLAYLIST_OFFLINE_QUEUE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota/access errors.
  }
}

function upsertPendingPlaylistQueue(entry: PendingPlaylistOfflineQueueEntry): void {
  const map = readPendingPlaylistQueueMap();
  map[entry.playlistId] = {
    ...entry,
    updatedAt: Date.now(),
  };
  writePendingPlaylistQueueMap(map);
}

function removePendingPlaylistQueue(playlistId: string): void {
  const map = readPendingPlaylistQueueMap();
  if (!(playlistId in map)) return;
  delete map[playlistId];
  writePendingPlaylistQueueMap(map);
}

function cleanPendingQueueForOfflineId(offlineVideoId: string, playlistId?: string): void {
  const map = readPendingPlaylistQueueMap();
  const now = Date.now();
  let changed = false;
  for (const [key, entry] of Object.entries(map)) {
    if (playlistId && entry.playlistId !== playlistId) continue;
    const filtered = entry.items.filter((it) => it.offlineVideoId !== offlineVideoId);
    if (filtered.length === entry.items.length) continue;
    changed = true;
    if (filtered.length === 0) {
      delete map[key];
    } else {
      map[key] = { ...entry, items: filtered, updatedAt: now };
    }
  }
  if (changed) {
    writePendingPlaylistQueueMap(map);
  }
}

function markPendingQueueItemCompleted(playlistId: string, offlineVideoId: string): void {
  const entry = readPendingPlaylistQueueMap()[playlistId];
  if (!entry) return;
  const hasIncompleteMatch = entry.items.some(
    (it) => it.offlineVideoId === offlineVideoId && it.status !== 'completed',
  );
  if (!hasIncompleteMatch) return;
  const now = Date.now();
  const nextItems: PendingPlaylistOfflineQueueItem[] = entry.items.map((it) =>
    it.offlineVideoId === offlineVideoId
      ? { ...it, status: 'completed', error: undefined, updatedAt: now }
      : it,
  );
  const hasRemaining = nextItems.some((it) => it.status === 'pending' || it.status === 'failed');
  if (!hasRemaining) {
    removePendingPlaylistQueue(playlistId);
  } else {
    upsertPendingPlaylistQueue({ ...entry, items: nextItems, updatedAt: now });
  }
}

export function getPendingPlaylistOfflineQueues(): PendingPlaylistOfflineQueueEntry[] {
  return Object.values(readPendingPlaylistQueueMap()).sort((a, b) => b.updatedAt - a.updatedAt);
}

function isTransientQueueError(err: unknown): boolean {
  if (err instanceof OfflineVideoPausedError || (err as { name?: string })?.name === 'OfflineVideoPausedError') {
    return false;
  }
  const errorCode =
    err && typeof err === 'object' ? (err as { errorCode?: unknown }).errorCode : undefined;
  if (
    errorCode === 'NO_PROGRESS_EXHAUSTED' ||
    errorCode === 'OPFS_LOCKED' ||
    errorCode === 'OPFS_CAPABILITY' ||
    errorCode === 'CACHE_VERSION_MISMATCH' ||
    errorCode === 'URL_EXPIRED'
  ) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  if (
    /NO_PROGRESS_EXHAUSTED|OPFS_LOCKED|OPFS_CAPABILITY|CACHE_VERSION_MISMATCH|URL_EXPIRED|source_unavailable|safe_mode|offline_volatile_url_expired|video_download_http_(401|403|404|410|470)|resolve_offline_http_(401|403|404|409|410)|video_download_invalid_content_type|video_download_too_small_|video_download_not_media_payload|video_stream_unresolved|item_not_saveable_video|QuotaExceededError|AbortError/i.test(
      msg,
    )
  ) {
    return false;
  }
  if ((err as { name?: string })?.name === 'AbortError') {
    return false;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return /NETWORK_TRANSIENT|video_stream_timeout|video_chunk_timeout|Failed to fetch|NetworkError|Load failed|fetch failed|video_download_http_5\d\d|video_download_http_429|resolve_offline_http_5\d\d|resolve_offline_http_429|connection|timeout|network/i.test(
    msg,
  );
}

export async function removeTimelinePlaylistOffline(playlistId: string): Promise<void> {
  removePendingPlaylistQueue(playlistId);
  const manifests = listOfflineTimelinePlaylists();
  const target = manifests.find((pl) => pl.id === playlistId);
  if (!target) return;
  const remaining = manifests.filter((pl) => pl.id !== playlistId);
  // Keep video bytes if another offline playlist still references the same offlineVideoId.
  const referencedElsewhere = new Set<string>();
  for (const pl of remaining) {
    for (const it of pl.items) referencedElsewhere.add(it.offlineVideoId);
  }
  for (const it of target.items) {
    if (!referencedElsewhere.has(it.offlineVideoId)) {
      await removeOfflineVideo(it.offlineVideoId).catch(() => undefined);
      removeOfflineTimelineWatchMeta(it.offlineVideoId);
    }
  }
  writeOfflineTimelinePlaylists(remaining);
}

// Resolution, HLS/DASH remux fallback, volatile CDN renewal, and error classification
// are owned exclusively by videoOfflineDb.ts (INV-019).

function buildProxiedThumbnailUrl(rawThumb?: string, referer?: string): string {
  const clean = (rawThumb || '').trim();
  if (!clean) return '';
  if (clean.startsWith('blob:') || clean.startsWith('data:') || clean.startsWith('/api/proxy-image')) {
    return clean;
  }
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    const refPart = referer ? `&referer=${encodeURIComponent(referer)}` : '';
    return `/api/proxy-image?url=${encodeURIComponent(clean)}${refPart}`;
  }
  return clean;
}

export async function hydrateOfflineTimelineThumbnails(offlineIds: string[]): Promise<{
  urls: Record<string, string>;
  revokeAll: () => void;
}> {
  const urls: Record<string, string> = {};
  const created: string[] = [];
  await Promise.all(
    offlineIds.map(async (id) => {
      try {
        const thumb = await getOfflineVideoThumbnailBlob(id);
        if (thumb && thumb.size > 0) {
          const u = URL.createObjectURL(thumb);
          urls[id] = u;
          created.push(u);
        }
      } catch {
        // Ignore individual thumbnail hydration failure.
      }
    }),
  );
  return {
    urls,
    revokeAll: () => {
      for (const u of created) URL.revokeObjectURL(u);
    },
  };
}

export function parseDurationTextToSeconds(raw?: string | number | null): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const val = Number(clean);
    return val > 0 ? Math.round(val) : undefined;
  }
  const parts = clean.split(':').map((p) => Number(p.trim()));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return undefined;
  }
  if (parts.length === 2) {
    const total = parts[0] * 60 + parts[1];
    return total > 0 ? Math.round(total) : undefined;
  }
  const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
  return total > 0 ? Math.round(total) : undefined;
}

function buildOfflineVideoItem(
  item: LibraryMediaItem,
  offlineVideoId: string,
  proxyUrl: string,
  thumbnailUrl?: string,
  playlistName?: string,
): VideoItem {
  const safeFolder = playlistName ? `Playlist: ${playlistName}` : 'Timeline Playlists';
  const ext = item.kind === 'gif' ? 'gif' : 'mp4';
  const proxiedThumb = buildProxiedThumbnailUrl(
    thumbnailUrl || item.thumbnailUrl || '',
    item.sourceUrl || item.creatorUrl,
  );
  const durationSeconds = parseDurationTextToSeconds(item.duration);
  return {
    id: offlineVideoId,
    title: item.title || 'Timeline Video',
    filename: `${offlineVideoId}.${ext}`,
    folder: safeFolder,
    relPath: `${safeFolder}/${offlineVideoId}.${ext}`,
    fileSizeBytes: 0,
    format: ext,
    isFavorite: false,
    streamUrl: proxyUrl,
    downloadUrl: proxyUrl,
    thumbnailUrl: proxiedThumb,
    sourceUrl: item.sourceUrl || '',
    sourceOrigin: 'web',
    durationSeconds,
    createdAt: new Date(item.addedAt || Date.now()).toISOString(),
  };
}

export async function saveTimelineItemOffline(
  item: LibraryMediaItem,
  playlist?: Pick<LibraryPlaylist, 'id' | 'name' | 'description' | 'coverUrl'>,
  onProgress?: (percent: number) => void,
  options?: { quality?: OfflineVideoQuality; signal?: AbortSignal },
): Promise<string> {
  if (!isTimelinePlaylistSaveableItem(item)) {
    throw new Error('item_not_saveable_video');
  }
  const offlineVideoId = timelineOfflineVideoId(item);
  const signal = options?.signal;
  if (signal?.aborted) {
    cancelOfflineVideoSave(offlineVideoId);
    throw new DOMException('Save cancelled', 'AbortError');
  }
  const onAbort = () => {
    cancelOfflineVideoSave(offlineVideoId);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const initialStream = (item.qualities?.[0]?.streamUrl || item.videoUrl || item.masterHlsUrl || '').trim();
  const videoItem = buildOfflineVideoItem(
    item,
    offlineVideoId,
    initialStream,
    item.thumbnailUrl,
    playlist?.name,
  );
  videoItem.storageLocation = 'stream_url';
  try {
    await saveVideoOffline(videoItem, onProgress, options?.quality ? { quality: options.quality } : undefined);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  if (playlist) {
    upsertManifestItem(playlist, item, offlineVideoId);
  }

  // Awaited sequential metadata/avatar/comments capture AFTER video bytes finish (AUD-02/AUD-05)
  if (!signal?.aborted) {
    await captureAndPersistOfflineWatchMeta(item, offlineVideoId, { playlist, signal }).catch(() => null);
  }

  if (playlist && !activePlaylistRuns.has(playlist.id)) {
    markPendingQueueItemCompleted(playlist.id, offlineVideoId);
  }
  return offlineVideoId;
}

const activePlaylistRuns = new Map<string, Promise<BatchOfflineResult>>();
let resumePlaylistQueuesPromise: Promise<number> | null = null;
let timelinePlaylistAutoResumeCleanup: (() => void) | null = null;

function emitPlaylistQueueNotification(
  playlistName: string,
  stats: { completed: number; failed: number; pendingRemaining: number; total: number },
  options: { isAutoResume: boolean; madeProgress: boolean },
): void {
  const { completed, failed, pendingRemaining, total } = stats;
  if (total <= 0) return;
  const isEn = getActivityLanguage() === 'en-US';
  const label = playlistName || (isEn ? 'Playlist' : 'Playlist');

  if (pendingRemaining === 0 && failed === 0) {
    emitBackgroundNotification({
      type: 'success',
      title: isEn ? 'Playlist saved offline' : 'Playlist salva offline',
      message: isEn
        ? `"${label}" (${completed}/${total}) is ready offline.`
        : `"${label}" (${completed}/${total}) está pronta offline.`,
      linkViewId: 'videos',
      category: 'local',
    });
    return;
  }

  if (pendingRemaining === 0 && completed > 0 && failed > 0) {
    emitBackgroundNotification({
      type: 'warning',
      title: isEn ? 'Playlist partially saved' : 'Playlist salva parcialmente',
      message: isEn
        ? `"${label}": ${completed} of ${total} videos saved (${failed} failed).`
        : `"${label}": ${completed} de ${total} vídeos salvos (${failed} falharam).`,
      linkViewId: 'videos',
      category: 'local',
    });
    return;
  }

  if (pendingRemaining === 0 && completed === 0 && failed > 0) {
    emitBackgroundNotification({
      type: 'error',
      title: isEn ? 'Failed to save playlist offline' : 'Falha ao salvar playlist offline',
      message: isEn
        ? `"${label}": could not save videos (${failed} failed).`
        : `"${label}": não foi possível salvar os vídeos (${failed} falharam).`,
      linkViewId: 'videos',
      category: 'local',
    });
    return;
  }

  // Pending items remain after transient interruption: avoid spamming on silent background retries.
  if (options.isAutoResume && !options.madeProgress) {
    return;
  }
  emitBackgroundNotification({
    type: 'warning',
    title: isEn ? 'Playlist download paused' : 'Download da playlist pausado',
    message: isEn
      ? `"${label}": ${completed} of ${total} completed. It will resume automatically.`
      : `"${label}": ${completed} de ${total} concluídos. A retomada ocorrerá automaticamente.`,
    linkViewId: 'videos',
    category: 'local',
  });
}

async function runPlaylistOfflineQueue(
  playlist: Pick<LibraryPlaylist, 'id' | 'name' | 'description' | 'coverUrl'>,
  candidates: LibraryMediaItem[],
  options: {
    existingEntry?: PendingPlaylistOfflineQueueEntry;
    onProgress?: (progress: BatchOfflineProgress) => void;
    signal?: AbortSignal;
    isAutoResume: boolean;
    quality?: OfflineVideoQuality;
  },
): Promise<BatchOfflineResult> {
  const { existingEntry, onProgress, signal, isAutoResume } = options;
  const chosenQuality = options.quality ?? existingEntry?.quality;
  const total = candidates.length;
  const savedIds: string[] = [];
  const failedItems: Array<{ key: string; title: string; error: string }> = [];

  if (total === 0) {
    removePendingPlaylistQueue(playlist.id);
    return { savedIds, failedItems, cancelled: false };
  }

  let existingIds = new Set<string>();
  try {
    existingIds = await getOfflineTimelineVideoIds();
  } catch {
    existingIds = new Set<string>();
  }

  const now = Date.now();
  const prevByKey = new Map<string, PendingPlaylistOfflineQueueItem>();
  if (existingEntry) {
    for (const prev of existingEntry.items) {
      prevByKey.set(prev.key, prev);
    }
  }

  const queueItems: PendingPlaylistOfflineQueueItem[] = candidates.map((item) => {
    const offlineId = timelineOfflineVideoId(item);
    const prev = prevByKey.get(item.key);
    const alreadyOffline = existingIds.has(offlineId);
    const initialStatus: PendingPlaylistItemStatus = alreadyOffline
      ? 'completed'
      : isAutoResume && prev?.status === 'failed'
        ? 'failed'
        : 'pending';
    return {
      key: item.key,
      offlineVideoId: offlineId,
      status: initialStatus,
      error: initialStatus === 'failed' ? prev?.error : undefined,
      updatedAt: now,
      item: sanitizeQueueMediaItem(item),
    };
  });

  const queueEntry: PendingPlaylistOfflineQueueEntry = {
    playlistId: playlist.id,
    name: playlist.name || existingEntry?.name || 'Playlist',
    description: playlist.description ?? existingEntry?.description ?? '',
    coverUrl: playlist.coverUrl || existingEntry?.coverUrl || '',
    items: queueItems,
    startedAt: existingEntry?.startedAt ?? now,
    updatedAt: now,
    pausedByUser: false,
    quality: chosenQuality,
  };
  upsertPendingPlaylistQueue(queueEntry);

  const persistProgress = () => {
    queueEntry.updatedAt = Date.now();
    upsertPendingPlaylistQueue(queueEntry);
  };

  let completed = 0;
  let failed = 0;
  let cancelled = false;
  let newlyCompleted = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const item = candidates[i];
    const qItem = queueItems[i];
    const offlineId = qItem.offlineVideoId;
    const title = item.title || item.id || 'Video';

    onProgress?.({
      completed,
      failed,
      total,
      currentIndex: i,
      currentTitle: title,
      currentPercent: existingIds.has(offlineId) ? 100 : 0,
      currentItemKey: item.key,
      done: false,
      cancelled: false,
    });

    if (existingIds.has(offlineId)) {
      upsertManifestItem(playlist, item, offlineId);
      const existingMeta = await readOfflineWatchMetaRecord(offlineId, item.sourceUrl).catch(() => null);
      const needsMetaBackfill =
        !existingMeta ||
        (existingMeta.metaStatus !== 'complete' &&
          existingMeta.metaStatus !== 'unsupported' &&
          (!existingMeta.metaNextRetryAt || existingMeta.metaNextRetryAt <= Date.now()));
      if (needsMetaBackfill && !signal?.aborted && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        await captureAndPersistOfflineWatchMeta(item, offlineId, { playlist, signal }).catch(() => null);
      }
      qItem.status = 'completed';
      qItem.error = undefined;
      qItem.updatedAt = Date.now();
      persistProgress();
      savedIds.push(offlineId);
      completed += 1;
      continue;
    }

    if (isAutoResume && qItem.status === 'failed') {
      failed += 1;
      failedItems.push({
        key: item.key,
        title,
        error: qItem.error || 'previous_failure',
      });
      continue;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      qItem.status = 'pending';
      qItem.updatedAt = Date.now();
      persistProgress();
      break;
    }

    qItem.status = 'pending';
    qItem.updatedAt = Date.now();
    persistProgress();

    try {
      const savedId = await saveTimelineItemOffline(
        item,
        playlist,
        (pct) => {
          onProgress?.({
            completed,
            failed,
            total,
            currentIndex: i,
            currentTitle: title,
            currentPercent: pct,
            currentItemKey: item.key,
            done: false,
            cancelled: false,
          });
        },
        {
          ...(chosenQuality ? { quality: chosenQuality } : {}),
          signal,
        },
      );
      if (signal?.aborted) {
        cancelled = true;
        existingIds.add(savedId);
        savedIds.push(savedId);
        completed += 1;
        newlyCompleted += 1;
        break;
      }
      existingIds.add(savedId);
      savedIds.push(savedId);
      qItem.status = 'completed';
      qItem.error = undefined;
      qItem.updatedAt = Date.now();
      persistProgress();
      completed += 1;
      newlyCompleted += 1;
    } catch (err) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      if (err instanceof OfflineVideoPausedError || (err as { name?: string })?.name === 'OfflineVideoPausedError') {
        // Non-fatal pause: keep item pending and pause queue cleanly without deadlocking.
        qItem.status = 'pending';
        qItem.updatedAt = Date.now();
        queueEntry.pausedByUser = true;
        persistProgress();
        cancelled = true;
        break;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isTransientQueueError(err)) {
        qItem.status = 'pending';
        qItem.error = errMsg;
        qItem.updatedAt = Date.now();
        persistProgress();
        failed += 1;
        failedItems.push({ key: item.key, title, error: errMsg });
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          break;
        }
      } else {
        qItem.status = 'failed';
        qItem.error = errMsg;
        qItem.updatedAt = Date.now();
        persistProgress();
        failed += 1;
        failedItems.push({ key: item.key, title, error: errMsg });
      }
    }
  }

  const pendingRemaining = queueItems.filter((it) => it.status === 'pending').length;
  const totalCompleted = queueItems.filter((it) => it.status === 'completed').length;
  const totalFailed = queueItems.filter((it) => it.status === 'failed').length;

  if (pendingRemaining === 0 && totalFailed === 0) {
    removePendingPlaylistQueue(playlist.id);
  } else if (cancelled && !queueEntry.pausedByUser) {
    removePendingPlaylistQueue(playlist.id);
  } else {
    persistProgress();
  }

  if (!cancelled) {
    emitPlaylistQueueNotification(
      queueEntry.name,
      {
        completed: totalCompleted,
        failed: totalFailed,
        pendingRemaining,
        total,
      },
      { isAutoResume, madeProgress: newlyCompleted > 0 },
    );
  }

  onProgress?.({
    completed,
    failed,
    total,
    currentIndex: Math.min(total - 1, completed + failed),
    currentTitle: '',
    currentPercent: 100,
    currentItemKey: '',
    done: true,
    cancelled,
  });

  return { savedIds, failedItems, cancelled };
}

export function saveTimelinePlaylistOffline(
  playlist: LibraryPlaylist,
  itemsOverride?: LibraryMediaItem[],
  onProgress?: (progress: BatchOfflineProgress) => void,
  signal?: AbortSignal,
  options?: { quality?: OfflineVideoQuality },
): Promise<BatchOfflineResult> {
  const existingRun = activePlaylistRuns.get(playlist.id);
  if (existingRun) {
    return existingRun;
  }
  const candidates = (itemsOverride ?? playlist.items).filter(isTimelinePlaylistSaveableItem);
  if (candidates.length === 0) {
    removePendingPlaylistQueue(playlist.id);
    return Promise.resolve({ savedIds: [], failedItems: [], cancelled: false });
  }
  const run = runPlaylistOfflineQueue(playlist, candidates, {
    onProgress,
    signal,
    isAutoResume: false,
    quality: options?.quality,
  });
  activePlaylistRuns.set(playlist.id, run);
  void run.finally(() => {
    if (activePlaylistRuns.get(playlist.id) === run) {
      activePlaylistRuns.delete(playlist.id);
    }
  });
  return run;
}

export function retryFailedPlaylistOffline(
  playlistId: string,
  options?: {
    onProgress?: (progress: BatchOfflineProgress) => void;
    signal?: AbortSignal;
    quality?: OfflineVideoQuality;
  },
): Promise<BatchOfflineResult> {
  const existingRun = activePlaylistRuns.get(playlistId);
  if (existingRun) {
    return existingRun;
  }
  const entry = readPendingPlaylistQueueMap()[playlistId];
  if (!entry) {
    return Promise.resolve({ savedIds: [], failedItems: [], cancelled: false });
  }
  const candidates = entry.items
    .filter((it) => it.status === 'failed' || it.status === 'pending')
    .map((it) => it.item)
    .filter(isTimelinePlaylistSaveableItem);
  if (candidates.length === 0) {
    return Promise.resolve({ savedIds: [], failedItems: [], cancelled: false });
  }
  const resetEntry: PendingPlaylistOfflineQueueEntry = {
    ...entry,
    pausedByUser: false,
    items: entry.items.map((it) =>
      it.status === 'failed' ? { ...it, status: 'pending', error: undefined, updatedAt: Date.now() } : it,
    ),
  };
  upsertPendingPlaylistQueue(resetEntry);
  const run = runPlaylistOfflineQueue(
    {
      id: resetEntry.playlistId,
      name: resetEntry.name,
      description: resetEntry.description,
      coverUrl: resetEntry.coverUrl,
    },
    resetEntry.items.map((it) => it.item).filter(isTimelinePlaylistSaveableItem),
    {
      existingEntry: resetEntry,
      onProgress: options?.onProgress,
      signal: options?.signal,
      isAutoResume: false,
      quality: options?.quality ?? resetEntry.quality,
    },
  );
  activePlaylistRuns.set(playlistId, run);
  void run.finally(() => {
    if (activePlaylistRuns.get(playlistId) === run) {
      activePlaylistRuns.delete(playlistId);
    }
  });
  return run;
}

export function resumePendingPlaylistOfflineQueues(): Promise<number> {
  if (resumePlaylistQueuesPromise) {
    return resumePlaylistQueuesPromise;
  }
  const sweep = (async (): Promise<number> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 0;
    }
    const entries = getPendingPlaylistOfflineQueues().filter(
      (entry) =>
        entry.pausedByUser !== true &&
        !activePlaylistRuns.has(entry.playlistId) &&
        entry.items.some((it) => it.status === 'pending'),
    );
    let resumed = 0;
    for (const entry of entries) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break;
      }
      if (activePlaylistRuns.has(entry.playlistId)) {
        continue;
      }
      const candidates = entry.items.map((it) => it.item).filter(isTimelinePlaylistSaveableItem);
      if (candidates.length === 0) {
        removePendingPlaylistQueue(entry.playlistId);
        continue;
      }
      resumed += 1;
      const run = runPlaylistOfflineQueue(
        {
          id: entry.playlistId,
          name: entry.name,
          description: entry.description,
          coverUrl: entry.coverUrl,
        },
        candidates,
        {
          existingEntry: entry,
          isAutoResume: true,
          quality: entry.quality,
        },
      );
      activePlaylistRuns.set(entry.playlistId, run);
      try {
        await run;
      } finally {
        if (activePlaylistRuns.get(entry.playlistId) === run) {
          activePlaylistRuns.delete(entry.playlistId);
        }
      }
    }
    return resumed;
  })();

  resumePlaylistQueuesPromise = sweep;
  void sweep.finally(() => {
    if (resumePlaylistQueuesPromise === sweep) {
      resumePlaylistQueuesPromise = null;
    }
  });
  return sweep;
}

let activeBackfillPromise: Promise<number> | null = null;

function domainKeyFromUrl(url?: string): string {
  if (!url) return 'default';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^(?:www|m)\./, '') || 'default';
  } catch {
    return 'default';
  }
}

export function scheduleOfflineWatchMetaBackfill(options?: {
  force?: boolean;
  playlistId?: string;
}): Promise<number> {
  if (activeBackfillPromise) return activeBackfillPromise;
  const run = (async (): Promise<number> => {
    if (isSafeModeLocked()) return 0;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 0;
    const manifests = listOfflineTimelinePlaylists().filter(
      (pl) => !options?.playlistId || pl.id === options.playlistId,
    );
    if (manifests.length === 0) return 0;

    const existingMetas = await listAllOfflineWatchMeta().catch(() => []);
    const metaById = new Map(existingMetas.map((m) => [m.offlineVideoId, m]));
    const now = Date.now();
    const seenIds = new Set<string>();
    const targets: Array<{ playlist: OfflineTimelinePlaylistManifest; item: OfflineTimelinePlaylistItem }> = [];

    for (const pl of manifests) {
      for (const it of pl.items) {
        if (!it.offlineVideoId || seenIds.has(it.offlineVideoId)) continue;
        seenIds.add(it.offlineVideoId);
        const existing = metaById.get(it.offlineVideoId);
        if (!existing) {
          targets.push({ playlist: pl, item: it });
          continue;
        }
        if (existing.metaStatus === 'complete' || existing.metaStatus === 'unsupported') continue;
        if (!options?.force) {
          if (existing.metaAttemptCount >= MAX_BACKFILL_ATTEMPTS) continue;
          if (existing.metaNextRetryAt && existing.metaNextRetryAt > now) continue;
        }
        targets.push({ playlist: pl, item: it });
      }
    }

    if (targets.length === 0) return 0;

    let updated = 0;
    const lastDomainHit = new Map<string, number>();
    for (const target of targets) {
      if (isSafeModeLocked()) break;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      const domain = domainKeyFromUrl(target.item.sourceUrl);
      const prevHit = lastDomainHit.get(domain);
      if (prevHit) {
        const jitter = 800 + Math.floor(Math.random() * 700);
        const waitMs = Math.max(0, prevHit + jitter - Date.now());
        if (waitMs > 0) {
          await new Promise((r) => globalThis.setTimeout(r, waitMs));
        }
      }
      if (isSafeModeLocked() || (typeof navigator !== 'undefined' && navigator.onLine === false)) break;
      lastDomainHit.set(domain, Date.now());
      const res = await captureAndPersistOfflineWatchMeta(target.item, target.item.offlineVideoId, {
        playlist: target.playlist,
      }).catch(() => null);
      if (res) updated += 1;
    }
    return updated;
  })();

  activeBackfillPromise = run.finally(() => {
    if (activeBackfillPromise === run) {
      activeBackfillPromise = null;
    }
  });
  return activeBackfillPromise;
}

export function initTimelinePlaylistAutoResume(): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  if (timelinePlaylistAutoResumeCleanup) {
    return timelinePlaylistAutoResumeCleanup;
  }

  const triggerAll = () => {
    void resumePendingPlaylistOfflineQueues();
    void scheduleOfflineWatchMetaBackfill();
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerAll();
    }
  };
  const onResumeTrigger = () => {
    triggerAll();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pageshow', onResumeTrigger);
  window.addEventListener('focus', onResumeTrigger);
  window.addEventListener('online', onResumeTrigger);

  const cleanup = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pageshow', onResumeTrigger);
    window.removeEventListener('focus', onResumeTrigger);
    window.removeEventListener('online', onResumeTrigger);
    if (timelinePlaylistAutoResumeCleanup === cleanup) {
      timelinePlaylistAutoResumeCleanup = null;
    }
  };
  timelinePlaylistAutoResumeCleanup = cleanup;

  if (
    (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  ) {
    triggerAll();
  }

  return cleanup;
}
