import type { NotificationItem } from '../types';
import { isNotificationVisibleInSafeMode } from './safeModeRuntime';
import { useAppStore } from '../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../store/useContentSafetyStore';
import { useProfileTimelineStore, type TimelineDeepLinkOpenKind } from '../store/useProfileTimelineStore';

export type NotificationDeepLinkOverride = {
  url: string;
  title?: string;
  thumbnailUrl?: string;
  kind?: string;
};

export function resolveNotificationOpenKind(kind?: string): TimelineDeepLinkOpenKind {
  const normalized = String(kind || '').trim().toLowerCase();
  if (normalized === 'video' || normalized === 'short') return 'video';
  if (normalized === 'album' || normalized === 'photo' || normalized === 'gif' || normalized === 'pin') {
    return 'album';
  }
  if (normalized === 'forum_thread' || normalized === 'forum_post') return 'forum_thread';
  return 'profile';
}

export function buildTimelineDeepLinkHash(params: {
  open: TimelineDeepLinkOpenKind;
  url: string;
  creator?: string;
  title?: string;
  source?: string;
}): string {
  const query = new URLSearchParams();
  query.set('open', params.open);
  query.set('url', params.url);
  if (params.creator) query.set('creator', params.creator);
  if (params.title) query.set('title', params.title);
  if (params.source) query.set('source', params.source);
  return `#/timeline-preview?${query.toString()}`;
}

function isHttpUrl(raw?: string): raw is string {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim());
}

export function openNotificationDeepLink(
  notif: NotificationItem,
  overrideItem?: NotificationDeepLinkOverride,
): void {
  if (!notif) return;

  const appState = useAppStore.getState();
  const safetyState = useContentSafetyStore.getState();
  const safetyLocked = safetyState.enabled;
  const musicLocked = selectIsMusicLockedBySafeMode(safetyState);

  if (safetyLocked && !isNotificationVisibleInSafeMode(notif, appState.albums, musicLocked)) {
    return;
  }

  if (notif.id && !notif.isRead) {
    void appState.markNotificationRead(notif.id, true);
  }

  const settingsSection = typeof notif.settingsSection === 'string' ? notif.settingsSection.trim() : '';
  if (settingsSection) {
    appState.setSettingsFocusSection(settingsSection);
    appState.navigateToView('settings');
    return;
  }

  const musicRoute = typeof notif.musicRoute === 'string' ? notif.musicRoute.trim() : '';
  if (musicRoute) {
    if (musicLocked) return;
    const normalized = musicRoute.startsWith('#/')
      ? musicRoute
      : `#/${musicRoute.replace(/^\/?#?\/?/, '')}`;
    if (typeof window !== 'undefined') {
      window.location.hash = normalized;
    }
    appState.navigateToView('music-lab');
    return;
  }

  if (notif.linkViewId === 'album-detail' && notif.linkAlbumId) {
    appState.navigateToView('album-detail', notif.linkAlbumId);
    return;
  }

  const targetUrl = (overrideItem?.url || notif.watchUrl || notif.actionUrl || '').trim();
  const creatorUrl = (notif.creatorUrl || '').trim();

  if (isHttpUrl(targetUrl)) {
    if (safetyLocked && notif.isNsfw !== false) return;
    const rawKind = overrideItem?.kind || notif.contentKind;
    const open = resolveNotificationOpenKind(rawKind);
    const title = (overrideItem?.title || notif.itemTitle || notif.title || '').trim();
    const source = (notif.sourceId || '').trim();
    const thumbnailUrl = (overrideItem?.thumbnailUrl || notif.thumbnailUrl || '').trim();

    useProfileTimelineStore.getState().setPendingTimelineDeepLink({
      open,
      url: targetUrl,
      creatorUrl: isHttpUrl(creatorUrl) ? creatorUrl : undefined,
      title: title || undefined,
      source: source || undefined,
      thumbnailUrl: thumbnailUrl || undefined,
      creatorName: notif.creatorName || undefined,
      creatorAvatarUrl: notif.creatorAvatarUrl || undefined,
      contentKind: rawKind || undefined,
    });

    appState.navigateToView('timeline-preview');

    if (typeof window !== 'undefined' && window.history) {
      try {
        const hash = buildTimelineDeepLinkHash({
          open,
          url: targetUrl,
          creator: isHttpUrl(creatorUrl) ? creatorUrl : undefined,
          title: title || undefined,
          source: source || undefined,
        });
        window.history.replaceState(null, '', hash);
      } catch {
        // Ignore history restrictions in sandboxed webviews.
      }
    }
    return;
  }

  if (isHttpUrl(creatorUrl)) {
    openNotificationCreatorProfile(notif);
    return;
  }

  if (notif.linkViewId) {
    appState.navigateToView(notif.linkViewId);
  }
}

export function openNotificationCreatorProfile(notif: NotificationItem): void {
  if (!notif) return;

  const appState = useAppStore.getState();
  const safetyState = useContentSafetyStore.getState();
  const safetyLocked = safetyState.enabled;
  const musicLocked = selectIsMusicLockedBySafeMode(safetyState);

  if (safetyLocked && (!isNotificationVisibleInSafeMode(notif, appState.albums, musicLocked) || notif.isNsfw !== false)) {
    return;
  }

  const creatorUrl = (notif.creatorUrl || '').trim();
  if (!isHttpUrl(creatorUrl)) return;

  if (notif.id && !notif.isRead) {
    void appState.markNotificationRead(notif.id, true);
  }

  useProfileTimelineStore.getState().setPendingCreatorProfileUrl(creatorUrl, {
    name: notif.creatorName || undefined,
    avatar: notif.creatorAvatarUrl || null,
  });
  appState.navigateToView('timeline-preview');
}
