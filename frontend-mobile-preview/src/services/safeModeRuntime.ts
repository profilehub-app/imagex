let safeModeEpoch = 0;

export function getSafeModeEpoch(): number {
  return safeModeEpoch;
}

export function bumpSafeModeEpoch(): number {
  safeModeEpoch += 1;
  return safeModeEpoch;
}

export function isSafeModeLocked(): boolean {
  return typeof globalThis !== 'undefined' && (globalThis as any).__imagexSafeModeLocked === true;
}

export function setSafeModeLockedRuntime(locked: boolean): number {
  if (typeof globalThis !== 'undefined') {
    (globalThis as any).__imagexSafeModeLocked = Boolean(locked);
  }
  return bumpSafeModeEpoch();
}

export const SAFE_MODE_SENSITIVE_VIEWS: ReadonlySet<string> = new Set([
  'profile-hub',
  'timeline-preview',
  'timeline-history',
  'timeline-playlists',
  'timeline-favorites',
  'timeline-liked',
  'domain-patterns',
]);

export function isNotificationVisibleInSafeMode(
  notif: { linkViewId?: string; linkAlbumId?: string; isNsfw?: boolean; category?: string },
  albums: ReadonlyArray<{ id: string; contentSafety?: { isNsfw?: boolean } }>,
  musicSafeModeLocked = false,
): boolean {
  if (notif.isNsfw) {
    return false;
  }
  if (musicSafeModeLocked && notif.category === 'music') {
    return false;
  }
  if (notif.category === 'creator' && notif.isNsfw === false) {
    return true;
  }
  if (notif.linkViewId && SAFE_MODE_SENSITIVE_VIEWS.has(notif.linkViewId)) {
    return false;
  }
  if (notif.linkViewId === 'album-detail') {
    if (!notif.linkAlbumId) return false;
    const album = albums.find((a) => a.id === notif.linkAlbumId);
    if (!album || album.contentSafety?.isNsfw) return false;
  }
  return true;
}
