/**
 * Pure artwork candidate resolver & IDB cover URI helpers for Music Hub & Player.
 * Zero DOM/IDB/Zustand runtime dependencies so both Vite UI and Node CJS tests can import it cleanly.
 */

import type { Art, ArtOwner, Ref } from '../types/musicCatalog';
import type { ListeningHistoryRecord, MusicQueueEntry, SavedAlbumRecord } from '../types/musicHub';
import type {
  MusicCoverArt,
  MusicRecording,
  MusicReleaseEdition,
  MusicUserPlaylist,
  OfflineIndexRecord,
} from '../types/musicLab';
import { getCoverUrl } from './musicApi';

export const IDB_COVER_PREFIX = 'idb-cover:';

export function selectTrackArtCandidates(
  target: { ref: Ref | null; edition: Ref<'album'> | null },
  candidates: Array<{ path?: string | null; owner?: ArtOwner | null }>,
  retained?: string | null,
): string[] {
  const { ref, edition } = target;
  const matches = candidates.filter(({ owner, path }) => {
    if (!owner || !path || !ref || owner.provider !== ref.provider) return false;
    if (edition && (edition.provider !== owner.provider || edition.id !== owner.edition_id)) return false;
    if (owner.kind === 'edition') return Boolean(edition && owner.id === edition.id);
    return owner.kind === 'recording' && owner.id === ref.id;
  }).map(c => c.path);
  return dedupeCoverCandidates([retained && matches.includes(retained) ? retained : null, ...matches]);
}
const LOCAL_COVER_PATH = /^\/api\/music\/metadata\/covers\/[a-f0-9]{64}\.(?:jpg|png)$/;
const YOUTUBE_ALBUM_ID = /^(?:MPREb_|OLAK5uy_)/;
const EXTERNAL_COVER_PROXY_PREFIX = '/api/music/metadata/external-cover?url=';
const TRUSTED_MUSIC_COVER_HOSTS = new Set([
  'i.scdn.co',
  'mosaic.scdn.co',
  'lineup-images.scdn.co',
  'seeded-session-images.scdn.co',
  'newjams-images.scdn.co',
  't.scdn.co',
  'coverartarchive.org',
  'archive.org',
  'lh3.googleusercontent.com',
  'yt3.googleusercontent.com',
  'yt3.ggpht.com',
]);
const SPOTIFYCDN_SUBDOMAIN_RE = /^[a-z0-9-]+\.spotifycdn\.com$/i;
const MZSTATIC_SUBDOMAIN_RE = /^is\d-ssl\.mzstatic\.com$/i;
const ARCHIVE_SUBDOMAIN_RE = /^[a-z0-9-]+\.(?:us\.)?archive\.org$/i;
const BLOCKED_YT_THUMB_HOSTS = new Set(['i.ytimg.com', 'img.youtube.com', 'i9.ytimg.com']);

/**
 * Converts a trusted HTTPS music CDN cover URL (Spotify, Apple, Archive, Google)
 * to the same-origin proxy path so browsers/PWAs can cache it offline without CORS issues.
 */
export function toCacheableCoverProxyUrl(url: string | null | undefined): string | null {
  const cleaned = url?.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith(EXTERNAL_COVER_PROXY_PREFIX)) return cleaned;
  if (!/^https:\/\//i.test(cleaned)) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== '443')
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (BLOCKED_YT_THUMB_HOSTS.has(host) || (host.endsWith('.ytimg.com') && parsed.pathname.includes('/vi/'))) {
    return null;
  }
  const trusted =
    TRUSTED_MUSIC_COVER_HOSTS.has(host) ||
    SPOTIFYCDN_SUBDOMAIN_RE.test(host) ||
    MZSTATIC_SUBDOMAIN_RE.test(host) ||
    ARCHIVE_SUBDOMAIN_RE.test(host);
  if (!trusted) return null;
  return `${EXTERNAL_COVER_PROXY_PREFIX}${encodeURIComponent(cleaned)}`;
}

/**
 * Normalizes a music cover URL: leaves local/data/blob/API paths untouched and rewrites
 * trusted external HTTPS music CDN URLs to `/api/music/metadata/external-cover?url=...`.
 */
export function normalizeMusicCoverUrl(url: string | null | undefined): string | null {
  const cleaned = url?.trim();
  if (!cleaned) return null;
  if (
    cleaned.startsWith(IDB_COVER_PREFIX) ||
    cleaned.startsWith('/api/music/') ||
    cleaned.startsWith('data:') ||
    cleaned.startsWith('blob:')
  ) {
    return cleaned;
  }
  return toCacheableCoverProxyUrl(cleaned) ?? cleaned;
}

export function isYoutubeMusicAlbumId(id: string): boolean {
  return YOUTUBE_ALBUM_ID.test(id);
}

function isYoutubeRecordingId(id: string): boolean {
  return id.startsWith('rec:yt:') || id.startsWith('rec:youtube_music:');
}

export function localCoverReadUrl(candidate: string): string | null {
  const path = candidate.replace(/\?local_only=1$/, '');
  return LOCAL_COVER_PATH.test(path) ? `${path}?local_only=1` : null;
}

export function artworkFromStoredCover(cover: MusicCoverArt | null | undefined): Art | null {
  const path = cover && localCoverReadUrl(getCoverUrl(cover.cover_id));
  return path ? pickArtworkFromCandidates([path], cover) : null;
}

export function orderEditionCoverUrls(
  candidates: string[],
  allowNetwork: boolean,
  isCachedLocally?: (url: string) => boolean,
): string[] {
  const local = candidates.filter(isIdbCoverUri);
  const nonLocal = candidates
    .filter((url) => !isIdbCoverUri(url))
    .map((url) => localCoverReadUrl(url) ?? normalizeMusicCoverUrl(url) ?? url);
  if (allowNetwork) return dedupeCoverCandidates([...local, ...nonLocal]);
  // Preserve /api/music/... URLs while offline so the resolver can serve RAM / Layer 2
  // persistent cache hits without hitting the network or setting negative cooldowns.
  const offlineEligible = nonLocal.filter((url) =>
    isCachedLocally ? isCachedLocally(url) : url.startsWith('/api/music/'),
  );
  return dedupeCoverCandidates([...local, ...offlineEligible]);
}

export function toIdbCoverUri(coverKey: string | null | undefined): string | null {
  const cleaned = coverKey?.trim();
  return cleaned ? `${IDB_COVER_PREFIX}${cleaned}` : null;
}

export function isIdbCoverUri(src: string | null | undefined): boolean {
  return Boolean(src && src.startsWith(IDB_COVER_PREFIX));
}

export function extractIdbCoverKey(uri: string): string | null {
  if (!isIdbCoverUri(uri)) return null;
  const key = uri.slice(IDB_COVER_PREFIX.length).trim();
  return key || null;
}

export function dedupeCoverCandidates(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const cleaned = item?.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function editionRefFromReleaseId(releaseId: string): Ref<'album'> {
  const match = /^catalog:([^:]+):(.+)$/.exec(releaseId);
  return match
    ? { provider: match[1], id: match[2], kind: 'album' }
    : { provider: 'device', id: releaseId, kind: 'album' };
}

export function editionReleaseId(ref: Ref<'album'>): string {
  const normalized = normalizeEditionCoverRef(ref);
  return normalized.provider === 'device' ? normalized.id : `catalog:${normalized.provider}:${normalized.id}`;
}

export function normalizeEditionCoverRef(ref: Ref<'album'>): Ref<'album'> {
  const parsed = editionRefFromReleaseId(ref.id);
  return parsed.provider !== 'device' && (ref.provider === 'device' || ref.provider === parsed.provider) ? parsed : ref;
}

export function sameCoverEdition(a: Ref<'album'>, b: Ref<'album'>): boolean {
  const left = normalizeEditionCoverRef(a);
  const right = normalizeEditionCoverRef(b);
  return left.provider === right.provider && left.id === right.id;
}

export function offlineCoverBelongsToEdition(ref: Ref<'album'>, offline: Pick<OfflineIndexRecord, 'release_id' | 'recording_id'>): boolean {
  if (!offline.release_id) return false;
  const album = normalizeEditionCoverRef(ref);
  return sameCoverEdition(album, editionRefFromReleaseId(offline.release_id)) ||
    (album.provider === 'youtube_music' && album.id === offline.release_id && isYoutubeMusicAlbumId(album.id) &&
      isYoutubeRecordingId(offline.recording_id));
}

export function editionRefFromOfflineCover(offline: Pick<OfflineIndexRecord, 'release_id' | 'recording_id'>): Ref<'album'> | null {
  const id = offline.release_id;
  if (!id) return null;
  return isYoutubeMusicAlbumId(id) && isYoutubeRecordingId(offline.recording_id)
    ? { provider: 'youtube_music', kind: 'album', id }
    : editionRefFromReleaseId(id);
}

export function getQueueCoverEdition(
  entry: MusicQueueEntry,
  releases: Record<string, MusicReleaseEdition>,
  offline?: OfflineIndexRecord,
): Ref<'album'> | null {
  if (entry.catalogOccurrence) {
    const { provider, edition_id } = entry.catalogOccurrence.audio;
    return edition_id ? { provider, id: edition_id, kind: 'album' } : null;
  }
  if (entry.album_ref) return entry.album_ref;
  if (entry.release_id) {
    const ref = editionRefFromReleaseId(entry.release_id);
    if (ref.provider !== 'device' || releases[entry.release_id]) return ref;
    if (offline?.release_id === entry.release_id) return editionRefFromOfflineCover(offline);
    if (entry.ref?.provider === 'device') return ref;
    if (entry.ref?.provider) return { provider: entry.ref.provider, kind: 'album', id: entry.release_id };
  }
  const offlineEdition = offline && editionRefFromOfflineCover(offline);
  if (offlineEdition) return offlineEdition;
  const local = entry.recording_id
    ? findUnambiguousCoverRelease(entry.recording_id, releases, offline)
    : undefined;
  return local ? editionRefFromReleaseId(local.release_id) : null;
}

export function findUnambiguousCoverRelease(
  recordingId: string,
  releases: Record<string, MusicReleaseEdition>,
  offline?: Pick<OfflineIndexRecord, 'release_id'>,
): MusicReleaseEdition | undefined {
  if (offline?.release_id && releases[offline.release_id]) return releases[offline.release_id];
  const matches = Object.values(releases).filter((release) =>
    release.tracks.some((track) => track.recording_id === recordingId),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function savedAlbumsForCoverEdition(
  ref: Ref<'album'>,
  savedAlbums?: ReleaseCoverContext['savedAlbums'],
): SavedAlbumRecord[] {
  const releaseId = editionReleaseId(ref);
  const albumKey = `${ref.provider}:${ref.id}`;
  return asArray(savedAlbums).filter((album) =>
    (album.ref && sameCoverEdition(ref, album.ref)) ||
    album.release_id === releaseId ||
    album.album_key === albumKey ||
    album.album_key === `device:${releaseId}`,
  );
}

export function shareableSavedAlbumArtwork(
  ref: Ref<'album'>,
  savedAlbums?: ReleaseCoverContext['savedAlbums'],
): Art | null {
  for (const { art } of savedAlbumsForCoverEdition(normalizeEditionCoverRef(ref), savedAlbums)) {
    if (art?.path.startsWith('/api/music/')) {
      return { ...art, path: localCoverReadUrl(art.path) ?? art.path };
    }
  }
  return null;
}

export function exactEditionCoverCandidates(
  requestedRef: Ref<'album'>,
  library: Pick<ReleaseCoverContext, 'savedAlbums' | 'offlineIndex'> & {
    releases?: Record<string, MusicReleaseEdition>;
  },
): string[] {
  const ref = normalizeEditionCoverRef(requestedRef);
  const releaseId = editionReleaseId(ref);
  const candidates: Array<string | null | undefined> = [toIdbCoverUri(`catalog-cover:${releaseId}`)];
  const releaseIds = new Set([releaseId]);
  for (const album of savedAlbumsForCoverEdition(ref, library.savedAlbums)) {
    if (album.release_id && (!album.release_id.startsWith('catalog:') || album.release_id === releaseId)) {
      releaseIds.add(album.release_id);
    }
    candidates.push(toIdbCoverUri(album.cover_blob_key), album.art?.path);
  }
  for (const id of releaseIds) {
    if (id !== releaseId) candidates.push(toIdbCoverUri(`catalog-cover:${id}`));
    const coverId = library.releases?.[id]?.cover_art?.cover_id;
    if (coverId) candidates.push(toIdbCoverUri(`cover:${coverId}`), getCoverUrl(coverId));
  }
  for (const offline of asArray(library.offlineIndex)) {
    if ((offline.release_id && releaseIds.has(offline.release_id)) || offlineCoverBelongsToEdition(ref, offline)) {
      candidates.push(toIdbCoverUri(offline.cover_blob_key));
    }
  }
  return dedupeCoverCandidates(candidates);
}

function asArray<T>(input?: Record<string, T> | T[] | null): T[] {
  if (!input) return [];
  return Array.isArray(input) ? input : Object.values(input);
}

export function matchesReleaseId(candidateReleaseId: string | null | undefined, targetId: string): boolean {
  if (!candidateReleaseId) return false;
  if (candidateReleaseId === targetId) return true;
  if (`catalog:youtube_music:${candidateReleaseId}` === targetId) return true;
  if (`catalog:youtube_music:${targetId}` === candidateReleaseId) return true;
  const parts = candidateReleaseId.split(':');
  if (parts.length >= 3 && parts[0] === 'catalog' && parts.slice(2).join(':') === targetId) return true;
  const targetParts = targetId.split(':');
  if (targetParts.length >= 3 && targetParts[0] === 'catalog' && targetParts.slice(2).join(':') === candidateReleaseId) {
    return true;
  }
  return false;
}

export function findSavedAlbumForRelease(
  rel: Pick<MusicReleaseEdition, 'release_id' | 'album_title' | 'album_artist'>,
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[] | null,
): SavedAlbumRecord | undefined {
  return findSavedAlbumById(rel.release_id, savedAlbums);
}

function findSavedAlbumById(
  releaseId: string | null | undefined,
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[] | null,
): SavedAlbumRecord | undefined {
  if (!releaseId) return undefined;
  for (const sa of asArray(savedAlbums)) {
    if (sa.release_id && !matchesReleaseId(sa.release_id, releaseId)) continue;
    if (sa.ref && releaseId.startsWith('catalog:') &&
        `catalog:${sa.ref.provider}:${sa.ref.id}` !== releaseId) continue;
    if (sa.release_id || matchesReleaseId(sa.album_key, releaseId) || sa.ref?.id === releaseId) return sa;
  }
  return undefined;
}

export function findReleaseForRecording(
  recordingId: string,
  releases?: Record<string, MusicReleaseEdition> | null,
  offline?: Pick<OfflineIndexRecord, 'release_id'> | null,
  explicitReleaseId?: string | null,
): MusicReleaseEdition | undefined {
  if (!releases) return undefined;
  const requested = explicitReleaseId || offline?.release_id;
  if (requested) return releases[requested] ?? releases[`catalog:youtube_music:${requested}`];
  return findUnambiguousCoverRelease(recordingId, releases);
}

export interface ReleaseCoverContext {
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[];
  recordings?: Record<string, MusicRecording>;
  offlineIndex?: Record<string, OfflineIndexRecord>;
  listeningHistory?: ListeningHistoryRecord[];
}

export function resolveReleaseCoverCandidates(
  rel: MusicReleaseEdition,
  ctx?: ReleaseCoverContext,
): string[] {
  const localIdbFirst: Array<string | null | undefined> = [];
  const remoteCandidates: Array<string | null | undefined> = [];
  const speculativeIdbFallback: Array<string | null | undefined> = [];

  // 1. Canonical local cover_art (HTTP first-class, IDB fallback)
  if (rel.cover_art?.cover_id) {
    remoteCandidates.push(getCoverUrl(rel.cover_art.cover_id));
    speculativeIdbFallback.push(toIdbCoverUri(`cover:${rel.cover_art.cover_id}`));
  }

  // 2. Matched SavedAlbumRecord (prioritize saved IDB cover_blob_key over art.path)
  const saved = findSavedAlbumForRelease(rel, ctx?.savedAlbums);
  if (saved) {
    localIdbFirst.push(toIdbCoverUri(saved.cover_blob_key));
    remoteCandidates.push(normalizeMusicCoverUrl(saved.art?.path));
  }

  // 3. An offline track can also appear in other editions. Require the
  // explicitly associated release before using its stored cover here.
  for (const off of asArray(ctx?.offlineIndex)) {
    if (
      off.release_id && matchesReleaseId(off.release_id, rel.release_id)
    ) {
      localIdbFirst.push(toIdbCoverUri(off.cover_blob_key));
    }
  }

  // 4. History artwork is usable for an edition only when its release matches.
  if (ctx?.listeningHistory?.length) {
    for (const h of ctx.listeningHistory) {
      const matchesRelease = Boolean(h.release_id && matchesReleaseId(h.release_id, rel.release_id));
      if (matchesRelease) {
        localIdbFirst.push(toIdbCoverUri(h.cover_blob_key));
        remoteCandidates.push(normalizeMusicCoverUrl(h.art?.path));
      }
    }
  }

  // 5. Canonical speculative IDB fallback key
  if (rel.release_id) {
    speculativeIdbFallback.push(toIdbCoverUri(`catalog-cover:${rel.release_id}`));
  }

  return dedupeCoverCandidates([
    ...localIdbFirst,
    ...remoteCandidates.filter(isIdbCoverUri),
    ...remoteCandidates.filter((c) => !isIdbCoverUri(c)),
    ...speculativeIdbFallback,
  ]);
}

export interface RecordingCoverContext {
  requestedReleaseId?: string | null;
  release?: MusicReleaseEdition;
  offline?: OfflineIndexRecord;
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[];
  listeningHistory?: ListeningHistoryRecord[];
}

export function resolveRecordingCoverCandidates(
  rec: MusicRecording,
  ctx?: RecordingCoverContext,
): string[] {
  const localIdbFirst: Array<string | null | undefined> = [];
  const remoteCandidates: Array<string | null | undefined> = [];
  const speculativeIdbFallback: Array<string | null | undefined> = [];
  const target = ctx?.requestedReleaseId || ctx?.release?.release_id || ctx?.offline?.release_id;
  const release = !target || matchesReleaseId(ctx?.release?.release_id, target) ? ctx?.release : undefined;
  const offline = !target || matchesReleaseId(ctx?.offline?.release_id, target) ? ctx?.offline : undefined;

  // 1. Known offline cover_blob_key always takes priority over remote URLs
  if (offline?.cover_blob_key && (!release || (offline.release_id && matchesReleaseId(offline.release_id, release.release_id)))) {
    localIdbFirst.push(toIdbCoverUri(offline.cover_blob_key));
  }

  // 2. Canonical release cover_art
  if (release?.cover_art?.cover_id) {
    remoteCandidates.push(getCoverUrl(release.cover_art.cover_id));
  }

  // 3. Recording cover_url
  if (rec.cover_url && (!target || (release && !ctx?.requestedReleaseId))) {
    remoteCandidates.push(normalizeMusicCoverUrl(rec.cover_url));
  }

  // 4. Full release candidate resolution when release is attached
  if (release) {
    const releaseCandidates = resolveReleaseCoverCandidates(release, {
      savedAlbums: ctx?.savedAlbums,
      listeningHistory: ctx?.listeningHistory,
    });
    for (const c of releaseCandidates) {
      if (isIdbCoverUri(c)) {
        const isSpeculative =
          c === toIdbCoverUri(release.cover_art?.cover_id ? `cover:${release.cover_art.cover_id}` : null) ||
          c === toIdbCoverUri(release.release_id ? `catalog-cover:${release.release_id}` : null);
        if (isSpeculative) speculativeIdbFallback.push(c);
        else localIdbFirst.push(c);
      } else {
        remoteCandidates.push(c);
      }
    }
  }

  // 5. SavedAlbum + catalog-cover fallback via offline.release_id
  if (target && !release) {
    const saved = findSavedAlbumById(target, ctx?.savedAlbums);
    if (saved) {
      localIdbFirst.push(toIdbCoverUri(saved.cover_blob_key));
      remoteCandidates.push(normalizeMusicCoverUrl(saved.art?.path));
    }
    speculativeIdbFallback.push(toIdbCoverUri(`catalog-cover:${target}`));
  }

  // 6. History must identify the recording; a matching title and artist can
  // belong to a different recording or edition.
  if (ctx?.listeningHistory?.length) {
    const ytId =
      (rec.source_ref?.provider === 'youtube' || rec.source_ref?.provider === 'youtube_music') &&
      rec.source_ref.external_id
        ? rec.source_ref.external_id
        : null;
    for (const h of ctx.listeningHistory) {
      const idMatch =
        h.recording_id === rec.recording_id ||
        h.entity_key === rec.recording_id ||
        Boolean(ytId && h.ref?.provider === 'youtube_music' && h.ref.id === ytId);
      const editionMatch = target ? matchesReleaseId(h.release_id, target) : !h.release_id;
      if (idMatch && editionMatch) {
        localIdbFirst.push(toIdbCoverUri(h.cover_blob_key));
        remoteCandidates.push(normalizeMusicCoverUrl(h.art?.path));
      }
    }
  }

  // 7. Per-track IDB fallback key ONLY when an offline record exists
  if (offline && (!release || (offline.release_id && matchesReleaseId(offline.release_id, release.release_id)))) {
    speculativeIdbFallback.push(toIdbCoverUri(`track-cover:${rec.recording_id}`));
  }

  return dedupeCoverCandidates([
    ...localIdbFirst,
    ...remoteCandidates.filter(isIdbCoverUri),
    ...remoteCandidates.filter((c) => !isIdbCoverUri(c)),
    ...speculativeIdbFallback,
  ]);
}

export interface PlaylistCoverContext {
  recordings?: Record<string, MusicRecording>;
  releases?: Record<string, MusicReleaseEdition>;
  offlineIndex?: Record<string, OfflineIndexRecord>;
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[];
  listeningHistory?: ListeningHistoryRecord[];
}

export interface PlaylistCoverDisplay {
  covers: string[];
  /** Number of leading URLs in `covers` that represent the playlist's own artwork. */
  primaryCoverCount: number;
}

export function resolvePlaylistCoverDisplay(
  pl: MusicUserPlaylist,
  ctx?: PlaylistCoverContext,
): PlaylistCoverDisplay {
  const ownCandidates: Array<string | null | undefined> = [];
  const hasExplicitOwnCover = Boolean(pl.cover_url?.trim() || pl.cover_blob_key?.trim());
  if (pl.cover_blob_key) ownCandidates.push(toIdbCoverUri(pl.cover_blob_key));
  if (pl.cover_url) ownCandidates.push(normalizeMusicCoverUrl(pl.cover_url));
  const catalogCoverUri = toIdbCoverUri(`catalog-cover:${pl.playlist_id}`);
  if (hasExplicitOwnCover && catalogCoverUri) {
    ownCandidates.push(catalogCoverUri);
  }
  const primaryCovers = dedupeCoverCandidates(ownCandidates);

  const trackCovers: string[] = [];
  for (const ent of pl.entries) {
    const rec = ctx?.recordings?.[ent.recording_id];
    const off = ctx?.offlineIndex?.[ent.recording_id];
    const rel = findReleaseForRecording(ent.recording_id, ctx?.releases, off, ent.release_id);

    const entryCandidates = rec
      ? resolveRecordingCoverCandidates(rec, {
          release: rel,
          requestedReleaseId: ent.release_id,
          offline: off,
          savedAlbums: ctx?.savedAlbums,
          listeningHistory: ctx?.listeningHistory,
        })
      : rel
        ? resolveReleaseCoverCandidates(rel, {
            savedAlbums: ctx?.savedAlbums,
            recordings: ctx?.recordings,
            offlineIndex: ctx?.offlineIndex,
            listeningHistory: ctx?.listeningHistory,
          })
        : off?.cover_blob_key && (!ent.release_id || matchesReleaseId(off.release_id, ent.release_id))
          ? dedupeCoverCandidates([toIdbCoverUri(off.cover_blob_key)])
          : [];

    if (entryCandidates.length > 0 && !trackCovers.includes(entryCandidates[0])) {
      trackCovers.push(entryCandidates[0]);
      if (trackCovers.length >= 4 && primaryCovers.length === 0) break;
    }
  }

  const covers = dedupeCoverCandidates([
    ...primaryCovers,
    ...trackCovers,
    !hasExplicitOwnCover ? catalogCoverUri : null,
  ]);
  return {
    covers,
    primaryCoverCount: primaryCovers.length,
  };
}

export function resolvePlaylistCoverCandidates(
  pl: MusicUserPlaylist,
  ctx?: PlaylistCoverContext,
): string[] {
  return resolvePlaylistCoverDisplay(pl, ctx).covers;
}

export function pickArtworkFromCandidates(
  candidates: string[],
  dims?: { width?: number | null; height?: number | null },
): Art | null {
  const first = candidates[0]?.trim();
  if (!first) return null;
  return {
    path: first,
    role: 'cover',
    width: dims?.width && dims.width > 0 ? dims.width : 544,
    height: dims?.height && dims.height > 0 ? dims.height : 544,
  };
}
