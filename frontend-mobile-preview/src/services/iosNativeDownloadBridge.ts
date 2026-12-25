/**
 * Zero-dependency TypeScript bridge for the native iOS Capacitor plugin
 * `ImageXBackgroundDownload` (`ios-wrapper/ios/App/App/BackgroundDownloadPlugin.swift`).
 *
 * Uses dynamic lookup on `globalThis.Capacitor?.Plugins?.ImageXBackgroundDownload`
 * so the shared web/PWA bundle stays lightweight with zero new npm dependencies
 * and degrades cleanly on standard browsers.
 */

import type { LibraryMediaItem } from './profileHubLibraryModel';
import {
  timelineOfflineVideoId,
  type OfflineTimelinePlaylistItem,
  type OfflineTimelinePlaylistManifest,
} from './timelinePlaylistOffline';

export type NativeDownloadStatusState =
  | 'pending'
  | 'resolving'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface NativeDownloadItemPayload {
  key: string;
  id: string;
  offlineVideoId: string;
  kind: 'video' | 'gif';
  title: string;
  sourceUrl?: string;
  thumbnailUrl?: string;
  streamUrl?: string;
  creatorName?: string;
  creatorHandle?: string;
  creatorAvatar?: string;
  creatorUrl?: string;
  platform?: string;
  duration?: string;
  resolution?: string;
}

export interface NativeEnqueuePlaylistInput {
  playlistId: string;
  name?: string;
  description?: string;
  coverUrl?: string;
  items: Array<LibraryMediaItem | NativeDownloadItemPayload>;
  serverBaseUrl: string;
  discreetLockScreen?: boolean;
  language?: 'pt-BR' | 'en-US';
}

export interface NativeEnqueueItemInput {
  item: LibraryMediaItem | NativeDownloadItemPayload;
  playlistId?: string;
  playlistName?: string;
  playlistDescription?: string;
  playlistCoverUrl?: string;
  serverBaseUrl: string;
  discreetLockScreen?: boolean;
  language?: 'pt-BR' | 'en-US';
}

export interface NativeDownloadTarget {
  offlineVideoId?: string;
  playlistId?: string;
}

export interface NativeDownloadRecordStatus {
  offlineVideoId: string;
  playlistId?: string;
  status: NativeDownloadStatusState;
  title: string;
  receivedBytes: number;
  expectedTotalBytes: number;
  percent: number;
  localFileName?: string;
  mimeType?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface NativeDownloadStatusResult {
  available: boolean;
  total: number;
  completed: number;
  failed: number;
  active: number;
  paused: number;
  pending: number;
  items: NativeDownloadRecordStatus[];
}

export interface NativeOfflineManifestItem extends OfflineTimelinePlaylistItem {
  localFileName: string;
  mimeType: string;
  fileSizeBytes: number;
}

export interface NativeOfflinePlaylistManifest extends Omit<OfflineTimelinePlaylistManifest, 'items'> {
  items: NativeOfflineManifestItem[];
}

export interface NativeNotificationPermissionResult {
  available: boolean;
  granted: boolean;
  status: 'granted' | 'provisional' | 'ephemeral' | 'denied' | 'prompt' | 'unknown' | 'unavailable';
}

export interface NativeDownloadProgressEvent {
  offlineVideoId: string;
  playlistId?: string;
  status: NativeDownloadStatusState;
  receivedBytes: number;
  expectedTotalBytes: number;
  percent: number;
  title: string;
}

export interface NativeDownloadCompletedEvent {
  offlineVideoId: string;
  playlistId?: string;
  title: string;
  localFileName: string;
  fileSizeBytes: number;
  mimeType: string;
}

export interface NativeDownloadFailedEvent {
  offlineVideoId: string;
  playlistId?: string;
  title: string;
  error: string;
}

export interface NativePlaylistCompletedEvent {
  playlistId: string;
  name: string;
  completed: number;
  failed: number;
  total: number;
}

export interface NativeDownloadEventMap {
  downloadProgress: NativeDownloadProgressEvent;
  downloadCompleted: NativeDownloadCompletedEvent;
  downloadFailed: NativeDownloadFailedEvent;
  playlistCompleted: NativePlaylistCompletedEvent;
}

export type NativeDownloadEventName = keyof NativeDownloadEventMap;

interface CapacitorPluginListenerHandle {
  remove: () => Promise<void> | void;
}

interface ImageXBackgroundDownloadPluginShape {
  enqueuePlaylistDownloads: (options: {
    playlistId: string;
    name: string;
    description: string;
    coverUrl: string;
    items: NativeDownloadItemPayload[];
    serverBaseUrl: string;
    discreetLockScreen: boolean;
    language: 'pt-BR' | 'en-US';
  }) => Promise<{ playlistId: string; enqueuedIds: string[]; count: number }>;
  enqueueItemDownload: (options: {
    item: NativeDownloadItemPayload;
    playlistId?: string;
    playlistName?: string;
    playlistDescription?: string;
    playlistCoverUrl?: string;
    serverBaseUrl: string;
    discreetLockScreen: boolean;
    language: 'pt-BR' | 'en-US';
  }) => Promise<{ offlineVideoId: string; playlistId?: string }>;
  pauseDownload: (options: NativeDownloadTarget) => Promise<{ ok: boolean }>;
  resumeDownload: (options: NativeDownloadTarget) => Promise<{ ok: boolean }>;
  cancelDownload: (options: NativeDownloadTarget) => Promise<{ ok: boolean }>;
  getDownloadStatus: (options: NativeDownloadTarget) => Promise<Omit<NativeDownloadStatusResult, 'available'>>;
  listCompletedManifest: () => Promise<{ playlists: NativeOfflinePlaylistManifest[] }>;
  removeOfflineItem: (options: { offlineVideoId: string; playlistId?: string }) => Promise<{ removed: boolean; offlineVideoId: string }>;
  requestNotificationPermission: () => Promise<Omit<NativeNotificationPermissionResult, 'available'>>;
  addListener?: <K extends NativeDownloadEventName>(
    eventName: K,
    listenerFunc: (event: NativeDownloadEventMap[K]) => void,
  ) => Promise<CapacitorPluginListenerHandle> | CapacitorPluginListenerHandle;
}

interface CapacitorGlobalShape {
  Plugins?: {
    ImageXBackgroundDownload?: ImageXBackgroundDownloadPluginShape;
  };
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
}

function getCapacitorGlobal(): CapacitorGlobalShape | undefined {
  return (globalThis as { Capacitor?: CapacitorGlobalShape }).Capacitor;
}

function getNativePlugin(): ImageXBackgroundDownloadPluginShape | null {
  const cap = getCapacitorGlobal();
  const plugin = cap?.Plugins?.ImageXBackgroundDownload;
  if (!plugin || typeof plugin.enqueuePlaylistDownloads !== 'function') {
    return null;
  }
  if (typeof cap?.isNativePlatform === 'function' && !cap.isNativePlatform()) {
    return null;
  }
  if (typeof cap?.getPlatform === 'function' && cap.getPlatform() !== 'ios') {
    return null;
  }
  return plugin;
}

function toNativeItemPayload(item: LibraryMediaItem | NativeDownloadItemPayload): NativeDownloadItemPayload | null {
  if (item.kind !== 'video' && item.kind !== 'gif') {
    return null;
  }
  const kind: 'video' | 'gif' = item.kind;
  if ('offlineVideoId' in item && typeof item.offlineVideoId === 'string' && item.offlineVideoId) {
    return item;
  }
  const media = item as LibraryMediaItem;
  const offlineVideoId = timelineOfflineVideoId(media);
  const streamUrl =
    media.qualities?.[0]?.streamUrl ||
    media.videoUrl ||
    media.masterHlsUrl ||
    undefined;

  return {
    key: media.key,
    id: media.id,
    offlineVideoId,
    kind,
    title: media.title || '',
    sourceUrl: media.sourceUrl,
    thumbnailUrl: media.thumbnailUrl,
    streamUrl,
    creatorName: media.creatorName,
    creatorHandle: media.creatorHandle,
    creatorAvatar: media.creatorAvatar,
    creatorUrl: media.creatorUrl,
    platform: media.platform,
    duration: media.duration,
    resolution: media.resolution,
  };
}

function normalizeServerBaseUrl(raw: string): string {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function isIosNativeBackgroundDownloadAvailable(): boolean {
  return getNativePlugin() !== null;
}

export async function enqueueNativePlaylistDownloads(
  input: NativeEnqueuePlaylistInput,
): Promise<{ available: boolean; playlistId: string; enqueuedIds: string[]; count: number }> {
  const plugin = getNativePlugin();
  if (!plugin) {
    return { available: false, playlistId: input.playlistId, enqueuedIds: [], count: 0 };
  }
  const items = input.items
    .map(toNativeItemPayload)
    .filter((entry): entry is NativeDownloadItemPayload => entry !== null);
  if (items.length === 0) {
    return { available: true, playlistId: input.playlistId, enqueuedIds: [], count: 0 };
  }
  const res = await plugin.enqueuePlaylistDownloads({
    playlistId: input.playlistId,
    name: input.name || 'Playlist',
    description: input.description || '',
    coverUrl: input.coverUrl || '',
    items,
    serverBaseUrl: normalizeServerBaseUrl(input.serverBaseUrl),
    discreetLockScreen: Boolean(input.discreetLockScreen),
    language: input.language === 'en-US' ? 'en-US' : 'pt-BR',
  });
  return {
    available: true,
    playlistId: res.playlistId,
    enqueuedIds: Array.isArray(res.enqueuedIds) ? res.enqueuedIds : [],
    count: typeof res.count === 'number' ? res.count : 0,
  };
}

export async function enqueueNativeItemDownload(
  input: NativeEnqueueItemInput,
): Promise<{ available: boolean; offlineVideoId: string | null; playlistId?: string }> {
  const plugin = getNativePlugin();
  if (!plugin) {
    return { available: false, offlineVideoId: null, playlistId: input.playlistId };
  }
  const item = toNativeItemPayload(input.item);
  if (!item) {
    return { available: true, offlineVideoId: null, playlistId: input.playlistId };
  }
  const res = await plugin.enqueueItemDownload({
    item,
    playlistId: input.playlistId,
    playlistName: input.playlistName,
    playlistDescription: input.playlistDescription,
    playlistCoverUrl: input.playlistCoverUrl,
    serverBaseUrl: normalizeServerBaseUrl(input.serverBaseUrl),
    discreetLockScreen: Boolean(input.discreetLockScreen),
    language: input.language === 'en-US' ? 'en-US' : 'pt-BR',
  });
  return {
    available: true,
    offlineVideoId: res.offlineVideoId || null,
    playlistId: res.playlistId,
  };
}

export async function pauseNativeDownload(target: NativeDownloadTarget = {}): Promise<boolean> {
  const plugin = getNativePlugin();
  if (!plugin) return false;
  const res = await plugin.pauseDownload(target);
  return Boolean(res?.ok);
}

export async function resumeNativeDownload(target: NativeDownloadTarget = {}): Promise<boolean> {
  const plugin = getNativePlugin();
  if (!plugin) return false;
  const res = await plugin.resumeDownload(target);
  return Boolean(res?.ok);
}

export async function cancelNativeDownload(target: NativeDownloadTarget = {}): Promise<boolean> {
  const plugin = getNativePlugin();
  if (!plugin) return false;
  const res = await plugin.cancelDownload(target);
  return Boolean(res?.ok);
}

export async function getNativeDownloadStatus(
  target: NativeDownloadTarget = {},
): Promise<NativeDownloadStatusResult> {
  const plugin = getNativePlugin();
  if (!plugin) {
    return {
      available: false,
      total: 0,
      completed: 0,
      failed: 0,
      active: 0,
      paused: 0,
      pending: 0,
      items: [],
    };
  }
  const res = await plugin.getDownloadStatus(target);
  return {
    available: true,
    total: res.total ?? 0,
    completed: res.completed ?? 0,
    failed: res.failed ?? 0,
    active: res.active ?? 0,
    paused: res.paused ?? 0,
    pending: res.pending ?? 0,
    items: Array.isArray(res.items) ? res.items : [],
  };
}

export async function listNativeCompletedManifest(): Promise<NativeOfflinePlaylistManifest[]> {
  const plugin = getNativePlugin();
  if (!plugin) return [];
  const res = await plugin.listCompletedManifest();
  return Array.isArray(res?.playlists) ? res.playlists : [];
}

export async function removeNativeOfflineItem(
  offlineVideoId: string,
  playlistId?: string,
): Promise<{ available: boolean; removed: boolean; offlineVideoId: string }> {
  const plugin = getNativePlugin();
  if (!plugin) {
    return { available: false, removed: false, offlineVideoId };
  }
  const res = await plugin.removeOfflineItem({ offlineVideoId, playlistId });
  return {
    available: true,
    removed: Boolean(res?.removed),
    offlineVideoId: res?.offlineVideoId || offlineVideoId,
  };
}

export async function requestNativeNotificationPermission(): Promise<NativeNotificationPermissionResult> {
  const plugin = getNativePlugin();
  if (!plugin) {
    return { available: false, granted: false, status: 'unavailable' };
  }
  const res = await plugin.requestNotificationPermission();
  return {
    available: true,
    granted: Boolean(res?.granted),
    status: res?.status || 'unknown',
  };
}

/**
 * Subscribe to native background download lifecycle events.
 * Returns an async cleanup function (safe no-op on non-native web/PWA browsers).
 */
export async function addNativeDownloadListener<K extends NativeDownloadEventName>(
  eventName: K,
  listener: (event: NativeDownloadEventMap[K]) => void,
): Promise<() => Promise<void>> {
  const plugin = getNativePlugin();
  if (!plugin || typeof plugin.addListener !== 'function') {
    return async () => undefined;
  }
  const handle = await plugin.addListener(eventName, listener);
  return async () => {
    try {
      await handle?.remove?.();
    } catch {
      // Ignore cleanup errors if bridge was already torn down.
    }
  };
}
