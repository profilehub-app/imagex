/**
 * Typed HTTP client for /api/music/catalog/v1/* (Phase 3 / C4).
 *
 * Features:
 * - Session RAM cache + in-flight Promise deduplication
 * - AbortController cancellation + generation guard
 * - Transient IDB discovery snapshot fallback (never for search/radio/cursors)
 * - FastAPI error decoding (401 LAN pairing, 403 Safe Mode, 410 cursor expired, 429 Retry-After)
 */

import type {
  AlbumDetail,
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
  if (op === 'radio') return 60_000;
  if (op === 'search') return 120_000;
  return 300_000;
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
  const startGen = sessionGeneration;
  const cacheKey = canonicalCacheKey || `${op}|${path}`;
  const inflightKey = `${op}|${path}`;
  const hasCursor = Boolean(opts?.cursor);
  const bypass = Boolean(opts?.bypassCache || opts?.refresh);

  if (!bypass) {
    const cached = sessionRamCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value as Result<T>;
    }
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
      if (
        skipCacheForArtist ||
        data.issues?.some((issue) =>
          issue.retryable && (op === 'search' || op === 'playlist' || (op === 'home' && issue.section === 'editorial_remote'))
        )
      ) {
        return data;
      }
      if (data.freshness === 'fresh') {
        sessionRamCache.set(cacheKey, { value: data, expiresAt: Date.now() + sessionTtlMs(op) });
        if (opts?.allowPersistentSnapshot !== false || opts?.refresh) {
          void writeCatalogSnapshot(cacheKey, op, data, hasCursor);
        }
      }
      return data;
    } catch (err) {
      // Fall back to transient IDB snapshot on network failures or transient 503/504 upstream errors (never 401/403/404/410/422)
      const isFallbackEligible =
        !(err instanceof MusicCatalogApiError) ||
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
        if (snap) {
          return { ...snap, freshness: 'stale' as const, partial: true };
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
): Promise<Album | null> {
  if (isMusicCatalogCacheSafeModeLocked()) return null;
  const base = `album|/${encodeURIComponent(provider)}/albums/${encodeURIComponent(albumId)}`;
  for (const [key, cached] of sessionRamCache) {
    if (cached.expiresAt <= Date.now() || (key !== base && !key.startsWith(`${base}?`))) continue;
    const album = (cached.value as Result<AlbumDetail>).data.album;
    if (album.art?.role === 'cover') return album;
  }
  const key = `${base}${buildQuery({ locale, market: locale === 'pt-BR' ? 'BR' : 'US', limit: 50 })}`;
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

export async function downloadCatalogAudio(provider: string, id: string, quality: QualityProfile, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(`${CATALOG_BASE}/${encodeURIComponent(provider)}/songs/${encodeURIComponent(id)}/offline`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
    headers: { 'Content-Type': 'application/json', 'X-ImageX-Device-Id': getOrCreateMusicDeviceId() },
    body: JSON.stringify({ quality, supported_audio_codecs: detectSupportedAudioCodecs(), device_only: true }),
  });
  rememberMusicAccess(response.status, true);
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
