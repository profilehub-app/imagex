import type { Ref } from '../types/musicCatalog';
import type { MusicReleaseEdition, StoredCoverBlob } from '../types/musicLab';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { resolveEffectiveMusicMarket } from './musicMarket';
import { useMusicStore } from '../store/useMusicStore';
import { getCoverUrl, isMusicAccessDenied, musicAccessChanged, rememberMusicAccess } from './musicApi';
import {
  decodeCatalogErrorDetail,
  getCatalogSong,
  getCollectionManifest,
  MusicCatalogApiError,
  readCachedCatalogAlbum,
} from './musicCatalogApi';
import {
  editionRefFromOfflineCover,
  editionRefFromReleaseId,
  editionReleaseId,
  exactEditionCoverCandidates,
  isIdbCoverUri,
  isYoutubeMusicAlbumId,
  localCoverReadUrl,
  matchesReleaseId,
  normalizeMusicCoverUrl,
  sameCoverEdition,
  toIdbCoverUri,
} from './musicCoverArt';
import {
  getCachedResolvedCoverUrl,
  getCachedSessionCoverUrl,
  getCoverBlobRevision,
  isCacheableMusicCoverUrl,
  notifyCoverBlobSaved,
  registerCoverOfflineModeReader,
  resolveCoverUri,
  resolveSessionCoverUrl,
} from './musicCoverBlobCache';
import {
  findLocalSiblingCoverKey,
  getCoverBlob,
  normalizeCoverBlobForStorage,
  putRecording,
  putRecoveredCoverBlob,
  saveCoverAndLinkRecordingOffline,
  saveCoverAndLinkReleaseOffline,
} from './musicOfflineDb';
import {
  getPersistentCoverBlob,
  hasPersistentCoverHitSync,
} from './musicPersistentCoverCache';
import { getMusicSafetyGeneration, registerMusicSafetyCleanup } from './musicSafetyCleanup';
import {
  canAttemptNetwork,
  getServerHealthSnapshot,
  reportNetworkFailure,
  reportNetworkSuccess,
  subscribeServerHealth,
} from './musicServerHealth';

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

// Persisted cover-heal journal v4: clears legacy v1/v2/v3 journals (v3 could record missing_soft
// for Spotify CDN URLs before the same-origin external-cover proxy existed), always verifies
// real IDB cover existence before trusting 'healed', never persists transient errors, and
// processes libraries in paginated batches without a permanent 30-item session stop.
const HEAL_JOURNAL_KEY = 'imagex_music_cover_heal_v4';
const LEGACY_HEAL_JOURNAL_KEYS = [
  'imagex_music_cover_heal_v1',
  'imagex_music_cover_heal_v2',
  'imagex_music_cover_heal_v3',
] as const;
const HEAL_JOURNAL_MAX = 400;
const HEAL_MISSING_SOFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const HEAL_MISSING_HARD_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const HEAL_MAX_ATTEMPTS = 3;
const BACKFILL_BATCH_SIZE = 20;
const BACKFILL_BATCH_PAUSE_MS = 1_000;
const BACKFILL_IMAGE_PACE_MS = 60;
const BACKFILL_CATALOG_PACE_MS = 250;
const BACKFILL_COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_UPSTREAM_FAILURES = 3;
const OVERSIZED_COVER_BYTES = 440 * 1024;
const PASS_C_AUTO_RESOLVE_LIMIT = 25;
const PASS_C_WARM_LIKED_LIMIT = 120;
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
const REC_YT_PREFIX_RE = /^rec:(?:youtube_music|yt):([A-Za-z0-9_-]{6,32})$/;
const EXTERNAL_COVER_PROXY_RE = /^\/api\/music\/metadata\/external-cover\?url=https%3a%2f%2f[^&#]+$/i;

interface PersistedHealEntry {
  status: 'healed' | 'missing_soft' | 'missing_hard' | 'permanent_skip';
  checkedAt: number;
  /** -1 represents permanent (healed or permanent_skip), otherwise epoch ms */
  nextRetryAt: number;
  attempts: number;
  v: 4;
}

export interface RepairOfflineCoversResult {
  checkedReleases: number;
  checkedOrphans: number;
  healedLocal: number;
  healedNetwork: number;
  renormalized: number;
  remainingMissing: number;
  aborted: boolean;
}

let healJournalCache: Record<string, PersistedHealEntry> | null = null;
let legacyJournalRemoved = false;

function removeLegacyHealJournals(): void {
  if (legacyJournalRemoved || typeof localStorage === 'undefined') return;
  for (const legacyKey of LEGACY_HEAL_JOURNAL_KEYS) {
    try {
      localStorage.removeItem(legacyKey);
    } catch {
      // Ignore storage access errors.
    }
  }
  legacyJournalRemoved = true;
}

function loadHealJournal(): Record<string, PersistedHealEntry> {
  if (healJournalCache) return healJournalCache;
  try {
    if (typeof localStorage !== 'undefined') {
      removeLegacyHealJournals();
      const raw = localStorage.getItem(HEAL_JOURNAL_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          healJournalCache = parsed as Record<string, PersistedHealEntry>;
          return healJournalCache;
        }
      }
    }
  } catch {
    // Ignore malformed or unavailable storage.
  }
  healJournalCache = {};
  return healJournalCache;
}

function saveHealJournal(journal: Record<string, PersistedHealEntry>): void {
  const entries = Object.entries(journal);
  if (entries.length > HEAL_JOURNAL_MAX) {
    entries.sort((a, b) => (a[1]?.checkedAt || 0) - (b[1]?.checkedAt || 0));
    for (let i = 0; i < entries.length - HEAL_JOURNAL_MAX; i++) {
      delete journal[entries[i][0]];
    }
  }
  try {
    if (typeof localStorage !== 'undefined') {
      removeLegacyHealJournals();
      localStorage.setItem(HEAL_JOURNAL_KEY, JSON.stringify(journal));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

function clearPersistedHealEntry(key: string): void {
  const journal = loadHealJournal();
  if (key in journal) {
    delete journal[key];
    saveHealJournal(journal);
  }
}

function isPersistedHealBlocked(key: string, allowHealedSkip = false): boolean {
  const journal = loadHealJournal();
  const entry = journal[key];
  if (!entry || entry.v !== 4) return false;
  if (entry.status === 'permanent_skip') return true;
  if (entry.status === 'healed' || entry.nextRetryAt === -1) {
    if (allowHealedSkip) return true;
    delete journal[key];
    saveHealJournal(journal);
    return false;
  }
  return entry.nextRetryAt > Date.now();
}

function recordPersistedHeal(
  key: string,
  status: 'healed' | 'missing_soft' | 'missing_hard' | 'missing' | 'retryable',
): void {
  // Never persist transient/retryable network failures into localStorage.
  if (status === 'retryable') return;
  const journal = loadHealJournal();
  const prev = journal[key];
  const now = Date.now();
  if (status === 'healed') {
    journal[key] = { status: 'healed', checkedAt: now, nextRetryAt: -1, attempts: 0, v: 4 };
    saveHealJournal(journal);
    return;
  }
  const effectiveKind = status === 'missing_hard' || status === 'missing' ? 'missing_hard' : 'missing_soft';
  const prevAttempts = prev && prev.status !== 'healed' ? prev.attempts : 0;
  const nextAttempts = prevAttempts + 1;
  if (nextAttempts >= HEAL_MAX_ATTEMPTS) {
    journal[key] = {
      status: 'permanent_skip',
      checkedAt: now,
      nextRetryAt: -1,
      attempts: nextAttempts,
      v: 4,
    };
  } else {
    const ttl = effectiveKind === 'missing_hard' ? HEAL_MISSING_HARD_TTL_MS : HEAL_MISSING_SOFT_TTL_MS;
    journal[key] = {
      status: effectiveKind,
      checkedAt: now,
      nextRetryAt: now + ttl,
      attempts: nextAttempts,
      v: 4,
    };
  }
  saveHealJournal(journal);
}

async function linkCoverToOfflineRelease(releaseId: string, cover: StoredCoverBlob): Promise<void> {
  try {
    const updated = await saveCoverAndLinkReleaseOffline(releaseId, cover);
    if (updated.length > 0) {
      useMusicStore.setState((s) => {
        const nextIndex = { ...s.offlineIndex };
        for (const rec of updated) {
          nextIndex[rec.recording_id] = rec;
        }
        return { offlineIndex: nextIndex };
      });
    }
  } catch {
    // Non-fatal: cover blob itself is already written to cover_blobs.
  }
}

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
type BackfillState = 'idle' | 'running' | 'cooldown' | 'done';
let watchingCoverSession = false;
let backfillState: BackfillState = 'idle';
let backfillSingleFlight: Promise<RepairOfflineCoversResult> | null = null;
let backfillIsManual = false;
let backfillController: AbortController | null = null;
let backfillTimer: ReturnType<typeof setTimeout> | null = null;
let backfillCooldownUntil = 0;
let backfillLastLocale: 'pt-BR' | 'en-US' = 'pt-BR';
let backfillLastServerEpoch = -1;
let backfillListenersBound = false;

if (typeof registerCoverOfflineModeReader === 'function') {
  registerCoverOfflineModeReader(() => useMusicPreferencesStore.getState().offlineModeManual);
}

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
  if (signal.aborted || !src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    let settled = false;
    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      image.removeAttribute('src');
      finish(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    image.onload = () => {
      finish(image.naturalWidth > 0 && image.naturalHeight > 0 ? image : null);
    };
    image.onerror = () => finish(null);
    image.src = src;
    if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      finish(image);
      return;
    }
    if (typeof image.decode === 'function') {
      void image.decode().then(
        () => {
          if (image.naturalWidth > 0 && image.naturalHeight > 0) {
            finish(image);
          } else if (image.complete) {
            finish(null);
          }
        },
        () => {
          // iOS WebKit frequently rejects decode() on blob: URLs even when onload succeeds.
          if (signal.aborted) {
            finish(null);
          } else if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
            finish(image);
          }
        },
      );
    }
  });
}

function probeImage(path: string, revision = 0): Promise<boolean> {
  const key = `${path}|${revision}`;
  const previous = probes.get(key);
  if (previous && previous.until > Date.now()) return previous.result;
  const deadline = withDeadline(PROBE_TIMEOUT_MS);
  const isBlobUrl = path.startsWith('blob:');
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
        if (image) {
          probe.until = Date.now() + MISSING_MS;
        } else if (isBlobUrl || deadline.signal.aborted || (!permitsOnline(true) && !path.startsWith('data:'))) {
          // Never poison local blob: URLs (or offline misses) with a 60s negative cooldown.
          probe.until = 0;
          if (probes.get(key) === probe) probes.delete(key);
        } else {
          probe.until = Date.now() + RETRY_MS;
        }
        return Boolean(image && (!IMPORTED_ART.test(path) ||
          Math.abs(image.naturalWidth / image.naturalHeight - 1) <= 0.08));
      }).finally(deadline.dispose),
    until: Infinity,
    abort: deadline.abort,
  };
  remember(probes, key, probe);
  return probe.result;
}

function isSessionOrPersistentHitSync(url: string): boolean {
  return (
    (typeof getCachedSessionCoverUrl === 'function' && Boolean(getCachedSessionCoverUrl(url))) ||
    (typeof hasPersistentCoverHitSync === 'function' && hasPersistentCoverHitSync(url))
  );
}

/** Synchronous RAM / Layer 2 index lookup so mounted covers paint on frame 1 even offline. */
export function getImmediateEditionCover(candidates: readonly string[], _online: boolean): string | null {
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
  // Check RAM session cache and Layer 2 persistent LRU index BEFORE checking permitsOnline().
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeMusicCoverUrl(candidate) ?? candidate;
    const path = localCoverReadUrl(normalized) ?? normalized;
    if (isSessionOrPersistentHitSync(path)) {
      return path;
    }
    if (path !== normalized && isSessionOrPersistentHitSync(normalized)) {
      return normalized;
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
  return (
    requested &&
    navigator.onLine &&
    canAttemptNetwork() &&
    !isMusicAccessDenied() &&
    !useMusicPreferencesStore.getState().offlineModeManual
  );
}

/** IDB and Layer 2 cached candidates are checked before any URL that might need the upstream. */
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
  if (retained && candidates.some((url) => url === retained || localCoverReadUrl(url) === retained || normalizeMusicCoverUrl(url) === retained)) {
    const normalizedRetained = normalizeMusicCoverUrl(retained) ?? retained;
    if (isIdbCoverUri(retained)) {
      if (await probeStoredCover(retained)) return retained;
    } else if (EMBEDDED_IMAGE.test(retained)) {
      if (await probeImage(retained)) return retained;
    } else if (isSessionOrPersistentHitSync(normalizedRetained)) {
      if (await probeImage(normalizedRetained)) return normalizedRetained;
    } else if (isCacheableMusicCoverUrl(normalizedRetained) && (await getPersistentCoverBlob(normalizedRetained).catch(() => null))?.blob) {
      if (await probeImage(normalizedRetained)) return normalizedRetained;
    } else if (permitsOnline(online) && await probeImage(normalizedRetained)) {
      return normalizedRetained;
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
  // Check RAM session cache and Layer 2 persistent LRU cache BEFORE the permitsOnline() gate.
  for (const candidate of candidates) {
    if (signal.aborted) return null;
    if (candidate === retained || isIdbCoverUri(candidate) || EMBEDDED_IMAGE.test(candidate)) continue;
    const normalized = normalizeMusicCoverUrl(candidate) ?? candidate;
    const readPath = localCoverReadUrl(normalized) ?? normalized;
    const lookupOrder = readPath !== normalized
      ? [readPath, normalized].filter(isCacheableMusicCoverUrl)
      : (isCacheableMusicCoverUrl(readPath) ? [readPath] : []);
    for (const targetPath of lookupOrder) {
      if (isSessionOrPersistentHitSync(targetPath)) {
        if (await probeImage(targetPath)) return targetPath;
      } else {
        const persisted = await getPersistentCoverBlob(targetPath).catch(() => null);
        if (persisted?.blob && await probeImage(targetPath)) return targetPath;
      }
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
    const normalized = normalizeMusicCoverUrl(candidate) ?? candidate;
    if ((/^\/api\/music\/(?!metadata\/covers\/)/.test(normalized) || IMPORTED_ART.test(normalized)) &&
        await probeImage(normalized)) return normalized;
  }
  return null;
}

async function loadArtwork(path: string, coverKey: string, signal: AbortSignal): Promise<StoredCoverBlob | null> {
  // Catalog artwork and trusted external CDN covers go through same-origin validated proxies.
  const normalized = normalizeMusicCoverUrl(path) ?? path;
  const url = localCoverReadUrl(normalized) ?? normalized;
  const isAllowed =
    /^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[^/?#]+$/.test(url) ||
    EXTERNAL_COVER_PROXY_RE.test(url) ||
    Boolean(localCoverReadUrl(normalized));
  if (!isAllowed) return null;

  // Reuse Layer 2 persistent cache before issuing a network fetch.
  let blob: Blob | null = null;
  if (typeof getPersistentCoverBlob === 'function') {
    const persisted =
      (await getPersistentCoverBlob(url).catch(() => null)) ??
      (url !== normalized ? await getPersistentCoverBlob(normalized).catch(() => null) : null);
    if (persisted?.blob && persisted.blob.size > 0 && persisted.blob.size <= MAX_COVER_BYTES && IMAGE_MIME.test(persisted.blob.type)) {
      blob = persisted.blob;
    }
  }

  if (!blob) {
    if (!permitsOnline(true)) return null;
    let response: Response;
    try {
      response = await fetch(url, { signal, redirect: 'error' });
    } catch (err) {
      reportNetworkFailure(err, { isProxyEndpoint: true, isCallerAbort: signal.aborted });
      throw err;
    }
    if (!response.ok) {
      reportNetworkFailure(response.status, {
        isProxyEndpoint: true,
        streamErrorHeader: response.headers.get('X-ImageX-Stream-Error'),
      });
      const retryAfter = Number(response.headers.get('Retry-After')) || null;
      const body = await response.json().catch(() => undefined);
      throw new MusicCatalogApiError(response.status, decodeCatalogErrorDetail(body, response.status), retryAfter);
    }
    reportNetworkSuccess();
    blob = await response.blob();
  }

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
  rawRef: Ref<'album'>,
  locale: 'pt-BR' | 'en-US',
  demand: AbortSignal,
): Promise<string | null> {
  const releaseId = editionReleaseId(rawRef);
  const ref = rawRef.provider === 'device' ? editionRefFromReleaseId(releaseId) : rawRef;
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
    if (cached) {
      if (isIdbCoverUri(cached)) recordPersistedHeal(releaseId, 'healed');
      return cached;
    }
    if (!mayPublish()) return null;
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
      recordPersistedHeal(releaseId, 'missing');
      return null;
    }

    // Another surface, tab, or library operation may have installed the correct cover while fetching.
    const latest = await findUsableEditionCover(exactEditionCoverCandidates(ref, useMusicStore.getState()), true, signal);
    if (latest) {
      if (isIdbCoverUri(latest)) recordPersistedHeal(releaseId, 'healed');
      return latest;
    }
    if (!mayPublish()) return null;
    const rejected = await getCoverBlob(coverKey);
    if (rejected) {
      const url = URL.createObjectURL(rejected.blob);
      try {
        if (await decodeImage(url, signal)) {
          if (mayPublish()) {
            await linkCoverToOfflineRelease(releaseId, rejected);
            recordPersistedHeal(releaseId, 'healed');
            notifyCoverBlobSaved(coverKey);
          }
          return mayPublish() ? toIdbCoverUri(coverKey) : null;
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    const written = mayPublish() && await putRecoveredCoverBlob(cover, rejected?.blob, signal);
    if (!mayPublish()) return null;
    if (written) {
      await linkCoverToOfflineRelease(releaseId, cover);
      recordPersistedHeal(releaseId, 'healed');
      notifyCoverBlobSaved(coverKey);
      return toIdbCoverUri(coverKey);
    }
    // A compare-and-set conflict can be a valid write from another tab — never overwrite it.
    notifyCoverBlobSaved(coverKey);
    const resolved = await findUsableEditionCover([toIdbCoverUri(coverKey)!], true, signal);
    if (resolved) {
      const winningBlob = await getCoverBlob(coverKey).catch(() => undefined);
      if (winningBlob?.blob) await linkCoverToOfflineRelease(releaseId, winningBlob);
      recordPersistedHeal(releaseId, 'healed');
    } else {
      remember(cooldown, releaseId, Date.now() + RETRY_MS);
    }
    return resolved;
  } catch (error) {
    if (!demand.aborted && generation === getMusicSafetyGeneration()) {
      remember(cooldown, releaseId, Date.now() + retryDelay(error));
      recordPersistedHeal(releaseId, 'retryable');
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
    if ((cooldown.get(key) ?? 0) > Date.now() || isPersistedHealBlocked(key)) return Promise.resolve(null);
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

async function linkCoverToOfflineRecording(recordingId: string, cover: StoredCoverBlob): Promise<void> {
  try {
    const updated = await saveCoverAndLinkRecordingOffline(recordingId, cover);
    if (updated.length > 0) {
      useMusicStore.setState((s) => {
        const nextIndex = { ...s.offlineIndex };
        for (const rec of updated) {
          nextIndex[rec.recording_id] = rec;
        }
        return { offlineIndex: nextIndex };
      });
    }
  } catch {
    // Non-fatal: cover blob itself is already written to cover_blobs.
  }
}

function isForegroundContext(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

async function maybeRenormalizeOversizedCover(
  cover: StoredCoverBlob,
): Promise<{ cover: StoredCoverBlob; renormalized: boolean }> {
  if (
    !cover.blob ||
    cover.blob.size <= OVERSIZED_COVER_BYTES ||
    !isForegroundContext() ||
    typeof normalizeCoverBlobForStorage !== 'function'
  ) {
    return { cover, renormalized: false };
  }
  try {
    const normalized = await normalizeCoverBlobForStorage(cover.blob);
    if (normalized && normalized.size > 0 && normalized.size < cover.blob.size) {
      return {
        cover: {
          ...cover,
          blob: normalized,
          mime_type: normalized.type || cover.mime_type,
        },
        renormalized: true,
      };
    }
  } catch {
    // Preserve existing cover if local foreground renormalization fails.
  }
  return { cover, renormalized: false };
}

function emptyRepairResult(aborted = false): RepairOfflineCoversResult {
  return {
    checkedReleases: 0,
    checkedOrphans: 0,
    healedLocal: 0,
    healedNetwork: 0,
    renormalized: 0,
    remainingMissing: 0,
    aborted,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function bindBackfillLifecycleListeners(): void {
  if (backfillListenersBound || typeof window === 'undefined') return;
  backfillListenersBound = true;
  backfillLastServerEpoch = getServerHealthSnapshot().recoveryEpoch;
  const maybeReschedule = (force = false) => {
    if (backfillState === 'running' || backfillState === 'done') return;
    if (!force && backfillState === 'cooldown' && Date.now() < backfillCooldownUntil) return;
    scheduleLegacyCoverBackfill(backfillLastLocale);
  };
  subscribeServerHealth(() => {
    const snap = getServerHealthSnapshot();
    if (snap.status === 'reachable' && snap.recoveryEpoch > backfillLastServerEpoch) {
      backfillLastServerEpoch = snap.recoveryEpoch;
      if (backfillState === 'cooldown') backfillState = 'idle';
      maybeReschedule(true);
    }
  });
  window.addEventListener('online', () => maybeReschedule(false));
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') maybeReschedule(false);
    });
  }
}

/**
 * Paginated, IDB-truthful backfill for legacy downloaded albums AND orphan tracks
 * (`release_id === null`) missing a local cover blob or carrying oversized (>440 KB) blobs.
 */
export function scheduleLegacyCoverBackfill(locale: 'pt-BR' | 'en-US' = 'pt-BR'): void {
  if (typeof window === 'undefined') return;
  backfillLastLocale = locale;
  bindBackfillLifecycleListeners();
  if (backfillState === 'running' || backfillState === 'done') return;
  if (backfillState === 'cooldown' && Date.now() < backfillCooldownUntil) return;
  if (backfillTimer !== null) return;
  backfillTimer = setTimeout(() => {
    backfillTimer = null;
    if (backfillSingleFlight) return;
    backfillIsManual = false;
    backfillSingleFlight = runLegacyCoverBackfill(backfillLastLocale, { force: false })
      .catch(() => emptyRepairResult(true))
      .finally(() => {
        backfillSingleFlight = null;
        backfillIsManual = false;
      });
  }, 1500);
}

/**
 * Manually triggers a full offline cover repair & foreground renormalization pass
 * (ignores soft/hard/permanent_skip journal blocks and verifies every IDB blob directly).
 */
export async function repairOfflineCoversNow(
  locale: 'pt-BR' | 'en-US' = backfillLastLocale,
): Promise<RepairOfflineCoversResult> {
  backfillLastLocale = locale;
  bindBackfillLifecycleListeners();
  if (backfillTimer !== null) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  if (backfillSingleFlight && backfillIsManual) {
    return backfillSingleFlight;
  }
  if (backfillSingleFlight) {
    backfillController?.abort();
    await backfillSingleFlight.catch(() => undefined);
  }
  backfillCooldownUntil = 0;
  backfillState = 'idle';
  cooldown.clear();
  attempts.clear();
  backfillIsManual = true;
  const runPromise = runLegacyCoverBackfill(locale, { force: true })
    .catch(() => emptyRepairResult(true))
    .finally(() => {
      if (backfillSingleFlight === runPromise) {
        backfillSingleFlight = null;
        backfillIsManual = false;
      }
    });
  backfillSingleFlight = runPromise;
  return runPromise;
}

function extractYoutubeVideoIdForCover(
  recordingId: string,
  rec?: { source_ref?: { provider?: string; external_id?: string | null } | null } | null,
): string | null {
  const provider = rec?.source_ref?.provider;
  const externalId = rec?.source_ref?.external_id?.trim();
  if (
    (provider === 'youtube' || provider === 'youtube_music') &&
    externalId &&
    YT_VIDEO_ID_RE.test(externalId)
  ) {
    return externalId;
  }
  const match = REC_YT_PREFIX_RE.exec(recordingId);
  return match ? match[1] : null;
}

function getEffectiveMarketForBackfill(locale: 'pt-BR' | 'en-US'): string {
  const prefs = useMusicPreferencesStore.getState();
  return resolveEffectiveMusicMarket(prefs.chartsMarketMode, prefs.chartsMarket, {
    appLocale: locale,
    localGeoHint: prefs.localGeoHint ?? null,
  });
}

async function resolveAndPersistMissingCoverUrl(
  recordingId: string,
  locale: 'pt-BR' | 'en-US',
  market: string,
  signal: AbortSignal,
): Promise<string | null> {
  const rec = useMusicStore.getState().recordings[recordingId];
  const ytVideoId = extractYoutubeVideoIdForCover(recordingId, rec);
  if (!ytVideoId) return null;
  const res = await getCatalogSong('youtube_music', ytVideoId, { locale, market, signal });
  const discoveredRaw = res?.data?.art?.path;
  const discovered = normalizeMusicCoverUrl(discoveredRaw);
  if (!discovered || !discovered.startsWith('/api/music/')) return null;
  if (rec && !signal.aborted) {
    const updatedRec = { ...rec, cover_url: discovered };
    await putRecording(updatedRec).catch(() => undefined);
    useMusicStore.setState((s) => ({
      recordings: { ...s.recordings, [recordingId]: updatedRec },
    }));
  }
  return discovered;
}

async function runLegacyCoverBackfill(
  locale: 'pt-BR' | 'en-US',
  opts: { force: boolean },
): Promise<RepairOfflineCoversResult> {
  const result = emptyRepairResult(false);
  if (backfillState === 'running') return result;
  backfillState = 'running';
  const controller = new AbortController();
  backfillController = controller;
  const { signal } = controller;
  const generation = getMusicSafetyGeneration();
  let encounteredIncomplete = false;
  let consecutiveUpstreamFailures = 0;
  let networkEnabled = permitsOnline(true);
  let networkCountInBatch = 0;
  const market = getEffectiveMarketForBackfill(locale);

  try {
    const state = useMusicStore.getState();
    const releaseMap = new Map<string, { releaseId: string; recordingIds: string[] }>();
    const orphanRecordingIds: string[] = [];

    for (const rec of Object.values(state.offlineIndex)) {
      if (rec.release_id) {
        let bucket = releaseMap.get(rec.release_id);
        if (!bucket) {
          bucket = { releaseId: rec.release_id, recordingIds: [] };
          releaseMap.set(rec.release_id, bucket);
        }
        bucket.recordingIds.push(rec.recording_id);
      } else {
        orphanRecordingIds.push(rec.recording_id);
      }
    }
    for (const album of Object.values(state.savedAlbums)) {
      const rid = album.release_id || (album.ref ? editionReleaseId(album.ref) : null);
      if (rid && !releaseMap.has(rid)) {
        releaseMap.set(rid, { releaseId: rid, recordingIds: [] });
      }
    }

    const paceNetworkBatch = async (isCatalogCall: boolean): Promise<void> => {
      networkCountInBatch += 1;
      if (networkCountInBatch >= BACKFILL_BATCH_SIZE) {
        networkCountInBatch = 0;
        await sleepAbortable(BACKFILL_BATCH_PAUSE_MS, signal);
      } else {
        await sleepAbortable(isCatalogCall ? BACKFILL_CATALOG_PACE_MS : BACKFILL_IMAGE_PACE_MS, signal);
      }
    };

    // --- Pass A: Releases (albums/EPs/singles with release_id) ---
    for (const { releaseId, recordingIds } of releaseMap.values()) {
      if (signal.aborted || generation !== getMusicSafetyGeneration()) {
        encounteredIncomplete = true;
        result.aborted = true;
        break;
      }
      result.checkedReleases += 1;

      const rel = state.releases[releaseId];
      const canonicalRef = isYoutubeMusicAlbumId(releaseId)
        ? ({ provider: 'youtube_music', kind: 'album', id: releaseId } as Ref<'album'>)
        : (recordingIds[0] && state.offlineIndex[recordingIds[0]]
            ? editionRefFromOfflineCover(state.offlineIndex[recordingIds[0]])
            : null) ?? editionRefFromReleaseId(releaseId);
      const canonicalReleaseId = editionReleaseId(canonicalRef);

      // Step 1 (100% local, TRUTH in IDB — never trust 'healed' in localStorage without checking IDB)
      const localKeys = new Set<string>([
        `catalog-cover:${canonicalReleaseId}`,
        `catalog-cover:${releaseId}`,
        ...(rel?.cover_art?.cover_id ? [`cover:${rel.cover_art.cover_id}`] : []),
        ...recordingIds.map((rid) => `track-cover:${rid}`),
      ]);
      let localBlob: StoredCoverBlob | undefined;
      for (const k of localKeys) {
        const hit = await getCoverBlob(k).catch(() => undefined);
        if (hit?.blob && hit.blob.size > 0) {
          localBlob = hit;
          break;
        }
      }
      if (!localBlob) {
        const siblingKey = await findLocalSiblingCoverKey(releaseId).catch(() => null);
        if (siblingKey) {
          const siblingHit = await getCoverBlob(siblingKey).catch(() => undefined);
          if (siblingHit?.blob && siblingHit.blob.size > 0) {
            localBlob = siblingHit;
          }
        }
      }
      if (localBlob) {
        const { cover: finalCover, renormalized } = await maybeRenormalizeOversizedCover(localBlob);
        if (renormalized) result.renormalized += 1;
        const needsLink = Object.values(useMusicStore.getState().offlineIndex).some(
          (rec) => matchesReleaseId(rec.release_id, releaseId) && !rec.cover_blob_key,
        );
        if (needsLink || renormalized) {
          await linkCoverToOfflineRelease(releaseId, finalCover);
          notifyCoverBlobSaved(finalCover.cover_key);
          if (needsLink) result.healedLocal += 1;
        }
        recordPersistedHeal(releaseId, 'healed');
        continue;
      }

      // No blob in IDB: clear any stale 'healed' entry so we actually recover it.
      if (loadHealJournal()[releaseId]?.status === 'healed') {
        clearPersistedHealEntry(releaseId);
      }
      if (!opts.force && isPersistedHealBlocked(releaseId, false)) {
        result.remainingMissing += 1;
        continue;
      }

      // Step 2: Check Layer 2 persistent cache before needing network (works offline!)
      const layer2Candidates = [
        rel?.cover_art?.cover_id ? getCoverUrl(rel.cover_art.cover_id) : null,
        ...Object.values(state.savedAlbums)
          .filter((a) => (a.release_id && matchesReleaseId(a.release_id, releaseId)) || (a.ref && sameCoverEdition(a.ref, canonicalRef)))
          .map((a) => normalizeMusicCoverUrl(a.art?.path)),
      ].filter((u): u is string => Boolean(u && u.startsWith('/api/music/')));
      let recoveredFromLayer2 = false;
      for (const candidateUrl of layer2Candidates) {
        const cover = await loadArtwork(candidateUrl, `catalog-cover:${canonicalReleaseId}`, signal).catch(() => null);
        if (cover && !signal.aborted && generation === getMusicSafetyGeneration()) {
          const { cover: finalCover, renormalized } = await maybeRenormalizeOversizedCover(cover);
          if (renormalized) result.renormalized += 1;
          await linkCoverToOfflineRelease(releaseId, finalCover);
          notifyCoverBlobSaved(finalCover.cover_key);
          recordPersistedHeal(releaseId, 'healed');
          result.healedLocal += 1;
          recoveredFromLayer2 = true;
          break;
        }
        if (!permitsOnline(true)) break;
      }
      if (recoveredFromLayer2) continue;

      // Step 3: Network heal in paginated batches (keep scanning remaining local IDB entries even when offline)
      networkEnabled = networkEnabled && permitsOnline(true) && consecutiveUpstreamFailures < MAX_CONSECUTIVE_UPSTREAM_FAILURES;
      if (!networkEnabled) {
        encounteredIncomplete = true;
        result.remainingMissing += 1;
        continue;
      }
      if (canonicalRef.provider === 'device' && !rel?.cover_art?.cover_id) {
        recordPersistedHeal(releaseId, 'missing_soft');
        result.remainingMissing += 1;
        continue;
      }
      try {
        const recovered = await requestEditionCover(canonicalRef, locale, signal);
        if (recovered) {
          consecutiveUpstreamFailures = 0;
          result.healedNetwork += 1;
        } else {
          result.remainingMissing += 1;
        }
      } catch (err) {
        result.remainingMissing += 1;
        if (err instanceof MusicCatalogApiError && (err.status === 502 || err.status === 503)) {
          recordPersistedHeal(releaseId, 'missing_soft');
          consecutiveUpstreamFailures += 1;
          if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) {
            encounteredIncomplete = true;
            networkEnabled = false;
          }
        } else {
          encounteredIncomplete = true;
          networkEnabled = false;
        }
      }
      if (signal.aborted) {
        encounteredIncomplete = true;
        result.aborted = true;
        break;
      }
      if (!permitsOnline(true)) {
        encounteredIncomplete = true;
        networkEnabled = false;
        continue;
      }
      await paceNetworkBatch(true);
    }

    // --- Pass B: Legacy orphan tracks (release_id === null) ---
    for (const recordingId of orphanRecordingIds) {
      if (signal.aborted || generation !== getMusicSafetyGeneration()) {
        encounteredIncomplete = true;
        result.aborted = true;
        break;
      }
      result.checkedOrphans += 1;
      const journalKey = `track:${recordingId}`;
      const off = useMusicStore.getState().offlineIndex[recordingId];
      if (!off) continue;

      const trackKey = `track-cover:${recordingId}`;
      const localKeys = new Set<string>([
        ...(off.cover_blob_key ? [off.cover_blob_key] : []),
        trackKey,
      ]);
      let localBlob: StoredCoverBlob | undefined;
      for (const k of localKeys) {
        const hit = await getCoverBlob(k).catch(() => undefined);
        if (hit?.blob && hit.blob.size > 0) {
          localBlob = hit;
          break;
        }
      }
      if (localBlob) {
        const { cover: finalCover, renormalized } = await maybeRenormalizeOversizedCover(localBlob);
        if (renormalized) result.renormalized += 1;
        const needsLink = off.cover_blob_key !== finalCover.cover_key;
        if (needsLink || renormalized) {
          await linkCoverToOfflineRecording(recordingId, finalCover);
          notifyCoverBlobSaved(finalCover.cover_key);
          if (needsLink) result.healedLocal += 1;
        }
        recordPersistedHeal(journalKey, 'healed');
        continue;
      }

      // No blob in IDB: clear stale 'healed' entry so we actually recover it.
      if (loadHealJournal()[journalKey]?.status === 'healed') {
        clearPersistedHealEntry(journalKey);
      }
      if (!opts.force && isPersistedHealBlocked(journalKey, false)) {
        result.remainingMissing += 1;
        continue;
      }

      const rec = useMusicStore.getState().recordings[recordingId];
      let coverUrl = normalizeMusicCoverUrl(rec?.cover_url);
      let usedCatalogCall = false;

      // Try Layer 2 persistent cache first even when offline.
      if (coverUrl && coverUrl.startsWith('/api/music/') && typeof getPersistentCoverBlob === 'function') {
        const readUrl = localCoverReadUrl(coverUrl) ?? coverUrl;
        const persisted =
          (await getPersistentCoverBlob(coverUrl).catch(() => null)) ??
          (readUrl !== coverUrl ? await getPersistentCoverBlob(readUrl).catch(() => null) : null);
        if (persisted?.blob && persisted.blob.size > 0 && IMAGE_MIME.test(persisted.blob.type)) {
          const objectUrl = URL.createObjectURL(persisted.blob);
          try {
            const image = await decodeImage(objectUrl, signal);
            if (image && !signal.aborted && generation === getMusicSafetyGeneration()) {
              const rawCover: StoredCoverBlob = {
                cover_key: trackKey,
                blob: persisted.blob,
                mime_type: persisted.blob.type,
                width: image.naturalWidth,
                height: image.naturalHeight,
              };
              const { cover: finalCover, renormalized } = await maybeRenormalizeOversizedCover(rawCover);
              if (renormalized) result.renormalized += 1;
              await linkCoverToOfflineRecording(recordingId, finalCover);
              notifyCoverBlobSaved(trackKey);
              recordPersistedHeal(journalKey, 'healed');
              result.healedLocal += 1;
              continue;
            }
          } finally {
            URL.revokeObjectURL(objectUrl);
          }
        }
      }

      networkEnabled = networkEnabled && permitsOnline(true) && consecutiveUpstreamFailures < MAX_CONSECUTIVE_UPSTREAM_FAILURES;
      if (!networkEnabled) {
        encounteredIncomplete = true;
        result.remainingMissing += 1;
        continue;
      }

      // If cover_url is missing or not a proxyable /api/music/ path, try resolving via YouTube ID.
      if (!coverUrl || !coverUrl.startsWith('/api/music/')) {
        usedCatalogCall = true;
        try {
          coverUrl = await resolveAndPersistMissingCoverUrl(recordingId, locale, market, signal);
        } catch (err) {
          result.remainingMissing += 1;
          if (err instanceof MusicCatalogApiError) {
            if (err.status === 404 || err.status === 410) {
              recordPersistedHeal(journalKey, 'missing_hard');
            } else if (err.status === 502 || err.status === 503) {
              recordPersistedHeal(journalKey, 'missing_soft');
              consecutiveUpstreamFailures += 1;
              if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) {
                encounteredIncomplete = true;
                networkEnabled = false;
              }
            } else {
              recordPersistedHeal(journalKey, 'missing_soft');
            }
          } else {
            encounteredIncomplete = true;
            networkEnabled = false;
          }
          if (signal.aborted) {
            encounteredIncomplete = true;
            result.aborted = true;
            break;
          }
          if (!permitsOnline(true)) {
            encounteredIncomplete = true;
            networkEnabled = false;
            continue;
          }
          await paceNetworkBatch(true);
          continue;
        }
        if (!coverUrl || !coverUrl.startsWith('/api/music/')) {
          recordPersistedHeal(journalKey, 'missing_soft');
          result.remainingMissing += 1;
          await paceNetworkBatch(true);
          continue;
        }
      }

      try {
        const downloaded = await loadArtwork(coverUrl, trackKey, signal);
        if (downloaded && !signal.aborted && generation === getMusicSafetyGeneration()) {
          const { cover: finalCover, renormalized } = await maybeRenormalizeOversizedCover(downloaded);
          if (renormalized) result.renormalized += 1;
          await linkCoverToOfflineRecording(recordingId, finalCover);
          notifyCoverBlobSaved(trackKey);
          recordPersistedHeal(journalKey, 'healed');
          consecutiveUpstreamFailures = 0;
          result.healedNetwork += 1;
        } else {
          recordPersistedHeal(journalKey, 'missing_soft');
          result.remainingMissing += 1;
        }
      } catch (err) {
        result.remainingMissing += 1;
        if (err instanceof MusicCatalogApiError) {
          if (err.status === 404 || err.status === 410) {
            recordPersistedHeal(journalKey, 'missing_hard');
          } else if (err.status === 502 || err.status === 503) {
            recordPersistedHeal(journalKey, 'missing_soft');
            consecutiveUpstreamFailures += 1;
            if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) {
              encounteredIncomplete = true;
              networkEnabled = false;
            }
          } else {
            recordPersistedHeal(journalKey, 'missing_soft');
          }
        } else {
          // Transient network/abort error: do NOT poison journal.
          encounteredIncomplete = true;
          networkEnabled = false;
        }
      }
      if (signal.aborted) {
        encounteredIncomplete = true;
        result.aborted = true;
        break;
      }
      if (!permitsOnline(true)) {
        encounteredIncomplete = true;
        networkEnabled = false;
        continue;
      }
      await paceNetworkBatch(usedCatalogCall);
    }

    // --- Pass C: Lightweight catalog cover resolution & Layer 2 warming for online liked/playlist tracks ---
    if (networkEnabled && !signal.aborted && generation === getMusicSafetyGeneration()) {
      const latestState = useMusicStore.getState();
      const likedIds = Object.keys(latestState.likedTracks ?? {});
      const playlistRecIds: string[] = [];
      for (const pl of Object.values(latestState.playlists ?? {})) {
        for (const ent of pl.entries ?? []) {
          if (ent.recording_id) playlistRecIds.push(ent.recording_id);
        }
      }
      const candidateIds = new Set<string>([...likedIds, ...playlistRecIds]);
      let resolvedInPassC = 0;

      // (a) Resolve missing cover_url for recordings with YouTube IDs (capped at 25 per automatic pass)
      for (const recordingId of candidateIds) {
        if (signal.aborted || generation !== getMusicSafetyGeneration() || !permitsOnline(true)) break;
        if (latestState.offlineIndex[recordingId]) continue;
        if (!opts.force && resolvedInPassC >= PASS_C_AUTO_RESOLVE_LIMIT) break;
        const rec = useMusicStore.getState().recordings[recordingId];
        if (!rec || rec.cover_url?.trim()) continue;
        const ytVideoId = extractYoutubeVideoIdForCover(recordingId, rec);
        if (!ytVideoId) continue;
        const journalKey = `track:${recordingId}`;
        if (!opts.force && isPersistedHealBlocked(journalKey, false)) continue;
        resolvedInPassC += 1;
        try {
          const discovered = await resolveAndPersistMissingCoverUrl(recordingId, locale, market, signal);
          if (discovered) {
            consecutiveUpstreamFailures = 0;
          } else {
            recordPersistedHeal(journalKey, 'missing_soft');
          }
        } catch (err) {
          if (err instanceof MusicCatalogApiError) {
            if (err.status === 404 || err.status === 410) {
              recordPersistedHeal(journalKey, 'missing_hard');
            } else if (err.status === 502 || err.status === 503) {
              recordPersistedHeal(journalKey, 'missing_soft');
              consecutiveUpstreamFailures += 1;
              if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) break;
            }
          } else {
            break;
          }
        }
        await sleepAbortable(BACKFILL_CATALOG_PACE_MS, signal);
      }

      // (b) Warm covers of liked tracks into Layer 2 (bounded so it respects the 250-entry LRU cap)
      let warmedLiked = 0;
      for (const recordingId of likedIds) {
        if (signal.aborted || generation !== getMusicSafetyGeneration() || !permitsOnline(true)) break;
        if (warmedLiked >= PASS_C_WARM_LIKED_LIMIT) break;
        const rec = useMusicStore.getState().recordings[recordingId];
        const url = normalizeMusicCoverUrl(rec?.cover_url);
        if (!url || !isCacheableMusicCoverUrl(url)) continue;
        if (isSessionOrPersistentHitSync(url)) continue;
        warmedLiked += 1;
        await resolveSessionCoverUrl(url).catch(() => null);
        await sleepAbortable(BACKFILL_IMAGE_PACE_MS, signal);
      }
    }
  } finally {
    if (backfillController === controller) backfillController = null;
    if (signal.aborted || generation !== getMusicSafetyGeneration()) {
      backfillState = 'idle';
      result.aborted = true;
    } else if (encounteredIncomplete) {
      backfillState = 'cooldown';
      backfillCooldownUntil = Date.now() + BACKFILL_COOLDOWN_MS;
    } else {
      backfillState = 'done';
    }
  }
  return result;
}

function clearRecoveries(): void {
  if (backfillTimer !== null) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  backfillController?.abort();
  backfillController = null;
  backfillState = 'idle';
  backfillCooldownUntil = 0;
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
  if (backfillTimer !== null) {
    clearTimeout(backfillTimer);
    backfillTimer = null;
  }
  backfillController?.abort();
  backfillController = null;
  if (backfillState === 'running') {
    backfillState = 'idle';
  }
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
