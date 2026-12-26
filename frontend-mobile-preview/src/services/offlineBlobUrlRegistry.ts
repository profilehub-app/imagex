/**
 * Centralized ref-counted registry for offline video `blob:` ObjectURLs.
 *
 * Ensures that moving an offline video between Library WatchView,
 * PersistentPlayerHost, and FloatingMiniPlayer never revokes a live `blob:`
 * URL while another owner still holds it. Revocation happens only when the
 * last owner releases, with an optional short delay so WebKit finishes
 * detaching `<video>` before the backing URL is invalidated.
 */

export type OfflineBlobOwner = 'library-list' | 'library-watch' | 'persistent-host' | 'mini-player';

interface RegistryEntry {
  owners: Set<OfflineBlobOwner>;
  revokeTimer: ReturnType<typeof setTimeout> | null;
  revokeScheduled: boolean;
}

const entries = new Map<string, RegistryEntry>();
const avatarKeyToBlobUrl = new Map<string, string>();
const blobUrlToAvatarKey = new Map<string, string>();

function isRevocableBlobUrl(url?: string | null): url is string {
  return typeof url === 'string' && /^blob:/i.test(url.trim());
}

function clearPendingRevoke(entry: RegistryEntry): void {
  if (entry.revokeTimer !== null) {
    clearTimeout(entry.revokeTimer);
    entry.revokeTimer = null;
  }
  entry.revokeScheduled = false;
}

function revokeNow(blobUrl: string): void {
  const mappedKey = blobUrlToAvatarKey.get(blobUrl);
  if (mappedKey) {
    blobUrlToAvatarKey.delete(blobUrl);
    if (avatarKeyToBlobUrl.get(mappedKey) === blobUrl) {
      avatarKeyToBlobUrl.delete(mappedKey);
    }
  }
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(blobUrl);
    }
  } catch {
    // Ignore revocation errors on already-released or synthetic URLs.
  }
}

export function retainOfflineBlobUrl(blobUrl: string | null | undefined, owner: OfflineBlobOwner): void {
  if (!isRevocableBlobUrl(blobUrl)) return;
  let entry = entries.get(blobUrl);
  if (!entry) {
    entry = { owners: new Set(), revokeTimer: null, revokeScheduled: false };
    entries.set(blobUrl, entry);
  }
  clearPendingRevoke(entry);
  entry.owners.add(owner);
}

export function releaseOfflineBlobUrl(
  blobUrl: string | null | undefined,
  owner: OfflineBlobOwner,
  options?: { deferMs?: number },
): void {
  if (!isRevocableBlobUrl(blobUrl)) return;
  const entry = entries.get(blobUrl);
  if (!entry) return;
  entry.owners.delete(owner);
  if (entry.owners.size > 0) return;

  clearPendingRevoke(entry);
  const deferMs = options?.deferMs ?? 0;
  const finalize = () => {
    const current = entries.get(blobUrl);
    if (!current) return;
    current.revokeTimer = null;
    current.revokeScheduled = false;
    if (current.owners.size > 0) return;
    entries.delete(blobUrl);
    revokeNow(blobUrl);
  };

  if (deferMs > 0) {
    entry.revokeScheduled = true;
    entry.revokeTimer = setTimeout(finalize, deferMs);
  } else if (typeof queueMicrotask === 'function') {
    entry.revokeScheduled = true;
    queueMicrotask(finalize);
  } else {
    entries.delete(blobUrl);
    revokeNow(blobUrl);
  }
}

export function getOfflineAvatarBlobUrlSync(avatarKey: string | null | undefined): string | null {
  const clean = (avatarKey || '').trim();
  if (!clean) return null;
  const existing = avatarKeyToBlobUrl.get(clean);
  if (!existing) return null;
  const entry = entries.get(existing);
  return entry && entry.owners.size > 0 ? existing : null;
}

export function retainOfflineAvatarBlobUrl(
  avatarKey: string | null | undefined,
  owner: OfflineBlobOwner,
  blob?: Blob | null,
): string | null {
  const clean = (avatarKey || '').trim();
  if (!clean) return null;
  const existing = avatarKeyToBlobUrl.get(clean);
  if (existing && entries.has(existing)) {
    retainOfflineBlobUrl(existing, owner);
    return existing;
  }
  if (!blob || blob.size <= 0 || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }
  try {
    const url = URL.createObjectURL(blob);
    avatarKeyToBlobUrl.set(clean, url);
    blobUrlToAvatarKey.set(url, clean);
    retainOfflineBlobUrl(url, owner);
    return url;
  } catch {
    return null;
  }
}

export function releaseOfflineAvatarBlobUrl(
  avatarKey: string | null | undefined,
  owner: OfflineBlobOwner,
  options?: { deferMs?: number },
): void {
  const clean = (avatarKey || '').trim();
  if (!clean) return;
  const existing = avatarKeyToBlobUrl.get(clean);
  if (!existing) return;
  releaseOfflineBlobUrl(existing, owner, options);
}

export function releaseAllOfflineAvatarBlobUrls(): void {
  const urls = Array.from(avatarKeyToBlobUrl.values());
  avatarKeyToBlobUrl.clear();
  for (const url of urls) {
    const entry = entries.get(url);
    if (entry) {
      clearPendingRevoke(entry);
      entries.delete(url);
    }
    blobUrlToAvatarKey.delete(url);
    revokeNow(url);
  }
}

export function isOfflineBlobUrlRetained(blobUrl: string | null | undefined): boolean {
  if (!isRevocableBlobUrl(blobUrl)) return false;
  const entry = entries.get(blobUrl);
  return Boolean(entry && entry.owners.size > 0);
}

export function getOfflineBlobUrlRefCount(blobUrl: string | null | undefined): number {
  if (!isRevocableBlobUrl(blobUrl)) return 0;
  return entries.get(blobUrl)?.owners.size ?? 0;
}

export function resetOfflineBlobUrlRegistryForTests(): void {
  for (const entry of entries.values()) {
    clearPendingRevoke(entry);
  }
  entries.clear();
  avatarKeyToBlobUrl.clear();
  blobUrlToAvatarKey.clear();
}
