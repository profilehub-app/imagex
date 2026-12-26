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
import { fetchWatchVideoDetails, type WatchVideoDetails } from './profileHubWatchApi';
import { fetchProfileHubComments, type SourceTimelineComment } from './profileHubComments';
import type { OfflineVideoQuality, VideoItem } from '../types';

export const OFFLINE_TIMELINE_PLAYLISTS_KEY = 'imagex_offline_timeline_playlists_v1';
export const OFFLINE_TIMELINE_WATCH_META_KEY = 'imagex_offline_timeline_watch_meta_v1';
export const PENDING_PLAYLIST_OFFLINE_QUEUE_KEY = 'imagex_pending_playlist_offline_queue_v1';
export const TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT = 'imagex:timeline-playlist-offline-changed';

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

function readAllOfflineWatchMeta(): Record<string, OfflineTimelineWatchMeta> {
  try {
    const raw = localStorage.getItem(OFFLINE_TIMELINE_WATCH_META_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, OfflineTimelineWatchMeta>)
      : {};
  } catch {
    return {};
  }
}

function writeAllOfflineWatchMeta(map: Record<string, OfflineTimelineWatchMeta>): void {
  try {
    localStorage.setItem(OFFLINE_TIMELINE_WATCH_META_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota/storage errors.
  }
}

export function getOfflineTimelineWatchMeta(
  offlineVideoId?: string | null,
  sourceUrl?: string | null,
): OfflineTimelineWatchMeta | null {
  const map = readAllOfflineWatchMeta();
  if (offlineVideoId && map[offlineVideoId]) return map[offlineVideoId];
  const cleanSrc = (sourceUrl || '').trim();
  if (cleanSrc) {
    for (const entry of Object.values(map)) {
      if (entry && entry.sourceUrl === cleanSrc) return entry;
    }
  }
  return null;
}

export function saveOfflineTimelineWatchMeta(meta: OfflineTimelineWatchMeta): void {
  const map = readAllOfflineWatchMeta();
  map[meta.offlineVideoId] = meta;
  writeAllOfflineWatchMeta(map);
}

export function removeOfflineTimelineWatchMeta(offlineVideoId: string): void {
  const map = readAllOfflineWatchMeta();
  if (!(offlineVideoId in map)) return;
  delete map[offlineVideoId];
  writeAllOfflineWatchMeta(map);
}

async function fetchImageAsDataUrl(rawUrl?: string | null, referer?: string): Promise<string | undefined> {
  const clean = (rawUrl || '').trim();
  if (!clean) return undefined;
  if (clean.startsWith('data:image/')) return clean;
  const proxied = buildProxiedThumbnailUrl(clean, referer);
  if (!proxied) return undefined;
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(resolveApiUrl(proxied), {
      cache: 'force-cache',
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const blob = await res.blob();
    if (!blob.size || blob.size > 256 * 1024 || !blob.type.startsWith('image/')) {
      return undefined;
    }
    return await new Promise<string | undefined>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
      reader.onerror = () => resolve(undefined);
      reader.readAsDataURL(blob);
    });
  } catch {
    return undefined;
  } finally {
    globalThis.clearTimeout(timer);
  }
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

  // Best-effort offline cache of creator avatar, watch details, and comments (never fails the saved video)
  const metaEpoch = invalidateOfflineWatchMetaFetch(offlineVideoId);
  const metaController = new AbortController();
  activeWatchMetaControllers.set(offlineVideoId, metaController);
  void (async () => {
    const metaTimer = globalThis.setTimeout(() => metaController.abort(), 10000);
    let details: WatchVideoDetails | null = null;
    let comments: SourceTimelineComment[] | undefined;
    let commentsReportedTotal: number | null = null;
    try {
      const sourceUrl = (item.sourceUrl || '').trim();
      if (sourceUrl && sourceUrl.startsWith('http')) {
        const [detailsRes, commentsRes] = await Promise.allSettled([
          fetchWatchVideoDetails(sourceUrl, metaController.signal),
          fetchProfileHubComments(sourceUrl, metaController.signal),
        ]);
        if (detailsRes.status === 'fulfilled') {
          details = detailsRes.value;
        }
        if (commentsRes.status === 'fulfilled' && commentsRes.value.status === 'ready') {
          comments = commentsRes.value.comments.slice(0, 60);
          commentsReportedTotal = commentsRes.value.reported_total;
        }
      }
      if (metaController.signal.aborted || watchMetaEpochs.get(offlineVideoId) !== metaEpoch) {
        return;
      }
      const avatarUrl = details?.author_avatar_url || item.creatorAvatar;
      const creatorAvatarDataUrl = await fetchImageAsDataUrl(
        avatarUrl,
        details?.author_url || item.creatorUrl || item.sourceUrl,
      );
      if (metaController.signal.aborted || watchMetaEpochs.get(offlineVideoId) !== metaEpoch) {
        return;
      }
      saveOfflineTimelineWatchMeta({
        offlineVideoId,
        sourceUrl: item.sourceUrl || undefined,
        creatorName: details?.author_name || item.creatorName || undefined,
        creatorUrl: details?.author_url || item.creatorUrl || undefined,
        creatorAvatarDataUrl,
        details,
        comments,
        commentsReportedTotal,
        savedAt: Date.now(),
      });
    } catch {
      // Keep the saved offline video even if optional metadata/comments fail.
    } finally {
      globalThis.clearTimeout(metaTimer);
      if (activeWatchMetaControllers.get(offlineVideoId) === metaController) {
        activeWatchMetaControllers.delete(offlineVideoId);
      }
    }
  })();

  if (playlist) {
    upsertManifestItem(playlist, item, offlineVideoId);
    if (!activePlaylistRuns.has(playlist.id)) {
      markPendingQueueItemCompleted(playlist.id, offlineVideoId);
    }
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

export function initTimelinePlaylistAutoResume(): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  if (timelinePlaylistAutoResumeCleanup) {
    return timelinePlaylistAutoResumeCleanup;
  }

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void resumePendingPlaylistOfflineQueues();
    }
  };
  const onResumeTrigger = () => {
    void resumePendingPlaylistOfflineQueues();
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
    void resumePendingPlaylistOfflineQueues();
  }

  return cleanup;
}
