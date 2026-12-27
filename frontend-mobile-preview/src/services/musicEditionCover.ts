import type { Ref } from '../types/musicCatalog';
import type { MusicReleaseEdition, StoredCoverBlob } from '../types/musicLab';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { resolveEffectiveMusicMarket } from './musicMarket';
import { useMusicStore } from '../store/useMusicStore';
import { getCoverUrl, isMusicAccessDenied, musicAccessChanged, rememberMusicAccess } from './musicApi';
import { decodeCatalogErrorDetail, getCollectionManifest, MusicCatalogApiError, readCachedCatalogAlbum } from './musicCatalogApi';
import {
  editionRefFromOfflineCover,
  editionRefFromReleaseId,
  editionReleaseId,
  exactEditionCoverCandidates,
  isIdbCoverUri,
  isYoutubeMusicAlbumId,
  localCoverReadUrl,
  matchesReleaseId,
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
import {
  findLocalSiblingCoverKey,
  getCoverBlob,
  putRecoveredCoverBlob,
  saveCoverAndLinkRecordingOffline,
  saveCoverAndLinkReleaseOffline,
} from './musicOfflineDb';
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

// Persisted cover-heal journal v2: eliminates 7-day poisoning of legacy MPREb_/OLAK5uy_ IDs,
// never persists transient offline/network errors, and bounds retries cleanly.
const HEAL_JOURNAL_KEY = 'imagex_music_cover_heal_v2';
const LEGACY_HEAL_JOURNAL_KEY = 'imagex_music_cover_heal_v1';
const HEAL_JOURNAL_MAX = 400;
const HEAL_MISSING_SOFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const HEAL_MISSING_HARD_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const HEAL_MAX_ATTEMPTS = 3;
const BACKFILL_MAX_PER_SESSION = 30;
const BACKFILL_PACE_MS = 250;
const BACKFILL_COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_UPSTREAM_FAILURES = 3;

interface PersistedHealEntry {
  status: 'healed' | 'missing_soft' | 'missing_hard' | 'permanent_skip';
  checkedAt: number;
  /** -1 represents permanent (healed or permanent_skip), otherwise epoch ms */
  nextRetryAt: number;
  attempts: number;
  v: 2;
}

let healJournalCache: Record<string, PersistedHealEntry> | null = null;
let legacyJournalRemoved = false;

function loadHealJournal(): Record<string, PersistedHealEntry> {
  if (healJournalCache) return healJournalCache;
  try {
    if (typeof localStorage !== 'undefined') {
      if (!legacyJournalRemoved) {
        localStorage.removeItem(LEGACY_HEAL_JOURNAL_KEY);
        legacyJournalRemoved = true;
      }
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
      if (!legacyJournalRemoved) {
        localStorage.removeItem(LEGACY_HEAL_JOURNAL_KEY);
        legacyJournalRemoved = true;
      }
      localStorage.setItem(HEAL_JOURNAL_KEY, JSON.stringify(journal));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

function isPersistedHealBlocked(key: string, allowHealedSkip = false): boolean {
  const journal = loadHealJournal();
  const entry = journal[key];
  if (!entry || entry.v !== 2) return false;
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
    journal[key] = { status: 'healed', checkedAt: now, nextRetryAt: -1, attempts: 0, v: 2 };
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
      v: 2,
    };
  } else {
    const ttl = effectiveKind === 'missing_hard' ? HEAL_MISSING_HARD_TTL_MS : HEAL_MISSING_SOFT_TTL_MS;
    journal[key] = {
      status: effectiveKind,
      checkedAt: now,
      nextRetryAt: now + ttl,
      attempts: nextAttempts,
      v: 2,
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
let backfillSingleFlight: Promise<void> | null = null;
let backfillController: AbortController | null = null;
let backfillTimer: ReturnType<typeof setTimeout> | null = null;
let backfillCooldownUntil = 0;
let backfillLastLocale: 'pt-BR' | 'en-US' = 'pt-BR';
let backfillLastServerEpoch = -1;
let backfillListenersBound = false;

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
  return (
    requested &&
    navigator.onLine &&
    canAttemptNetwork() &&
    !isMusicAccessDenied() &&
    !useMusicPreferencesStore.getState().offlineModeManual
  );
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

function bindBackfillLifecycleListeners(): void {
  if (backfillListenersBound || typeof window === 'undefined') return;
  backfillListenersBound = true;
  backfillLastServerEpoch = getServerHealthSnapshot().recoveryEpoch;
  const maybeReschedule = (force = false) => {
    if (backfillState === 'running' || backfillState === 'done') return;
    if (!force && backfillState === 'cooldown' && Date.now() < backfillCooldownUntil) return;
    if (!permitsOnline(true)) return;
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
 * Bounded, state-machine-driven backfill for legacy downloaded albums AND orphan tracks
 * (`release_id === null`) missing a local cover blob in IndexedDB.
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
    backfillSingleFlight = runLegacyCoverBackfill(backfillLastLocale)
      .catch(() => undefined)
      .finally(() => {
        backfillSingleFlight = null;
      });
  }, 1500);
}

async function runLegacyCoverBackfill(locale: 'pt-BR' | 'en-US'): Promise<void> {
  if (backfillState === 'running') return;
  backfillState = 'running';
  const controller = new AbortController();
  backfillController = controller;
  const { signal } = controller;
  const generation = getMusicSafetyGeneration();
  let encounteredIncomplete = false;
  let consecutiveUpstreamFailures = 0;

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

    let fetchedCount = 0;

    // --- Pass A: Releases (albums/EPs/singles with release_id) ---
    for (const { releaseId, recordingIds } of releaseMap.values()) {
      if (signal.aborted || generation !== getMusicSafetyGeneration()) {
        encounteredIncomplete = true;
        break;
      }
      if (isPersistedHealBlocked(releaseId, true)) continue;

      const rel = state.releases[releaseId];
      const canonicalRef = isYoutubeMusicAlbumId(releaseId)
        ? ({ provider: 'youtube_music', kind: 'album', id: releaseId } as Ref<'album'>)
        : (recordingIds[0] && state.offlineIndex[recordingIds[0]]
            ? editionRefFromOfflineCover(state.offlineIndex[recordingIds[0]])
            : null) ?? editionRefFromReleaseId(releaseId);
      const canonicalReleaseId = editionReleaseId(canonicalRef);

      // Step 1 (100% local, ZERO network): IDB cover keys + track-cover + sibling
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
        const needsLink = Object.values(useMusicStore.getState().offlineIndex).some(
          (rec) => matchesReleaseId(rec.release_id, releaseId) && !rec.cover_blob_key,
        );
        if (needsLink) {
          await linkCoverToOfflineRelease(releaseId, localBlob);
          notifyCoverBlobSaved(localBlob.cover_key);
        }
        recordPersistedHeal(releaseId, 'healed');
        continue;
      }

      // Step 2: Network heal (strictly gated by real server reachability)
      if (!permitsOnline(true)) {
        encounteredIncomplete = true;
        break;
      }
      if (fetchedCount >= BACKFILL_MAX_PER_SESSION) {
        encounteredIncomplete = true;
        break;
      }
      if (canonicalRef.provider === 'device' && !rel?.cover_art?.cover_id) {
        recordPersistedHeal(releaseId, 'missing_soft');
        continue;
      }
      fetchedCount += 1;
      try {
        const recovered = await requestEditionCover(canonicalRef, locale, signal);
        if (recovered) {
          consecutiveUpstreamFailures = 0;
        }
      } catch (err) {
        if (err instanceof MusicCatalogApiError && (err.status === 502 || err.status === 503)) {
          recordPersistedHeal(releaseId, 'missing_soft');
          consecutiveUpstreamFailures += 1;
          if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) {
            encounteredIncomplete = true;
            break;
          }
        } else {
          encounteredIncomplete = true;
          break;
        }
      }
      if (signal.aborted || !permitsOnline(true)) {
        encounteredIncomplete = true;
        break;
      }
      await new Promise((r) => setTimeout(r, BACKFILL_PACE_MS));
    }

    // --- Pass B: Legacy orphan tracks (release_id === null) ---
    for (const recordingId of orphanRecordingIds) {
      if (signal.aborted || generation !== getMusicSafetyGeneration()) {
        encounteredIncomplete = true;
        break;
      }
      const journalKey = `track:${recordingId}`;
      if (isPersistedHealBlocked(journalKey, true)) continue;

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
        if (off.cover_blob_key !== localBlob.cover_key) {
          await linkCoverToOfflineRecording(recordingId, localBlob);
          notifyCoverBlobSaved(localBlob.cover_key);
        }
        recordPersistedHeal(journalKey, 'healed');
        continue;
      }

      if (!permitsOnline(true)) {
        encounteredIncomplete = true;
        break;
      }
      if (fetchedCount >= BACKFILL_MAX_PER_SESSION) {
        encounteredIncomplete = true;
        break;
      }
      const rec = useMusicStore.getState().recordings[recordingId];
      const coverUrl = rec?.cover_url;
      if (!coverUrl || !coverUrl.startsWith('/api/music/')) {
        recordPersistedHeal(journalKey, 'missing_soft');
        continue;
      }
      fetchedCount += 1;
      try {
        const downloaded = await loadArtwork(coverUrl, trackKey, signal);
        if (downloaded && !signal.aborted && generation === getMusicSafetyGeneration()) {
          await linkCoverToOfflineRecording(recordingId, downloaded);
          notifyCoverBlobSaved(trackKey);
          recordPersistedHeal(journalKey, 'healed');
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
            if (consecutiveUpstreamFailures >= MAX_CONSECUTIVE_UPSTREAM_FAILURES) {
              encounteredIncomplete = true;
              break;
            }
          } else {
            recordPersistedHeal(journalKey, 'missing_soft');
          }
        } else {
          // Transient network/abort error: do NOT poison journal.
          encounteredIncomplete = true;
          break;
        }
      }
      if (signal.aborted || !permitsOnline(true)) {
        encounteredIncomplete = true;
        break;
      }
      await new Promise((r) => setTimeout(r, BACKFILL_PACE_MS));
    }
  } finally {
    if (backfillController === controller) backfillController = null;
    if (signal.aborted || generation !== getMusicSafetyGeneration()) {
      backfillState = 'idle';
    } else if (encounteredIncomplete) {
      backfillState = 'cooldown';
      backfillCooldownUntil = Date.now() + BACKFILL_COOLDOWN_MS;
    } else {
      backfillState = 'done';
    }
  }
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
