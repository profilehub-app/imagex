import type { VideoItem } from '../types';
import type { SafetyConnection } from './offlineBootPolicy';

export type VideosOriginFilter = 'all' | 'pc' | 'web' | 'hf' | 'offline' | 'unattributed' | 'broken';

export interface OfflineDisplayStateInput {
  videoOriginFilter: VideosOriginFilter;
  isLocalHostClient: boolean;
  safetyConnection: SafetyConnection;
  isBrowserOnline: boolean;
  canSyncRemote: boolean;
  videosLength: number;
}

export function isServerUnreachableState(safetyConnection: SafetyConnection): boolean {
  return safetyConnection === 'unavailable' || safetyConnection === 'denied';
}

export function shouldShowOfflineVideos(input: OfflineDisplayStateInput): boolean {
  if (input.videoOriginFilter === 'offline') {
    return true;
  }
  const serverUnreachable = isServerUnreachableState(input.safetyConnection);
  if (input.isLocalHostClient) {
    // Desktop Windows/Linux with local server running keeps serving HD videos even with Wi-Fi OFF.
    return serverUnreachable;
  }
  // Android APK / iOS PWA fall back to OPFS/IndexedDB when the PC/server is unreachable or offline.
  return serverUnreachable || !input.isBrowserOnline || (!input.canSyncRemote && input.videosLength === 0);
}

export function resolvePlayableVideo<T extends Pick<VideoItem, 'id' | 'streamUrl'>>(
  video: T,
  options: {
    isServerUnreachable: boolean;
    isBrowserOnline: boolean;
    isLocalHostClient?: boolean;
    offlineVideoById: Map<string, T>;
  },
): T {
  const needsOfflineFallback =
    options.isServerUnreachable || (!options.isBrowserOnline && !options.isLocalHostClient);
  if (needsOfflineFallback && !video.streamUrl?.startsWith('blob:')) {
    const offlineCopy = options.offlineVideoById.get(video.id);
    if (offlineCopy) {
      return offlineCopy;
    }
  }
  return video;
}

export function isUnattributedAutoVideo(
  video: Pick<VideoItem, 'id' | 'sourceUrl' | 'contentSafety'>,
  safetyOverrides?: { videos?: Record<string, string | undefined> },
): boolean {
  const hasSourceUrl = Boolean(video.sourceUrl && String(video.sourceUrl).trim());
  if (hasSourceUrl) {
    return false;
  }
  const localOverride = video.id ? safetyOverrides?.videos?.[video.id] : undefined;
  const effectiveOverride = localOverride ?? video.contentSafety?.override;
  return !effectiveOverride || effectiveOverride === 'auto';
}

export function computeHideNsfwOffline(params: {
  safetyConnection: SafetyConnection;
  safeModeEnabled: boolean;
  offlineSafeModeLocked: boolean;
}): boolean {
  return params.safetyConnection === 'denied' || params.safeModeEnabled || params.offlineSafeModeLocked;
}

export function computeShowSafetySelector(params: {
  safeModeEnabled: boolean;
  hideNsfwOffline: boolean;
}): boolean {
  return !params.safeModeEnabled && !params.hideNsfwOffline;
}
