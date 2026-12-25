import type { LibraryMediaItem, LibraryPlaylist } from './profileHubLibraryModel';
import { resolveApiUrl } from './apiBase';
import {
  getOfflineVideoBlobs,
  listOfflineVideoIds,
  removeOfflineVideo,
  saveVideoOffline,
} from './videoOfflineDb';
import { fetchWatchVideoDetails, type WatchVideoDetails } from './profileHubWatchApi';
import { fetchProfileHubComments, type SourceTimelineComment } from './profileHubComments';
import type { VideoItem } from '../types';

export const OFFLINE_TIMELINE_PLAYLISTS_KEY = 'imagex_offline_timeline_playlists_v1';
export const OFFLINE_TIMELINE_WATCH_META_KEY = 'imagex_offline_timeline_watch_meta_v1';
export const TIMELINE_PLAYLIST_OFFLINE_CHANGED_EVENT = 'imagex:timeline-playlist-offline-changed';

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

export async function removeTimelineItemOffline(
  itemOrOfflineId: string | Pick<LibraryMediaItem, 'key' | 'id' | 'sourceUrl'>,
  playlistId?: string,
): Promise<void> {
  const offlineVideoId =
    typeof itemOrOfflineId === 'string' ? itemOrOfflineId : timelineOfflineVideoId(itemOrOfflineId);
  await removeOfflineVideo(offlineVideoId).catch(() => undefined);
  removeOfflineTimelineWatchMeta(offlineVideoId);
  const manifests = listOfflineTimelinePlaylists();
  const next = manifests
    .map((pl) => {
      if (playlistId && pl.id !== playlistId) return pl;
      const items = pl.items.filter((it) => it.offlineVideoId !== offlineVideoId);
      if (items.length === pl.items.length) return pl;
      return { ...pl, items, updatedAt: Date.now() };
    })
    .filter((pl) => pl.items.length > 0);
  writeOfflineTimelinePlaylists(next);
}

export async function removeTimelinePlaylistOffline(playlistId: string): Promise<void> {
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

async function resolveDownloadSource(item: LibraryMediaItem): Promise<{
  proxyUrl: string;
  mimeType: string;
  thumbnailUrl?: string;
}> {
  const rawCandidate =
    item.qualities?.[0]?.streamUrl ||
    item.videoUrl ||
    item.masterHlsUrl ||
    '';
  // Unwrap any relative /api/proxy-video-stream?url=... stored in playlist snapshots
  let candidateStream = rawCandidate;
  for (let i = 0; i < 4 && candidateStream.startsWith('/api/proxy-video-stream') && candidateStream.includes('url='); i += 1) {
    try {
      const qs = new URL(candidateStream, 'http://localhost').searchParams.get('url');
      if (!qs) break;
      candidateStream = qs;
    } catch {
      break;
    }
  }
  const pageUrl = item.sourceUrl || (candidateStream.startsWith('http') ? candidateStream : '');
  const streamForApi = candidateStream.startsWith('https://') ? candidateStream : null;

  const endpoint = resolveApiUrl('/api/profile-hub/timeline/resolve-offline-video');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      video_id: item.id || timelineOfflineVideoId(item),
      video_url: pageUrl,
      profile_url: item.creatorUrl || pageUrl,
      profile_name: item.creatorName || item.creatorHandle || 'Creator',
      title: item.title || 'Video',
      thumbnail_url: item.thumbnailUrl || null,
      stream_url: streamForApi,
    }),
  });
  if (!res.ok) {
    throw new Error(`resolve_offline_http_${res.status}`);
  }
  const data = await res.json();
  if (!data?.proxy_url || typeof data.proxy_url !== 'string') {
    throw new Error('video_stream_unresolved');
  }
  return {
    proxyUrl: data.proxy_url,
    mimeType: typeof data.mime_type === 'string' ? data.mime_type : 'video/mp4',
    thumbnailUrl: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : item.thumbnailUrl,
  };
}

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
        const blobs = await getOfflineVideoBlobs(id);
        if (blobs?.thumbnail && blobs.thumbnail.size > 0) {
          const u = URL.createObjectURL(blobs.thumbnail);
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
    createdAt: new Date(item.addedAt || Date.now()).toISOString(),
  };
}

export async function saveTimelineItemOffline(
  item: LibraryMediaItem,
  playlist?: Pick<LibraryPlaylist, 'id' | 'name' | 'description' | 'coverUrl'>,
  onProgress?: (percent: number) => void,
): Promise<string> {
  if (!isTimelinePlaylistSaveableItem(item)) {
    throw new Error('item_not_saveable_video');
  }
  const offlineVideoId = timelineOfflineVideoId(item);
  const resolved = await resolveDownloadSource(item);
  const videoItem = buildOfflineVideoItem(
    item,
    offlineVideoId,
    resolved.proxyUrl,
    resolved.thumbnailUrl,
    playlist?.name,
  );
  await saveVideoOffline(videoItem, onProgress);

  // Best-effort offline cache of creator avatar, watch details, and comments (never fails the saved video)
  void (async () => {
    const metaController = new AbortController();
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
      const avatarUrl = details?.author_avatar_url || item.creatorAvatar;
      const creatorAvatarDataUrl = await fetchImageAsDataUrl(
        avatarUrl,
        details?.author_url || item.creatorUrl || item.sourceUrl,
      );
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
    }
  })();

  if (playlist) {
    upsertManifestItem(playlist, item, offlineVideoId);
  }
  return offlineVideoId;
}

export async function saveTimelinePlaylistOffline(
  playlist: LibraryPlaylist,
  itemsOverride?: LibraryMediaItem[],
  onProgress?: (progress: BatchOfflineProgress) => void,
  signal?: AbortSignal,
): Promise<BatchOfflineResult> {
  const candidates = (itemsOverride ?? playlist.items).filter(isTimelinePlaylistSaveableItem);
  const total = candidates.length;
  const savedIds: string[] = [];
  const failedItems: Array<{ key: string; title: string; error: string }> = [];

  if (total === 0) {
    return { savedIds, failedItems, cancelled: false };
  }

  let existingIds = new Set<string>();
  try {
    existingIds = await getOfflineTimelineVideoIds();
  } catch {
    existingIds = new Set<string>();
  }

  let completed = 0;
  let failed = 0;
  let cancelled = false;

  for (let i = 0; i < candidates.length; i += 1) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const item = candidates[i];
    const offlineId = timelineOfflineVideoId(item);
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
      savedIds.push(offlineId);
      completed += 1;
      continue;
    }

    try {
      const savedId = await saveTimelineItemOffline(item, playlist, (pct) => {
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
      });
      existingIds.add(savedId);
      savedIds.push(savedId);
      completed += 1;
    } catch (err) {
      failed += 1;
      failedItems.push({
        key: item.key,
        title,
        error: err instanceof Error ? err.message : String(err),
      });
    }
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
