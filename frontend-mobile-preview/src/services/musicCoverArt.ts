/**
 * Pure artwork candidate resolver & IDB cover URI helpers for Music Hub & Player.
 * Zero DOM/IDB/Zustand runtime dependencies so both Vite UI and Node CJS tests can import it cleanly.
 */

import type { Art } from '../types/musicCatalog';
import type { ListeningHistoryRecord, SavedAlbumRecord } from '../types/musicHub';
import type {
  MusicRecording,
  MusicReleaseEdition,
  MusicUserPlaylist,
  OfflineIndexRecord,
} from '../types/musicLab';
import { getCoverUrl } from './musicApi';

export const IDB_COVER_PREFIX = 'idb-cover:';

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

function asArray<T>(input?: Record<string, T> | T[] | null): T[] {
  if (!input) return [];
  return Array.isArray(input) ? input : Object.values(input);
}

function normalizeText(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase();
}

function matchesReleaseId(candidateReleaseId: string | null | undefined, targetId: string): boolean {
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
  const list = asArray(savedAlbums);
  if (list.length === 0) return undefined;

  for (const sa of list) {
    if (sa.release_id && matchesReleaseId(sa.release_id, rel.release_id)) return sa;
    if (matchesReleaseId(sa.album_key, rel.release_id)) return sa;
    if (sa.ref && `catalog:${sa.ref.provider}:${sa.ref.id}` === rel.release_id) return sa;
    if (sa.ref?.id && matchesReleaseId(sa.ref.id, rel.release_id)) return sa;
  }

  const normTitle = normalizeText(rel.album_title);
  const normArtist = normalizeText(rel.album_artist);
  if (!normTitle || !normArtist) return undefined;

  return list.find(
    (sa) => normalizeText(sa.title) === normTitle && normalizeText(sa.artist_display) === normArtist,
  );
}

function findSavedAlbumById(
  releaseId: string | null | undefined,
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[] | null,
): SavedAlbumRecord | undefined {
  if (!releaseId) return undefined;
  for (const sa of asArray(savedAlbums)) {
    if (sa.release_id && matchesReleaseId(sa.release_id, releaseId)) return sa;
    if (matchesReleaseId(sa.album_key, releaseId)) return sa;
    if (sa.ref && `catalog:${sa.ref.provider}:${sa.ref.id}` === releaseId) return sa;
    if (sa.ref?.id && matchesReleaseId(sa.ref.id, releaseId)) return sa;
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
  for (const candidateId of [explicitReleaseId, offline?.release_id]) {
    if (!candidateId) continue;
    if (releases[candidateId]) return releases[candidateId];
    const prefixed = `catalog:youtube_music:${candidateId}`;
    if (releases[prefixed]) return releases[prefixed];
  }
  return Object.values(releases).find((r) =>
    r.tracks.some((tr) => tr.recording_id === recordingId),
  );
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
  const candidates: Array<string | null | undefined> = [];
  const relTrackIds = new Set(rel.tracks.map((t) => t.recording_id));

  // 1. Canonical local cover_art
  if (rel.cover_art?.cover_id) {
    candidates.push(getCoverUrl(rel.cover_art.cover_id));
  }

  // 2. Matched SavedAlbumRecord (art.path + cover_blob_key)
  const saved = findSavedAlbumForRelease(rel, ctx?.savedAlbums);
  if (saved) {
    candidates.push(saved.art?.path);
    candidates.push(toIdbCoverUri(saved.cover_blob_key));
  }

  // 3. Offline index entries linked to this release or its tracks
  for (const off of asArray(ctx?.offlineIndex)) {
    if (
      (off.release_id && matchesReleaseId(off.release_id, rel.release_id)) ||
      relTrackIds.has(off.recording_id)
    ) {
      candidates.push(toIdbCoverUri(off.cover_blob_key));
    }
  }

  // 4. Track recording cover_url fallback
  for (const tr of rel.tracks) {
    const rec = tr.recording ?? ctx?.recordings?.[tr.recording_id];
    if (rec?.cover_url) {
      candidates.push(rec.cover_url);
    }
  }

  // 5. Listening history fallback (matches release_id or any track in release)
  if (ctx?.listeningHistory?.length) {
    for (const h of ctx.listeningHistory) {
      const matchesRelease = Boolean(h.release_id && matchesReleaseId(h.release_id, rel.release_id));
      const matchesTrack = Boolean(h.recording_id && relTrackIds.has(h.recording_id));
      if (matchesRelease || matchesTrack) {
        candidates.push(h.art?.path);
        candidates.push(toIdbCoverUri(h.cover_blob_key));
      }
    }
  }

  // 6. Canonical IDB fallback keys (cached cover or catalog-cover)
  if (rel.cover_art?.cover_id) {
    candidates.push(toIdbCoverUri(`cover:${rel.cover_art.cover_id}`));
  }
  if (rel.release_id) {
    candidates.push(toIdbCoverUri(`catalog-cover:${rel.release_id}`));
  }

  return dedupeCoverCandidates(candidates);
}

export interface RecordingCoverContext {
  release?: MusicReleaseEdition;
  offline?: OfflineIndexRecord;
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[];
  listeningHistory?: ListeningHistoryRecord[];
}

export function resolveRecordingCoverCandidates(
  rec: MusicRecording,
  ctx?: RecordingCoverContext,
): string[] {
  const candidates: Array<string | null | undefined> = [];
  const release = ctx?.release;
  const offline = ctx?.offline;

  // 1. Canonical release cover_art
  if (release?.cover_art?.cover_id) {
    candidates.push(getCoverUrl(release.cover_art.cover_id));
  }

  // 2. Recording cover_url
  if (rec.cover_url) {
    candidates.push(rec.cover_url);
  }

  // 3. Offline cover_blob_key
  if (offline?.cover_blob_key) {
    candidates.push(toIdbCoverUri(offline.cover_blob_key));
  }

  // 4. Full release candidate resolution when release is attached
  if (release) {
    candidates.push(...resolveReleaseCoverCandidates(release, {
      savedAlbums: ctx?.savedAlbums,
      listeningHistory: ctx?.listeningHistory,
    }));
  }

  // 5. SavedAlbum + catalog-cover fallback via offline.release_id
  if (offline?.release_id) {
    const saved = findSavedAlbumById(offline.release_id, ctx?.savedAlbums);
    if (saved) {
      candidates.push(saved.art?.path);
      candidates.push(toIdbCoverUri(saved.cover_blob_key));
    }
    candidates.push(toIdbCoverUri(`catalog-cover:${offline.release_id}`));
  }

  // 6. Listening history fallback (recording_id, entity_key, YouTube external_id, or title+artist)
  if (ctx?.listeningHistory?.length) {
    const ytId =
      (rec.source_ref?.provider === 'youtube' || rec.source_ref?.provider === 'youtube_music') &&
      rec.source_ref.external_id
        ? rec.source_ref.external_id
        : null;
    const normTitle = normalizeText(rec.title);
    const normArtist = normalizeText(rec.track_artists[0]);
    for (const h of ctx.listeningHistory) {
      const idMatch =
        h.recording_id === rec.recording_id ||
        h.entity_key === rec.recording_id ||
        Boolean(ytId && h.ref?.id === ytId);
      const textMatch =
        Boolean(normTitle && normArtist) &&
        normalizeText(h.title) === normTitle &&
        normalizeText(h.artist_display).includes(normArtist);
      if (idMatch || textMatch) {
        candidates.push(h.art?.path);
        candidates.push(toIdbCoverUri(h.cover_blob_key));
      }
    }
  }

  // 7. Per-track IDB fallback key ONLY when an offline record exists
  if (offline) {
    candidates.push(toIdbCoverUri(`track-cover:${rec.recording_id}`));
  }

  return dedupeCoverCandidates(candidates);
}

export interface PlaylistCoverContext {
  recordings?: Record<string, MusicRecording>;
  releases?: Record<string, MusicReleaseEdition>;
  offlineIndex?: Record<string, OfflineIndexRecord>;
  savedAlbums?: Record<string, SavedAlbumRecord> | SavedAlbumRecord[];
  listeningHistory?: ListeningHistoryRecord[];
}

export function resolvePlaylistCoverCandidates(
  pl: MusicUserPlaylist,
  ctx?: PlaylistCoverContext,
): string[] {
  const candidates: Array<string | null | undefined> = [];
  if (pl.cover_url) candidates.push(pl.cover_url);
  if (pl.cover_blob_key) candidates.push(toIdbCoverUri(pl.cover_blob_key));

  const trackCovers: string[] = [];
  const releasesList = asArray(ctx?.releases);
  for (const ent of pl.entries) {
    const rec = ctx?.recordings?.[ent.recording_id];
    const off = ctx?.offlineIndex?.[ent.recording_id];
    const rel =
      (ent.release_id ? ctx?.releases?.[ent.release_id] : undefined) ||
      (off?.release_id ? ctx?.releases?.[off.release_id] : undefined) ||
      releasesList.find((r) => r.tracks.some((tr) => tr.recording_id === ent.recording_id));

    const entryCandidates = rec
      ? resolveRecordingCoverCandidates(rec, {
          release: rel,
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
        : off?.cover_blob_key
          ? dedupeCoverCandidates([toIdbCoverUri(off.cover_blob_key)])
          : [];

    if (entryCandidates.length > 0 && !trackCovers.includes(entryCandidates[0])) {
      trackCovers.push(entryCandidates[0]);
      if (trackCovers.length >= 4 && candidates.length === 0) break;
    }
  }

  candidates.push(...trackCovers);
  candidates.push(toIdbCoverUri(`catalog-cover:${pl.playlist_id}`));
  return dedupeCoverCandidates(candidates);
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
