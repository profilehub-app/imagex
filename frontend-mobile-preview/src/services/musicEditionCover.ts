import type { Ref } from '../types/musicCatalog';
import type { MusicReleaseEdition, StoredCoverBlob } from '../types/musicLab';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { resolveEffectiveMusicMarket } from './musicMarket';
import { useMusicStore } from '../store/useMusicStore';
import { getCoverUrl, isMusicAccessDenied, musicAccessChanged, rememberMusicAccess } from './musicApi';
import { decodeCatalogErrorDetail, getCollectionManifest, MusicCatalogApiError, readCachedCatalogAlbum } from './musicCatalogApi';
import {
  editionReleaseId,
  exactEditionCoverCandidates,
  isIdbCoverUri,
  isYoutubeMusicAlbumId,
  localCoverReadUrl,
  sameCoverEdition,
  toIdbCoverUri,
} from './musicCoverArt';
import {
  getCachedResolvedCoverUrl,
  getCachedSessionCoverUrl,
  getCoverBlobRevision,
  isCacheableMusicCoverUrl,
  notifyCoverBlobSaved,
  resolveCoverUri,
  resolveSessionCoverUrl,
} from './musicCoverBlobCache';
import { getCoverBlob, putRecoveredCoverBlob } from './musicOfflineDb';
import { getMusicSafetyGeneration, registerMusicSafetyCleanup } from './musicSafetyCleanup';

const PROBE_TIMEOUT_MS = 6_000;
const RECOVERY_TIMEOUT_MS = 15_000;
const RETRY_MS = 60_000;
const MISSING_MS = 10 * RETRY_MS;
const MAX_RECOVERIES = 2;
const MAX_ATTEMPTS_PER_WINDOW = 2;
const attempts = new Map<string, { until: number; count: number }>();
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME = /^image\/(?:jpeg|png|webp|avif)$/;
// Music-library imports can carry a provider image URL instead of a local proxy path.
// Only image resources of the supported music CDNs may be probed directly.
const IMPORTED_ART = /^https:\/\/(?:i\.scdn\.co\/image\/[a-f0-9]{40,64}|is\d-ssl\.mzstatic\.com\/image\/thumb\/[a-zA-Z0-9_./%-]+)$/i;
const EMBEDDED_IMAGE = /^(?:blob:|data:image\/(?:png|jpeg|webp|avif);base64,)/;

const probes = new Map<string, { result: Promise<boolean>; until: number; abort: () => void }>();
const cooldown = new Map<string, number>();

interface Recovery {
  controller: AbortController;
  consumers: number;
  started: boolean;
  run: () => void;
  finish: (path: string | null) => void;
  result: Promise<string | null>;
}

const recoveries = new Map<string, Recovery>();
let running = 0;
let watchingCoverSession = false;

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > 256) map.delete(map.keys().next().value!);
}

function withDeadline(ms: number, parent?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  if (parent?.aborted) abort();
  parent?.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, abort, dispose: () => {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  } };
}

function decodeImage(src: string, signal: AbortSignal): Promise<HTMLImageElement | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    const abort = () => {
      image.removeAttribute('src');
      resolve(null);
    };
    signal.addEventListener('abort', abort, { once: true });
    image.src = src;
    void image.decode().then(
      () => resolve(image.naturalWidth && image.naturalHeight ? image : null),
      () => resolve(null),
    ).finally(() => signal.removeEventListener('abort', abort));
  });
}

function probeImage(path: string, revision = 0): Promise<boolean> {
  const key = `${path}|${revision}`;
  const previous = probes.get(key);
  if (previous && previous.until > Date.now()) return previous.result;
  const deadline = withDeadline(PROBE_TIMEOUT_MS);
  const resolveAndDecode = async (): Promise<HTMLImageElement | null> => {
    if (typeof isCacheableMusicCoverUrl === 'function' && isCacheableMusicCoverUrl(path)) {
      const blobUrl = typeof resolveSessionCoverUrl === 'function'
        ? await resolveSessionCoverUrl(path)
        : null;
      if (blobUrl) {
        return decodeImage(blobUrl, deadline.signal);
      }
      if (typeof resolveSessionCoverUrl === 'function') {
        return null;
      }
    }
    return decodeImage(path, deadline.signal);
  };
  const probe = {
    result: resolveAndDecode()
      .then((image) => {
        probe.until = Date.now() + (image ? MISSING_MS : deadline.signal.aborted ? 0 : RETRY_MS);
        return Boolean(image && (!IMPORTED_ART.test(path) ||
          Math.abs(image.naturalWidth / image.naturalHeight - 1) <= 0.08));
      }).finally(deadline.dispose),
    until: Infinity,
    abort: deadline.abort,
  };
  remember(probes, key, probe);
  return probe.result;
}

/** Synchronous RAM-hit lookup so mounted covers paint on frame 1 without waiting for async effects. */
export function getImmediateEditionCover(candidates: readonly string[], online: boolean): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isIdbCoverUri(candidate)) {
      if (typeof getCachedResolvedCoverUrl === 'function' && getCachedResolvedCoverUrl(candidate)) {
        return candidate;
      }
    } else if (EMBEDDED_IMAGE.test(candidate)) {
      return candidate;
    }
  }
  if (!permitsOnline(online)) return null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const path = localCoverReadUrl(candidate) ?? candidate;
    if (typeof getCachedSessionCoverUrl === 'function' && getCachedSessionCoverUrl(path)) {
      return path;
    }
  }
  return null;
}

function permitsOnline(requested: boolean): boolean {
  if (!watchingCoverSession) {
    watchingCoverSession = true;
    registerMusicSafetyCleanup(clearRecoveries);
    if (typeof window !== 'undefined') {
      window.addEventListener(musicAccessChanged, clearRecoveries);
      window.addEventListener('offline', cancelCoverNetworks);
    }
    useMusicPreferencesStore.subscribe((state, previous) => {
      if (state.offlineModeManual && !previous.offlineModeManual) cancelCoverNetworks();
    });
  }
  return requested && navigator.onLine && !isMusicAccessDenied() && !useMusicPreferencesStore.getState().offlineModeManual;
}

/** IDB candidates are checked before any URL that might need the upstream. */
export async function findUsableEditionCover(
  candidates: readonly string[],
  online: boolean,
  signal: AbortSignal,
  retained?: string | null,
): Promise<string | null> {
  async function probeStoredCover(uri: string) {
    const revision = getCoverBlobRevision(uri);
    const resolved = await resolveCoverUri(uri);
    return resolved && await probeImage(resolved, revision);
  }
  if (retained && candidates.some((url) => url === retained || localCoverReadUrl(url) === retained)) {
    if (isIdbCoverUri(retained) ? await probeStoredCover(retained)
      : (EMBEDDED_IMAGE.test(retained) || permitsOnline(online)) && await probeImage(retained)) {
      return retained;
    }
  }
  for (const candidate of candidates) {
    if (signal.aborted) return null;
    if (candidate === retained) continue;
    if (isIdbCoverUri(candidate)) {
      if (await probeStoredCover(candidate)) return candidate;
    } else if (EMBEDDED_IMAGE.test(candidate) && await probeImage(candidate)) {
      return candidate;
    }
  }
  if (!permitsOnline(online)) return null;
  for (const candidate of candidates) {
    if (signal.aborted || !permitsOnline(online)) return null;
    const path = localCoverReadUrl(candidate);
    if (path && await probeImage(path)) return path;
  }
  for (const candidate of candidates) {
    if (signal.aborted || !permitsOnline(online)) return null;
    if ((/^\/api\/music\/(?!metadata\/covers\/)/.test(candidate) || IMPORTED_ART.test(candidate)) &&
        await probeImage(candidate)) return candidate;
  }
  return null;
}

async function loadArtwork(path: string, coverKey: string, signal: AbortSignal): Promise<StoredCoverBlob | null> {
  // Catalog artwork goes through the existing validated same-origin proxy.
  const url = localCoverReadUrl(path) ?? path;
  if (!/^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[^/?#]+$/.test(url) && !localCoverReadUrl(path)) return null;
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok) {
    const retryAfter = Number(response.headers.get('Retry-After')) || null;
    const body = await response.json().catch(() => undefined);
    throw new MusicCatalogApiError(response.status, decodeCatalogErrorDetail(body, response.status), retryAfter);
  }
  const blob = await response.blob();
  if (!blob.size || blob.size > MAX_COVER_BYTES || !IMAGE_MIME.test(blob.type)) return null;
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = await decodeImage(objectUrl, signal);
    return image && {
      cover_key: coverKey, blob, mime_type: blob.type, width: image.naturalWidth, height: image.naturalHeight,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function readLibraryArtwork(releaseId: string, coverKey: string, signal: AbortSignal): Promise<StoredCoverBlob | null> {
  const response = await fetch(`/api/music/metadata/releases/${encodeURIComponent(releaseId)}`, { signal, redirect: 'error' });
  if (response.status === 404) return null;
  rememberMusicAccess(response.status);
  if (!response.ok) throw new MusicCatalogApiError(response.status, 'cover_library_read_failed');
  const release = await response.json() as MusicReleaseEdition;
  if (release.release_id !== releaseId || !release.cover_art?.cover_id) return null;
  return loadArtwork(getCoverUrl(release.cover_art.cover_id), coverKey, signal).catch((error: unknown) => {
    if (error instanceof MusicCatalogApiError && error.status === 404) return null;
    throw error;
  });
}

function retryDelay(error: unknown): number {
  if (error instanceof MusicCatalogApiError) {
    if (error.status === 401 || error.status === 403) return Infinity;
    if (error.status === 404 || error.status === 410) return MISSING_MS;
    if (error.retryAfterSec) return Math.max(RETRY_MS, error.retryAfterSec * 1000);
  }
  return RETRY_MS;
}

async function recoverEditionCover(
  ref: Ref<'album'>,
  locale: 'pt-BR' | 'en-US',
  demand: AbortSignal,
): Promise<string | null> {
  const releaseId = editionReleaseId(ref);
  const generation = getMusicSafetyGeneration();
  const deadline = withDeadline(RECOVERY_TIMEOUT_MS, demand);
  const { signal } = deadline;
  const mayPublish = () => !signal.aborted && permitsOnline(true) && generation === getMusicSafetyGeneration();
  const coverKey = `catalog-cover:${releaseId}`;
  const prefs = useMusicPreferencesStore.getState();
  const market = resolveEffectiveMusicMarket(prefs.chartsMarketMode, prefs.chartsMarket, {
    appLocale: locale,
    localGeoHint: prefs.localGeoHint ?? null,
  });
  try {
    const cached = await findUsableEditionCover(exactEditionCoverCandidates(ref, useMusicStore.getState()), true, signal);
    if (cached || !mayPublish()) return cached;
    let cover = await readLibraryArtwork(releaseId, coverKey, signal);
    if (!cover && mayPublish() && ref.provider !== 'device') {
      const previous = await readCachedCatalogAlbum(ref.provider, ref.id, locale, market);
      if (mayPublish() && previous && sameCoverEdition(ref, previous.ref) && previous.art?.role === 'cover') {
        cover = await loadArtwork(previous.art.path, coverKey, signal).catch((error: unknown) => {
          if (error instanceof MusicCatalogApiError && [404, 410, 502].includes(error.status)) return null;
          throw error;
        });
      }
    }
    // This provider refreshes only when there is a stable browse or album playlist id.
    if (!cover && mayPublish() && ref.provider === 'youtube_music' && isYoutubeMusicAlbumId(ref.id)) {
      // Capture the attempt even if demand disappears while the catalog request is in flight.
      remember(cooldown, releaseId, Date.now() + RETRY_MS);
      const result = await getCollectionManifest('album', ref.provider, ref.id, {
        locale, market, limit: 1, refresh: true, signal,
      });
      const album = result.data.album;
      if (mayPublish() && result.freshness === 'fresh' && sameCoverEdition(ref, album.ref) && album.art?.role === 'cover') {
        cover = await loadArtwork(album.art.path, coverKey, signal);
      }
    }
    if (!mayPublish()) return null;
    if (!cover) {
      remember(cooldown, releaseId, Date.now() + MISSING_MS);
      return null;
    }

    // Another surface, tab, or library operation may have installed the correct cover while fetching.
    const latest = await findUsableEditionCover(exactEditionCoverCandidates(ref, useMusicStore.getState()), true, signal);
    if (latest || !mayPublish()) return latest;
    const rejected = await getCoverBlob(coverKey);
    if (rejected) {
      const url = URL.createObjectURL(rejected.blob);
      try {
        if (await decodeImage(url, signal)) {
          if (mayPublish()) notifyCoverBlobSaved(coverKey);
          return mayPublish() ? toIdbCoverUri(coverKey) : null;
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    const written = mayPublish() && await putRecoveredCoverBlob(cover, rejected?.blob, signal);
    if (!mayPublish()) return null;
    if (written) {
      notifyCoverBlobSaved(coverKey);
      return toIdbCoverUri(coverKey);
    }
    // A compare-and-set conflict can be a valid write from another tab.
    notifyCoverBlobSaved(coverKey);
    const resolved = await findUsableEditionCover([toIdbCoverUri(coverKey)!], true, signal);
    if (!resolved) remember(cooldown, releaseId, Date.now() + RETRY_MS);
    return resolved;
  } catch (error) {
    if (!demand.aborted && generation === getMusicSafetyGeneration()) {
      remember(cooldown, releaseId, Date.now() + retryDelay(error));
    }
    return null;
  } finally {
    if (signal.aborted && !demand.aborted && generation === getMusicSafetyGeneration()) {
      remember(cooldown, releaseId, Date.now() + RETRY_MS);
    }
    deadline.dispose();
  }
}

function startWaitingRecoveries(): void {
  for (const recovery of recoveries.values()) {
    if (running >= MAX_RECOVERIES) break;
    if (!recovery.started && recovery.consumers > 0) recovery.run();
  }
}

/** One demand-driven recovery per edition, shared by the player and mounted album. */
export function requestEditionCover(
  ref: Ref<'album'>,
  locale: 'pt-BR' | 'en-US',
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted || !permitsOnline(true)) return Promise.resolve(null);
  const key = editionReleaseId(ref);
  let active = recoveries.get(key);
  if (!active) {
    if ((cooldown.get(key) ?? 0) > Date.now()) return Promise.resolve(null);
    const budget = attempts.get(key);
    if (budget && budget.until > Date.now() && budget.count >= MAX_ATTEMPTS_PER_WINDOW) return Promise.resolve(null);
    const controller = new AbortController();
    let finish!: (path: string | null) => void;
    const result = new Promise<string | null>((resolve) => { finish = resolve; });
    const recovery: Recovery = {
      result, finish, controller, consumers: 0, started: false,
      run: () => {
        recovery.started = true;
        const window = budget && budget.until > Date.now() ? budget : { count: 0, until: Date.now() + MISSING_MS };
        window.count++;
        remember(attempts, key, window);
        running += 1;
        void recoverEditionCover(ref, locale, controller.signal).then(finish).finally(() => {
          if (controller.signal.aborted) window.count--;
          if (recoveries.get(key) === recovery) recoveries.delete(key);
          running -= 1;
          startWaitingRecoveries();
        });
      },
    };
    recoveries.set(key, recovery);
    active = recovery;
  }
  const recovery = active;
  recovery.consumers += 1;
  startWaitingRecoveries();
  return new Promise((resolve) => {
    const abort = () => {
      recovery.consumers -= 1;
      // Let a same-commit render replace its subscription before aborting shared work.
      queueMicrotask(() => {
        if (recovery.consumers || recoveries.get(key) !== recovery) return;
        recoveries.delete(key);
        recovery.controller.abort();
        recovery.finish(null);
      });
      resolve(null);
    };
    signal.addEventListener('abort', abort, { once: true });
    void recovery.result.then((path) => {
      signal.removeEventListener('abort', abort);
      resolve(signal.aborted ? null : path);
    });
  });
}

function clearRecoveries(): void {
  for (const recovery of recoveries.values()) {
    recovery.controller.abort();
    recovery.finish(null);
  }
  recoveries.clear();
  for (const probe of probes.values()) probe.abort();
  probes.clear();
  cooldown.clear();
  attempts.clear();
}

function cancelCoverNetworks(): void {
  for (const [key, probe] of probes) {
    if (!key.startsWith('/api/') && !key.startsWith('https://')) continue;
    probe.abort();
    probes.delete(key);
  }
  for (const recovery of recoveries.values()) {
    recovery.controller.abort();
    recovery.finish(null);
  }
  recoveries.clear();
}
