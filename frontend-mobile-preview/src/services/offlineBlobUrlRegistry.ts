/**
 * Centralized ref-counted registry for offline video `blob:` ObjectURLs.
 *
 * Ensures that moving an offline video between Library WatchView,
 * PersistentPlayerHost, and FloatingMiniPlayer never revokes a live `blob:`
 * URL while another owner still holds it. Revocation happens only when the
 * last owner releases, with an optional short delay so WebKit finishes
 * detaching `<video>` before the backing URL is invalidated.
 */

export type OfflineBlobOwner = 'library-watch' | 'persistent-host' | 'mini-player';

interface RegistryEntry {
  owners: Set<OfflineBlobOwner>;
  revokeTimer: ReturnType<typeof setTimeout> | null;
  revokeScheduled: boolean;
}

const entries = new Map<string, RegistryEntry>();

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
}
