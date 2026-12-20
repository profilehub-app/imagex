/**
 * Typed HTTP client for /api/music/catalog/v1/* (Phase 3 / C4).
 *
 * Features:
 * - Session RAM cache + in-flight Promise deduplication
 * - AbortController cancellation + generation guard
 * - Transient IDB discovery snapshot fallback (never for search/radio/cursors)
 * - FastAPI error decoding (401 LAN pairing, 403 Safe Mode, 410 cursor expired, 429 Retry-After)
 */

import { resolveApiUrl } from './apiBase';
import type {
  AlbumDetail,
  AlbumRow,
  CatalogOccurrence,
  Entry,
  Manifest,
  VerificationUpdate,
  VerificationResponse,
  Album,
  ArtistDetail,
  ArtistSection,
  Episode,
  Feed,
  Filter,
  Item,
  MediaAccess,
  Page,
  Playlist,
  PlaylistDetail,
  PodcastDetail,
  ProvidersData,
  Radio,
  Result,
  Search,
  Song,
} from '../types/musicCatalog';
import type { AudioTelemetry, QualityProfile } from '../types/musicLab';
import { detectSupportedAudioCodecs, rememberMusicAccess } from './musicApi';
import {
  clearMusicCatalogCache,
  deleteCatalogSnapshotsByPrefix,
  isMusicCatalogCacheSafeModeLocked,
  readCatalogSnapshot,
  setMusicCatalogCacheSafeModeLocked,
  writeCatalogSnapshot,
} from './musicCatalogCache';

const CATALOG_BASE = '/api/music/catalog/v1';
const DEVICE_ID_STORAGE_KEY = 'imagex_music_device_id_v1';

export interface CatalogQueryOptions {
  locale?: 'pt-BR' | 'en-US';
  market?: string;
  limit?: number;
  cursor?: string | null;
  signal?: AbortSignal;
  bypassCache?: boolean;
  allowPersistentSnapshot?: boolean;
  refresh?: boolean;
}

export class MusicCatalogApiError extends Error {
  status: number;
  detail: string;
  retryAfterSec: number | null;

  constructor(status: number, detail: string, retryAfterSec: number | null = null) {
    super(detail || `catalog_http_${status}`);
    this.name = 'MusicCatalogApiError';
    this.status = status;
    this.detail = detail;
    this.retryAfterSec = retryAfterSec;
  }

  get requiresLanPairing(): boolean {
    return this.status === 401 && this.detail === 'lan_token_required';
  }

  get isSafeModeBlocked(): boolean {
    return this.status === 403 && this.detail === 'music_unclassified_in_safe_mode';
  }

  get isCursorExpired(): boolean {
    return this.status === 410;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

let sessionGeneration = 0;
const sessionRamCache = new Map<string, { value: unknown; expiresAt: number }>();
const inflightRequests = new Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>();
let cachedDeviceId: string | null = null;

export function getOrCreateMusicDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  try {
    const existing = typeof localStorage !== 'undefined' ? localStorage.getItem(DEVICE_ID_STORAGE_KEY) : null;
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) {
      cachedDeviceId = existing;
      return existing;
    }
  } catch {
    // Safari private mode / restricted storage
  }
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
      : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  cachedDeviceId = generated;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    }
  } catch {
    // Ignore storage write errors
  }
  return generated;
}

export function resetMusicCatalogClientSession(lockSafeMode = false): void {
  sessionGeneration += 1;
  for (const pending of bindingRequests.values()) pending.controller.abort();
  bindingRequests.clear();
  mediaBindings.clear();
  displayCollections.clear();
  sessionRamCache.clear();
  inflightRequests.clear();
  setMusicCatalogCacheSafeModeLocked(lockSafeMode);
  if (lockSafeMode) {
    void clearMusicCatalogCache();
  }
}

export function decodeCatalogErrorDetail(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const raw = (body as { detail?: unknown }).detail;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && raw.length > 0) return 'catalog_invalid_argument';
  }
  return `catalog_http_${status}`;
}

function buildQuery(opts?: CatalogQueryOptions, extra?: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  if (opts?.locale) params.set('locale', opts.locale);
  if (opts?.market) params.set('market', opts.market);
  if (typeof opts?.limit === 'number') params.set('limit', String(opts.limit));
  if (opts?.cursor) params.set('cursor', opts.cursor);
  if (opts?.refresh === true) params.set('refresh', '1');
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') params.set(k, v);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function sessionTtlMs(op: string): number {
  if (op === 'radio') return 300_000;
  if (op === 'search') return 120_000;
  return 300_000;
}

function collectionPageWithCursor(op: string, result: unknown): boolean {
  if (op !== 'playlist' && op !== 'album') return false;
  const value = result as { data?: { entries?: { next_cursor?: unknown }; tracks?: { next_cursor?: unknown } } } | null;
  const page = op === 'playlist' ? value?.data?.entries : value?.data?.tracks;
  return typeof page?.next_cursor === 'string' && page.next_cursor.length > 0;
}

/** Old offline snapshots may contain expired opaque cursors. Keep their rows but never resume them. */
function stripSnapshotCollectionCursor<T>(op: string, result: Result<T>): Result<T> {
  if (!collectionPageWithCursor(op, result)) return result;
  const data = result.data as T & Record<string, unknown>;
  const pageKey = op === 'playlist' ? 'entries' : 'tracks';
  const page = data[pageKey] as Record<string, unknown>;
  const issues = result.issues ?? [];
  return {
    ...result,
    data: { ...data, [pageKey]: { ...page, next_cursor: null } },
    partial: true,
    issues: issues.some(issue => issue.code === 'catalog_validation_limit' && issue.retryable)
      ? issues
      : [...issues, { section: op, code: 'catalog_validation_limit', retryable: true }],
  };
}

async function catalogGet<T>(
  op: string,
  path: string,
  opts?: CatalogQueryOptions,
  canonicalCacheKey?: string,
): Promise<Result<T>> {
  if (isMusicCatalogCacheSafeModeLocked()) {
    throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
  }
  if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const startGen = sessionGeneration;
  const cacheKey = canonicalCacheKey || `${op}|${path}`;
  const inflightKey = `${op}|${path}`;
  const hasCursor = Boolean(opts?.cursor);
  const bypass = Boolean(opts?.bypassCache || opts?.refresh);

  if (!bypass) {
    const cached = sessionRamCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && !hasCursor && !collectionPageWithCursor(op, cached.value)) {
      return cached.value as Result<T>;
    }
    if (cached && (hasCursor || collectionPageWithCursor(op, cached.value))) sessionRamCache.delete(cacheKey);
  }

  const existing = inflightRequests.get(inflightKey);
  if (existing && !bypass && existing.signal === opts?.signal && !existing.signal?.aborted) {
    return existing.promise as Promise<Result<T>>;
  }

  let promise!: Promise<Result<T>>;
  promise = (async (): Promise<Result<T>> => {
    try {
      const res = await fetch(`${CATALOG_BASE}${path}`, {
        method: 'GET',
        credentials: 'same-origin',
        signal: opts?.signal,
        headers: {
          Accept: 'application/json',
          'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
        },
      });
      rememberMusicAccess(res.status);
      if (!res.ok) {
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        const retryHeader = res.headers.get('retry-after');
        const retryAfter = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : null;
        const detail = decodeCatalogErrorDetail(body, res.status);
        throw new MusicCatalogApiError(res.status, detail, retryAfter);
      }
      const data = (await res.json()) as Result<T>;
      if (sessionGeneration !== startGen || isMusicCatalogCacheSafeModeLocked()) {
        throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
      }
      const skipCacheForArtist =
        (op === 'artist' || op === 'artist_section') &&
        (data.partial === true || Boolean(data.issues?.some((issue) => issue.retryable)));
      const homeHasEditorialFailure =
        op === 'home' &&
        Boolean(data.issues?.some((issue) => issue.retryable && issue.section === 'editorial_remote'));
      if (homeHasEditorialFailure) {
        sessionRamCache.delete(cacheKey);
        if (!hasCursor && opts?.allowPersistentSnapshot !== false) {
          const snap = await readCatalogSnapshot<Result<T>>(cacheKey);
          if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          if (snap && Array.isArray((snap.data as { items?: unknown[] } | undefined)?.items) && ((snap.data as { items: unknown[] }).items.length > 0)) {
            return {
              ...stripSnapshotCollectionCursor(op, snap),
              freshness: 'stale' as const,
              partial: true,
              issues: data.issues,
            };
          }
        }
        return data;
      }
      if (
        skipCacheForArtist ||
        data.issues?.some((issue) => issue.retryable && (op === 'search' || op === 'playlist'))
      ) {
        sessionRamCache.delete(cacheKey);
        return data;
      }
      if (data.freshness === 'fresh' && !hasCursor && !collectionPageWithCursor(op, data)) {
        const ttl = op === 'home' && data.partial ? 60_000 : sessionTtlMs(op);
        sessionRamCache.set(cacheKey, { value: data, expiresAt: Date.now() + ttl });
        if (opts?.allowPersistentSnapshot !== false || opts?.refresh) {
          void writeCatalogSnapshot(cacheKey, op, data, hasCursor);
        }
      } else {
        sessionRamCache.delete(cacheKey);
      }
      return data;
    } catch (err) {
      // Fall back to transient IDB snapshot on network failures or transient 502/503/504 upstream errors (never 401/403/404/410/422)
      const isFallbackEligible =
        !(err instanceof MusicCatalogApiError) ||
        err.status === 502 ||
        err.status === 503 ||
        err.status === 504;
      if (
        isFallbackEligible &&
        !(err instanceof DOMException && err.name === 'AbortError') &&
        !hasCursor &&
        opts?.allowPersistentSnapshot !== false &&
        !isMusicCatalogCacheSafeModeLocked()
      ) {
        const snap = await readCatalogSnapshot<Result<T>>(cacheKey);
        if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (sessionGeneration !== startGen || isMusicCatalogCacheSafeModeLocked()) {
          throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
        }
        if (snap) {
          return { ...stripSnapshotCollectionCursor(op, snap), freshness: 'stale' as const, partial: true };
        }
      }
      throw err;
    } finally {
      if (inflightRequests.get(inflightKey)?.promise === promise) {
        inflightRequests.delete(inflightKey);
      }
    }
  })();

  inflightRequests.set(inflightKey, { promise, signal: opts?.signal });
  return promise;
}

export function getCatalogProviders(opts?: CatalogQueryOptions): Promise<Result<ProvidersData>> {
  return catalogGet<ProvidersData>('providers', '/providers', opts);
}

export function getCatalogHome(provider: string, opts?: CatalogQueryOptions): Promise<Result<Feed>> {
  return catalogGet<Feed>('home', `/${encodeURIComponent(provider)}/home${buildQuery(opts)}`, opts);
}

export async function readCatalogHomeSnapshot(
  provider: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Feed> | null> {
  if (isMusicCatalogCacheSafeModeLocked()) return null;
  const path = `/${encodeURIComponent(provider)}/home${buildQuery({ ...opts, refresh: false })}`;
  return readCatalogSnapshot<Result<Feed>>(`home|${path}`);
}

export function getCatalogExplore(provider: string, opts?: CatalogQueryOptions): Promise<Result<Feed>> {
  return catalogGet<Feed>('explore', `/${encodeURIComponent(provider)}/explore${buildQuery(opts)}`, opts);
}

function buildCollectionCanonicalCacheKey(
  provider: string,
  collectionId: string,
  opts?: CatalogQueryOptions,
): string {
  const canonicalPath = `/${encodeURIComponent(provider)}/collections/${encodeURIComponent(collectionId)}${buildQuery({ ...opts, refresh: false })}`;
  return `collection|${canonicalPath}`;
}

export function getCatalogCollection(
  provider: string,
  collectionId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Page<Item>>> {
  const requestPath = `/${encodeURIComponent(provider)}/collections/${encodeURIComponent(collectionId)}${buildQuery(opts)}`;
  const canonicalCacheKey = buildCollectionCanonicalCacheKey(provider, collectionId, opts);
  return catalogGet<Page<Item>>(
    'collection',
    requestPath,
    opts,
    canonicalCacheKey,
  );
}

export async function readCatalogCollectionSnapshot(
  provider: string,
  collectionId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Page<Item>> | null> {
  if (isMusicCatalogCacheSafeModeLocked()) {
    return null;
  }
  const canonicalCacheKey = buildCollectionCanonicalCacheKey(provider, collectionId, opts);
  return readCatalogSnapshot<Result<Page<Item>>>(canonicalCacheKey);
}

export function getCatalogMood(
  provider: string,
  moodId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Page<Playlist>>> {
  return catalogGet<Page<Playlist>>(
    'mood',
    `/${encodeURIComponent(provider)}/moods/${encodeURIComponent(moodId)}${buildQuery(opts)}`,
    opts,
  );
}

export function searchCatalog(
  provider: string,
  query: string,
  filter: Filter = 'all',
  opts?: CatalogQueryOptions,
): Promise<Result<Search>> {
  return catalogGet<Search>(
    'search',
    `/${encodeURIComponent(provider)}/search${buildQuery(opts, { q: query, filter })}`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export function searchCatalogAggregated(
  query: string,
  filter: Filter = 'all',
  opts?: CatalogQueryOptions,
): Promise<Result<Search>> {
  return catalogGet<Search>(
    'search',
    `/search${buildQuery(opts, { q: query, filter })}`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export function getCatalogArtist(
  provider: string,
  artistId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<ArtistDetail>> {
  return catalogGet<ArtistDetail>(
    'artist',
    `/${encodeURIComponent(provider)}/artists/${encodeURIComponent(artistId)}${buildQuery(opts)}`,
    opts,
  );
}

export function getCatalogArtistSection(
  provider: string,
  artistId: string,
  section: ArtistSection,
  opts?: CatalogQueryOptions,
): Promise<Result<Page<Item>>> {
  return catalogGet<Page<Item>>(
    'artist',
    `/${encodeURIComponent(provider)}/artists/${encodeURIComponent(artistId)}/${encodeURIComponent(section)}${buildQuery(opts)}`,
    opts,
  );
}

export async function invalidateCatalogAlbumCache(provider: string, albumId: string): Promise<void> {
  displayCollections.clear();
  const cleanId = (albumId || '').replace(/^catalog:[^:]+:/, '').trim();
  const ids = Array.from(new Set([albumId, cleanId].filter(Boolean)));
  for (const id of ids) {
    const prefix = `album|/${encodeURIComponent(provider)}/albums/${encodeURIComponent(id)}`;
    for (const key of Array.from(sessionRamCache.keys())) {
      if (key === prefix || key.startsWith(`${prefix}?`)) {
        sessionRamCache.delete(key);
      }
    }
    await deleteCatalogSnapshotsByPrefix(prefix);
  }
}

export const MAX_VERIFICATION_BATCH = 8;
// Complete, short-lived views only. Never persist a cursor or a media lease.
const displayCollections = new Map<string, { value: unknown; expires: number }>();
export function displayCacheScope() {
  return isMusicCatalogCacheSafeModeLocked() || typeof window === 'undefined'
    ? null : JSON.stringify([sessionGeneration, getOrCreateMusicDeviceId()]);
}
export function recentCollection<T>(scope: string, key: string, save?: T, previous?: T): T | undefined {
  if (scope !== displayCacheScope()) return;
  const id = scope + key;
  const cached = displayCollections.get(id);
  if (save) {
    if (previous) {
      // A resumed view may advance its checks, never extend the original TTL
      // or overwrite a newer refresh.
      if (cached?.value === previous && cached.expires > Date.now()) cached.value = save;
      return;
    }
    displayCollections.delete(id);
    displayCollections.set(id, { value: save, expires: Date.now() + 45_000 });
    if (displayCollections.size > 8) displayCollections.delete(displayCollections.keys().next().value!);
    return;
  }
  if (cached && cached.expires > Date.now()) return cached.value as T;
  displayCollections.delete(id);
}
const mediaBindings = new Map<string, { value: string; expires: number }>();
type BindingRequest = { controller: AbortController; result: Promise<string>; consumers: number };
const bindingRequests = new Map<string, BindingRequest>();
// Renew before the server expires its 10 minute lease, including after a suspended tab.
const MEDIA_LEASE_MS = 9 * 60_000;
function bindingKey(occurrence: CatalogOccurrence) {
  const { provider, id, edition_id, version } = occurrence.audio;
  return JSON.stringify([provider, occurrence.kind, occurrence.collection_id, occurrence.entry_id,
    occurrence.market, occurrence.locale, occurrence.source_id, occurrence.position, id, edition_id, version]);
}

export function rememberBinding(occurrence: CatalogOccurrence, binding: string) {
  mediaBindings.set(bindingKey(occurrence), { value: binding, expires: Date.now() + MEDIA_LEASE_MS });
  if (mediaBindings.size > 4096) mediaBindings.delete(mediaBindings.keys().next().value!);
}

export async function catalogBinding(occurrence: CatalogOccurrence, refresh = false, signal?: AbortSignal) {
  if (signal?.aborted || isMusicCatalogCacheSafeModeLocked()) throw new DOMException('Aborted', 'AbortError');
  const key = bindingKey(occurrence);
  const cached = mediaBindings.get(key);
  if (cached && !refresh && cached.expires > Date.now()) return cached.value;
  if (refresh) mediaBindings.delete(key);
  let pending = bindingRequests.get(key);
  if (!pending) {
    const controller = new AbortController();
    const result = renewBinding(occurrence, controller.signal).finally(() => {
      if (bindingRequests.get(key)?.controller === controller) bindingRequests.delete(key);
    });
    pending = { controller, result, consumers: 0 };
    bindingRequests.set(key, pending);
  }
  const request = pending;
  request.consumers++;
  return new Promise<string>((resolve, reject) => {
    const cancel = () => {
      if (--request.consumers === 0 && bindingRequests.get(key) === request) {
        bindingRequests.delete(key);
        request.controller.abort();
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    request.result.then(resolve, reject).finally(() => signal?.removeEventListener('abort', cancel));
  });
}

async function renewBinding(occurrence: CatalogOccurrence, signal: AbortSignal) {
  const { kind, collection_id: collection, market, locale, audio } = occurrence;
  const options = { locale, market, signal, limit: 50 };
  let cursor: string | null = null;
  let revision: string | undefined;
  do {
    const result: Result<AlbumDetail | PlaylistDetail> = await getCollectionManifest(
      kind, audio.provider, collection, { ...options, cursor });
    const manifest = result.data.manifest!;
    if (revision && manifest.revision !== revision) manifestError();
    revision = manifest.revision;
    const page = 'entries' in result.data ? result.data.entries : result.data.tracks;
    const row = page.items.find(r => r.position === occurrence.position);
    if (row?.entry_id && occurrence.source_id && row.catalog_source_id === occurrence.source_id) {
      const actual = row.resolution?.audio ?? (await verifyCollection(kind, audio.provider, collection,
        manifest, [row.entry_id], options))[0].resolution.audio;
      if (!actual || actual.id !== audio.id || actual.provider !== audio.provider ||
          actual.version !== audio.version || actual.edition_id !== audio.edition_id) break;
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      rememberBinding(occurrence, actual.binding_id);
      return actual.binding_id;
    }
    if (manifest.through_position >= occurrence.position || page.next_cursor === cursor) break;
    cursor = page.next_cursor;
  } while (cursor);
  throw new MusicCatalogApiError(409, 'catalog_recording_changed');
}

function boundStreamPath(key: string) {
  return resolveApiUrl(`/api/music/media/catalog/${encodeURIComponent(key)}?device=${encodeURIComponent(getOrCreateMusicDeviceId())}`);
}

export function readyStreamUrl(occurrence: CatalogOccurrence): string | null {
  if (isMusicCatalogCacheSafeModeLocked()) return null;
  const cached = mediaBindings.get(bindingKey(occurrence));
  return cached && cached.expires > Date.now() ? boundStreamPath(cached.value) : null;
}

/** Prime WebKit's initial range negotiation without loading a second audio element. */
export async function warmVerifiedStream(url: string, signal: AbortSignal) {
  if (signal.aborted || isMusicCatalogCacheSafeModeLocked() || !url.includes('/api/music/media/catalog/')) return;
  const res = await fetch(url, { signal, headers: { Range: 'bytes=0-1' }, cache: 'no-store', redirect: 'error' });
  if (res.status === 206 && res.headers.get('content-length') === '2') await res.arrayBuffer();
  else await res.body?.cancel();
}

export async function verifiedStreamUrl(occurrence: CatalogOccurrence, refresh = false, signal?: AbortSignal) {
  return boundStreamPath(await catalogBinding(occurrence, refresh, signal));
}
type CollectionKind = 'album' | 'playlist';

function manifestError(): never {
  throw new MusicCatalogApiError(502, 'catalog_manifest_invalid');
}

function validateOccurrence(row: Entry | AlbumRow | VerificationUpdate, provider: string): void {
  const { song, resolution: r, art_owner: owner } = row;
  if (!row.entry_id || !Number.isSafeInteger(row.position) || !(row.position! > 0) ||
      !r || !Number.isSafeInteger(r.seq) || r.seq < 0 || song?.ref?.provider !== provider ||
      song.ref.kind !== 'song' || !song.ref.id || !song.title ||
      (song.art && (!owner || owner.provider !== provider || !owner.id ||
        !['recording', 'edition'].includes(owner.kind)))) manifestError();
  if (r.status === 'verified') {
    const audio = r.audio;
    if (!song.available || !audio?.binding_id || audio.id !== song.ref.id || audio.provider !== provider ||
      (song.album && (audio.edition_id !== song.album.id || song.album.provider !== provider))) manifestError();
  } else if (!['pending', 'retryable_error', 'unavailable'].includes(r.status) || r.audio !== null ||
      song.available !== false || song.can_stream !== false || song.can_save_offline !== false ||
      song.can_export !== false) manifestError();
}

export function validateManifestPage(result: Result<PlaylistDetail | AlbumDetail>, kind: CollectionKind,
  provider: string, id: string): void {
  const detail = result?.data;
  const m = detail?.manifest;
  if (!m || !m.session_id || !m.revision || result.schema_version !== 1 || result.freshness !== 'fresh' ||
      !Number.isSafeInteger(m.first_position) || m.first_position < 1 ||
      !Number.isSafeInteger(m.through_position) || typeof m.origin_exhausted !== 'boolean' ||
      !Array.isArray(m.filtered_positions) || ('entries' in detail) !== (kind === 'playlist')) manifestError();
  const [ref, page] = 'entries' in detail ? [detail.playlist.ref, detail.entries] : [detail.album.ref, detail.tracks];
  if (ref.provider !== provider || ref.id !== id || ref.kind !== kind || !Array.isArray(page.items) ||
      (m.origin_exhausted ? page.next_cursor !== null : typeof page.next_cursor !== 'string' || !page.next_cursor) ||
      (m.total_exact !== null && (!Number.isSafeInteger(m.total_exact) || m.total_exact < m.through_position ||
        (m.origin_exhausted && m.total_exact !== m.through_position)))) manifestError();
  const positions = new Set<number>();
  const ids = new Set<string>();
  const visit = (n: number) => {
    if (!Number.isSafeInteger(n) || n < m.first_position || n > m.through_position || positions.has(n)) manifestError();
    positions.add(n);
  };
  m.filtered_positions.forEach(visit);
  let previous = 0;
  for (const row of page.items) {
    validateOccurrence(row, provider);
    if (!row.entry_id || !row.position || row.position <= previous || ids.has(row.entry_id)) manifestError();
    ids.add(row.entry_id);
    visit(row.position);
    previous = row.position;
  }
  if (positions.size !== m.through_position - m.first_position + 1 ||
      (!positions.size && (m.first_position !== 1 || !m.origin_exhausted))) manifestError();
}

async function manifestRequest<T>(path: string, signal?: AbortSignal, payload?: unknown): Promise<T> {
  const gen = sessionGeneration;
  if (isMusicCatalogCacheSafeModeLocked()) throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
  const res = await fetch(CATALOG_BASE + path, {
    credentials: 'same-origin', cache: 'no-store', signal,
    method: payload ? 'POST' : 'GET', body: payload ? JSON.stringify(payload) : undefined,
    headers: { Accept: 'application/json', 'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
      ...(payload ? { 'Content-Type': 'application/json' } : {}) },
  });
  const body = await res.json().catch(() => null);
  if (signal?.aborted || gen !== sessionGeneration || isMusicCatalogCacheSafeModeLocked()) {
    throw new DOMException('Aborted', 'AbortError');
  }
  rememberMusicAccess(res.status);
  if (!res.ok) throw new MusicCatalogApiError(res.status, decodeCatalogErrorDetail(body, res.status),
    Number(res.headers.get('retry-after')) || null);
  if (!body) manifestError();
  return body;
}

export async function getCollectionManifest<K extends CollectionKind>(
  kind: K, provider: string, id: string, opts: CatalogQueryOptions,
): Promise<Result<K extends 'album' ? AlbumDetail : PlaylistDetail>> {
  const path = `/${encodeURIComponent(provider)}/${kind}s/${encodeURIComponent(id)}`;
  const result = await manifestRequest<Result<K extends 'album' ? AlbumDetail : PlaylistDetail>>(
    path + buildQuery(opts, { manifest: '1' }), opts.signal);
  validateManifestPage(result, kind, provider, id);
  return result;
}

export async function verifyCollection(kind: CollectionKind, provider: string, id: string,
  manifest: Manifest, ids: string[], opts: CatalogQueryOptions): Promise<VerificationUpdate[]> {
  if (!ids.length || ids.length > MAX_VERIFICATION_BATCH || new Set(ids).size !== ids.length) manifestError();
  const path = `/${encodeURIComponent(provider)}/${kind}s/${encodeURIComponent(id)}/verification`;
  const result = await manifestRequest<VerificationResponse>(
    path + buildQuery({ market: opts.market, locale: opts.locale }), opts.signal,
    { session_id: manifest.session_id, revision: manifest.revision, entry_ids: ids });
  if (result.session_id !== manifest.session_id || result.revision !== manifest.revision ||
      !Array.isArray(result.updates) || result.updates.length !== ids.length) manifestError();
  result.updates.forEach((row, index) => {
    validateOccurrence(row, provider);
    if (row.entry_id !== ids[index]) manifestError();
  });
  return result.updates;
}

export function getCatalogAlbum(
  provider: string,
  albumId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<AlbumDetail>> {
  const basePath = `/${encodeURIComponent(provider)}/albums/${encodeURIComponent(albumId)}`;
  const canonicalPath = `${basePath}${buildQuery({ ...opts, refresh: false })}`;
  const requestPath = opts?.refresh
    ? `${basePath}${buildQuery(opts)}`
    : canonicalPath;
  return catalogGet<AlbumDetail>(
    'album',
    requestPath,
    opts?.refresh ? { ...opts, bypassCache: true } : opts,
    `album|${canonicalPath}`,
  );
}

/** Reuse artwork metadata from a previously opened album without making a catalog request. */
export async function readCachedCatalogAlbum(
  provider: string,
  albumId: string,
  locale: 'pt-BR' | 'en-US',
  market?: string,
): Promise<Album | null> {
  if (isMusicCatalogCacheSafeModeLocked()) return null;
  const base = `album|/${encodeURIComponent(provider)}/albums/${encodeURIComponent(albumId)}`;
  for (const [key, cached] of sessionRamCache) {
    if (cached.expiresAt <= Date.now() || (key !== base && !key.startsWith(`${base}?`))) continue;
    const album = (cached.value as Result<AlbumDetail>).data.album;
    if (album.art?.role === 'cover') return album;
  }
  const effectiveMarket = market && /^[A-Z]{2}$/.test(market) ? market : locale === 'pt-BR' ? 'BR' : 'US';
  const key = `${base}${buildQuery({ locale, market: effectiveMarket, limit: 50 })}`;
  const snapshot = await readCatalogSnapshot<Result<AlbumDetail>>(key);
  return snapshot?.data.album.art?.role === 'cover' ? snapshot.data.album : null;
}

export function getCatalogPlaylist(
  provider: string,
  playlistId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<PlaylistDetail>> {
  return catalogGet<PlaylistDetail>(
    'playlist',
    `/${encodeURIComponent(provider)}/playlists/${encodeURIComponent(playlistId)}${buildQuery(opts)}`,
    opts,
  );
}

export function getCatalogRadio(
  provider: string,
  songId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Radio>> {
  return catalogGet<Radio>(
    'radio',
    `/${encodeURIComponent(provider)}/radio/${encodeURIComponent(songId)}${buildQuery(opts)}`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export function getCatalogSong(
  provider: string,
  songId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Song>> {
  return catalogGet<Song>(
    'song',
    `/${encodeURIComponent(provider)}/songs/${encodeURIComponent(songId)}${buildQuery(opts)}`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export function getCatalogSongActions(
  provider: string,
  songId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<MediaAccess>> {
  return catalogGet<MediaAccess>(
    'actions',
    `/${encodeURIComponent(provider)}/songs/${encodeURIComponent(songId)}/actions`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export async function saveCatalogSongOffline(
  provider: string,
  songId: string,
  payload: {
    quality?: QualityProfile;
    supported_audio_codecs?: string[];
    recording_id?: string | null;
    release_id?: string | null;
    occurrence?: CatalogOccurrence;
  } = {},
): Promise<{ id: string; source_id: string; title: string; telemetry: AudioTelemetry }> {
  const res = await fetch(
    `${CATALOG_BASE}/${encodeURIComponent(provider)}/songs/${encodeURIComponent(songId)}/offline`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
      },
      body: JSON.stringify({
        binding_id: payload.occurrence ? await catalogBinding(payload.occurrence) : undefined,
        quality: payload.quality ?? 'source_original',
        supported_audio_codecs: payload.supported_audio_codecs ?? detectSupportedAudioCodecs(),
        recording_id: payload.recording_id ?? null,
        release_id: payload.release_id ?? null,
      }),
    },
  );
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    throw new MusicCatalogApiError(res.status, decodeCatalogErrorDetail(body, res.status));
  }
  return res.json();
}

export async function downloadCatalogAudio(provider: string, id: string, quality: QualityProfile, signal?: AbortSignal,
  occurrence?: CatalogOccurrence, renew = false): Promise<Response> {
  const binding_id = occurrence ? await catalogBinding(occurrence, renew, signal) : undefined;
  const response = await fetch(`${CATALOG_BASE}/${encodeURIComponent(provider)}/songs/${encodeURIComponent(id)}/offline`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
    headers: { 'Content-Type': 'application/json', 'X-ImageX-Device-Id': getOrCreateMusicDeviceId() },
    body: JSON.stringify({ quality, supported_audio_codecs: detectSupportedAudioCodecs(), device_only: true, binding_id }),
  });
  rememberMusicAccess(response.status, true);
  if (occurrence && response.status === 410 && !renew) {
    return downloadCatalogAudio(provider, id, quality, signal, occurrence, true);
  }
  if (occurrence && response.ok) {
    const expected = occurrence.audio.duration_ms;
    const actual = Number(response.headers.get('X-ImageX-Audio-Duration-Ms'));
    if (response.headers.get('X-ImageX-Audio-Id') !== occurrence.audio.id ||
        (expected && (!Number.isFinite(actual) || actual <= 0 || Math.abs(actual - expected) > Math.max(5000, Math.floor(expected * 0.03))))) {
      await response.body?.cancel();
      throw new MusicCatalogApiError(409, 'catalog_recording_changed');
    }
  }
  if (response.status !== 200) {
    const body = await response.json().catch(() => null);
    throw new MusicCatalogApiError(response.status, decodeCatalogErrorDetail(body, response.status));
  }
  return response;
}

export async function exportCatalogSong(
  provider: string,
  songId: string,
  payload: {
    quality?: QualityProfile;
    supported_audio_codecs?: string[];
    recording_id?: string | null;
    release_id?: string | null;
    occurrence?: CatalogOccurrence;
  } = {},
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(
    `${CATALOG_BASE}/${encodeURIComponent(provider)}/songs/${encodeURIComponent(songId)}/export`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
      },
      body: JSON.stringify({
        binding_id: payload.occurrence ? await catalogBinding(payload.occurrence) : undefined,
        quality: payload.quality ?? 'source_original',
        supported_audio_codecs: payload.supported_audio_codecs ?? detectSupportedAudioCodecs(),
        recording_id: payload.recording_id ?? null,
        release_id: payload.release_id ?? null,
      }),
    },
  );
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    throw new MusicCatalogApiError(res.status, decodeCatalogErrorDetail(body, res.status));
  }
  const cd = res.headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*=utf-8''([^;]+)/i);
  const plainMatch = cd.match(/filename="([^"]+)"/i);
  const filename = utf8Match
    ? decodeURIComponent(utf8Match[1])
    : plainMatch
      ? plainMatch[1]
      : `${songId}.m4a`;
  return { blob: await res.blob(), filename };
}

// ── Phase 7 (F3 / P1): Podcasts RSS API ──────────────────────────────────────

export function isRssFeedUrl(raw: string): boolean {
  const s = (raw || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(s)) return false;
  if (/open\.spotify\.com|spotify\.link|spoti\.fi|music\.youtube\.com|youtube\.com|youtu\.be/i.test(s)) {
    return false;
  }
  return /(\.rss|\.xml|\/feed\/?|\/rss\/?|feeds\.|anchor\.fm\/s\/|megaphone\.fm|simplecast\.com|omny\.fm|libsyn\.com|podbean\.com|transistor\.fm|buzzsprout\.com|captivate\.fm)/i.test(
    s,
  );
}

export async function addPodcastFeed(feedUrl: string): Promise<Result<PodcastDetail>> {
  if (isMusicCatalogCacheSafeModeLocked()) {
    throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
  }
  const res = await fetch(`${CATALOG_BASE}/podcasts/feeds`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-ImageX-Device-Id': getOrCreateMusicDeviceId(),
    },
    body: JSON.stringify({ feed_url: feedUrl.trim() }),
  });
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    throw new MusicCatalogApiError(res.status, decodeCatalogErrorDetail(body, res.status));
  }
  return (await res.json()) as Result<PodcastDetail>;
}

export function getCatalogPodcast(
  provider: string,
  podcastId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<PodcastDetail>> {
  return catalogGet<PodcastDetail>(
    'podcast',
    `/${encodeURIComponent(provider)}/podcasts/${encodeURIComponent(podcastId)}${buildQuery(opts)}`,
    opts,
  );
}

export function getCatalogEpisode(
  provider: string,
  episodeId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<Episode>> {
  return catalogGet<Episode>(
    'episode',
    `/${encodeURIComponent(provider)}/episodes/${encodeURIComponent(episodeId)}${buildQuery(opts)}`,
    opts,
  );
}

export function getCatalogEpisodeActions(
  provider: string,
  episodeId: string,
  opts?: CatalogQueryOptions,
): Promise<Result<MediaAccess>> {
  return catalogGet<MediaAccess>(
    'actions',
    `/${encodeURIComponent(provider)}/episodes/${encodeURIComponent(episodeId)}/actions`,
    { ...opts, allowPersistentSnapshot: false },
  );
}

export function getEpisodeStreamUrl(provider: string, episodeId: string): string {
  return `${CATALOG_BASE}/${encodeURIComponent(provider)}/episodes/${encodeURIComponent(episodeId)}/stream`;
}

export function getEpisodeOfflineUrl(provider: string, episodeId: string): string {
  return `${CATALOG_BASE}/${encodeURIComponent(provider)}/episodes/${encodeURIComponent(episodeId)}/offline`;
}

export async function fetchEpisodeOfflineBlob(
  provider: string,
  episodeId: string,
): Promise<{ blob: Blob; mimeType: string; byteSize: number }> {
  if (isMusicCatalogCacheSafeModeLocked()) {
    throw new MusicCatalogApiError(403, 'music_unclassified_in_safe_mode');
  }
  const res = await fetch(getEpisodeOfflineUrl(provider, episodeId), {
    method: 'GET',
    credentials: 'same-origin',
    headers: { 'X-ImageX-Device-Id': getOrCreateMusicDeviceId() },
  });
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    throw new MusicCatalogApiError(res.status, decodeCatalogErrorDetail(body, res.status));
  }
  const blob = await res.blob();
  const mimeType = (res.headers.get('content-type') || blob.type || 'audio/mpeg').split(';')[0].trim();
  return { blob, mimeType, byteSize: blob.size };
}
