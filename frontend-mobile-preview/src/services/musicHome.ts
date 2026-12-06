/**
 * Local-first Home composer combining hydrated device library + optional remote editorial shelves.
 * Order (Plano 2 §4): Continue Listening -> Saved Offline -> Your Playlists -> Remote Editorial.
 * Never makes any remote POST to personalize Home.
 */

import { refKey, type Album, type Playlist, type Shelf, type Song } from '../types/musicCatalog';
import type {
  ListeningHistoryRecord,
  PinnedItemRecord,
  RecommendationFeedbackRecord,
  SavedAlbumRecord,
} from '../types/musicHub';
import type {
  LikedTrackRecord,
  MusicRecording,
  MusicReleaseEdition,
  MusicUserPlaylist,
  OfflineIndexRecord,
} from '../types/musicLab';
import { getCoverUrl } from './musicApi';

export interface MusicHomeInput {
  locale: 'pt-BR' | 'en-US';
  listeningHistory: ListeningHistoryRecord[];
  recordings: Record<string, MusicRecording>;
  releases: Record<string, MusicReleaseEdition>;
  likedTracks: Record<string, LikedTrackRecord>;
  playlists: MusicUserPlaylist[];
  offlineIndex: Record<string, OfflineIndexRecord>;
  savedAlbums: SavedAlbumRecord[];
  pinnedItems: PinnedItemRecord[];
  remoteShelves?: Shelf[];
  localShelfLimit?: number;
}

export interface HomeShortcutCard {
  id: string;
  kind: 'liked' | 'playlist' | 'album' | 'offline';
  title: string;
  subtitle: string | null;
  coverUrl: string | null;
  fallbackCoverUrl?: string | null;
  coverBlobKey: string | null;
  entityId: string;
  scope: 'device' | 'remote';
  provider?: string;
}

export interface ComposedMusicHome {
  shortcuts: HomeShortcutCard[];
  shelves: Shelf[];
  isColdStart: boolean;
}

function resolvePlaylistCoverUrl(
  pl: MusicUserPlaylist,
  recordings: Record<string, MusicRecording>,
  releases: Record<string, MusicReleaseEdition>,
  offlineIndex: Record<string, OfflineIndexRecord>,
): string | null {
  if (pl.cover_url) return pl.cover_url;
  for (const ent of pl.entries) {
    const rec = recordings[ent.recording_id];
    if (rec?.cover_url) return rec.cover_url;
    const rel =
      (ent.release_id ? releases[ent.release_id] : undefined) ||
      resolveReleaseForRecording(ent.recording_id, releases, offlineIndex[ent.recording_id]);
    if (rel?.cover_art?.cover_id) return getCoverUrl(rel.cover_art.cover_id);
  }
  return null;
}

function localSongFromHistory(
  rec: ListeningHistoryRecord,
  offlineIndex: Record<string, OfflineIndexRecord>,
  recordings: Record<string, MusicRecording>,
  releases: Record<string, MusicReleaseEdition>,
): Song {
  const recId = rec.recording_id || rec.entity_key;
  const isOffline = Boolean(rec.recording_id && offlineIndex[rec.recording_id]);
  let art = rec.art;
  if (!art) {
    const localRec = recordings[recId];
    const normArtist = (rec.artist_display || '').trim().toLowerCase();
    const rel =
      (rec.release_id ? releases[rec.release_id] : undefined) ||
      resolveReleaseForRecording(recId, releases, offlineIndex[recId]) ||
      (normArtist
        ? Object.values(releases).find(
            (r) => r.cover_art?.cover_id && r.album_artist.trim().toLowerCase() === normArtist,
          )
        : undefined);
    if (rel?.cover_art?.cover_id) {
      art = {
        path: getCoverUrl(rel.cover_art.cover_id),
        role: 'cover',
        width: rel.cover_art.width,
        height: rel.cover_art.height,
      };
    } else if (localRec?.cover_url) {
      art = {
        path: localRec.cover_url,
        role: 'cover',
        width: 544,
        height: 544,
      };
    }
  }
  return {
    ref: rec.ref?.kind === 'song' ? (rec.ref as Song['ref']) : { provider: 'device', kind: 'song', id: recId },
    title: rec.title,
    art,
    artists: [{ name: rec.artist_display || 'Unknown Artist', artist: null }],
    featuring: [],
    version_tag: null,
    album: rec.release_id ? { provider: 'device', kind: 'album', id: rec.release_id } : null,
    duration_ms: rec.duration_ms,
    explicit: null,
    available: true,
    can_stream: true,
    can_save_offline: !isOffline,
    can_export: false,
  };
}

function resolveReleaseForRecording(
  recordingId: string,
  releases: Record<string, MusicReleaseEdition>,
  offline?: OfflineIndexRecord,
): MusicReleaseEdition | undefined {
  if (offline?.release_id && releases[offline.release_id]) return releases[offline.release_id];
  return Object.values(releases).find((r) =>
    r.tracks.some((tr) => tr.recording_id === recordingId),
  );
}

export function localSongFromRecording(
  rec: MusicRecording,
  rel: MusicReleaseEdition | undefined,
  offline: OfflineIndexRecord | undefined,
): Song {
  const coverArt = rel?.cover_art
    ? {
        path: getCoverUrl(rel.cover_art.cover_id),
        role: 'cover' as const,
        width: rel.cover_art.width,
        height: rel.cover_art.height,
      }
    : rec.cover_url
      ? {
          path: rec.cover_url,
          role: 'cover' as const,
          width: 544,
          height: 544,
        }
      : null;
  const ytId =
    rec.source_ref?.provider === 'youtube' && rec.source_ref.external_id
      ? rec.source_ref.external_id
      : null;
  return {
    ref: ytId
      ? { provider: 'youtube_music', kind: 'song', id: ytId }
      : { provider: 'device', kind: 'song', id: rec.recording_id },
    title: rec.title,
    art: coverArt,
    artists: rec.track_artists.map((name) => ({
      name,
      artist: null,
    })),
    featuring: rec.featuring_artists.map((name) => ({ name, artist: null })),
    version_tag: rec.version_tag,
    album: rel ? { provider: 'device', kind: 'album', id: rel.release_id } : null,
    duration_ms: rec.duration_ms,
    explicit: null,
    available: true,
    can_stream: true,
    can_save_offline: !offline,
    can_export: Boolean(rec.track_id),
  };
}

const REDISCOVERY_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function selectMusicRediscovery(
  { listeningHistory, likedTracks, recordings, releases, offlineIndex }: Pick<
    MusicHomeInput, 'listeningHistory' | 'likedTracks' | 'recordings' | 'releases' | 'offlineIndex'
  >,
  { feedback, offlineOnly, excludedRefs, nowMs = Date.now() }: {
    feedback: Record<string, RecommendationFeedbackRecord>;
    offlineOnly: boolean;
    excludedRefs?: ReadonlySet<string>;
    nowMs?: number;
  },
): Song[] {
  const lastPlayed = new Map<string, number>();
  for (const entry of listeningHistory) {
    if (entry.kind !== 'song') continue;
    for (const key of [entry.recording_id, entry.entity_key, entry.ref && refKey(entry.ref)]) {
      if (key) lastPlayed.set(key, Math.max(lastPlayed.get(key) ?? 0, entry.last_played_at));
    }
  }

  const candidates: { key: string; song: Song; latestActivity: number; showLess: boolean }[] = [];
  for (const like of Object.values(likedTracks)) {
    const recording = recordings[like.recording_id];
    const offline = offlineIndex[like.recording_id];
    if (!recording || (offlineOnly && !offline)) continue;

    const likedRelease = like.release_id ? releases[like.release_id] : undefined;
    const release = likedRelease?.tracks.some((track) => track.recording_id === like.recording_id)
      ? likedRelease
      : resolveReleaseForRecording(like.recording_id, releases, offline);
    const song = localSongFromRecording(recording, release, offline);
    if (!offline && !recording.track_id && song.ref.provider === 'device') continue;

    const key = refKey(song.ref);
    if (excludedRefs?.has(key)) continue;
    const latestActivity = Math.max(
      like.liked_at,
      lastPlayed.get(like.recording_id) ?? 0,
      lastPlayed.get(song.ref.id) ?? 0,
      lastPlayed.get(key) ?? 0,
    );
    if (nowMs - latestActivity <= REDISCOVERY_AGE_MS) continue;

    const feedbackActions = [key, song.ref.id, `device:song:${like.recording_id}`, like.recording_id]
      .map((id) => feedback[id]?.action);
    if (feedbackActions.includes('hide')) continue;
    candidates.push({ key, song, latestActivity, showLess: feedbackActions.includes('show_less') });
  }

  candidates.sort((a, b) => Number(a.showLess) - Number(b.showLess)
    || a.latestActivity - b.latestActivity
    || a.key.localeCompare(b.key));
  const songs = new Map<string, Song>();
  for (const { key, song } of candidates) {
    if (!songs.has(key)) songs.set(key, song);
    if (songs.size >= 6) break;
  }
  return [...songs.values()];
}

function getSavedAlbumReleaseId(album: SavedAlbumRecord): string | null {
  if (album.release_id) return album.release_id;
  if (album.ref) return album.ref.provider === 'device' ? album.ref.id : null;
  return album.album_key.startsWith('device:') ? album.album_key.slice('device:'.length) : album.album_key;
}

export function buildQuickAccessShortcuts(input: MusicHomeInput): HomeShortcutCard[] {
  const shortcuts: HomeShortcutCard[] = [];
  const seen = new Set<string>();
  const isPt = input.locale === 'pt-BR';
  const savedArtwork = new Map<string, string>();
  for (const album of input.savedAlbums) {
    const releaseId = getSavedAlbumReleaseId(album);
    if (releaseId && album.art?.path && !savedArtwork.has(releaseId)) {
      savedArtwork.set(releaseId, album.art.path);
    }
  }

  const likedCount = Object.keys(input.likedTracks).length;
  if (likedCount > 0) {
    shortcuts.push({
      id: 'shortcut:liked',
      kind: 'liked',
      title: isPt ? 'Músicas curtidas' : 'Liked Songs',
      subtitle: `${likedCount}`,
      coverUrl: null,
      coverBlobKey: null,
      entityId: 'liked',
      scope: 'device',
    });
    seen.add('liked');
  }

  for (const pin of input.pinnedItems) {
    if (shortcuts.length >= 8) break;
    if (pin.kind === 'playlist' || pin.kind === 'album') {
      const k = `${pin.kind}:${pin.entity_id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const localCoverId = pin.kind === 'album' ? input.releases[pin.entity_id]?.cover_art?.cover_id : null;
      const localCoverUrl = localCoverId
        ? getCoverUrl(localCoverId)
        : (pin.kind === 'album' ? savedArtwork.get(pin.entity_id) ?? null : null);
      shortcuts.push({
        id: `shortcut:${k}`,
        kind: pin.kind,
        title: pin.title,
        subtitle: pin.subtitle,
        coverUrl: pin.art?.path ?? localCoverUrl,
        fallbackCoverUrl: pin.art?.path ? localCoverUrl : null,
        coverBlobKey: pin.cover_blob_key,
        entityId: pin.entity_id,
        scope: 'device',
      });
    }
  }

  for (const pl of input.playlists) {
    if (shortcuts.length >= 8) break;
    const k = `playlist:${pl.playlist_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const plCover = resolvePlaylistCoverUrl(pl, input.recordings, input.releases, input.offlineIndex);
    shortcuts.push({
      id: `shortcut:${k}`,
      kind: 'playlist',
      title: pl.name,
      subtitle: `${pl.entries.length}`,
      coverUrl: plCover,
      coverBlobKey: pl.cover_blob_key,
      entityId: pl.playlist_id,
      scope: 'device',
    });
  }

  for (const rel of Object.values(input.releases)) {
    if (shortcuts.length >= 8) break;
    const k = `album:${rel.release_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    shortcuts.push({
      id: `shortcut:${k}`,
      kind: 'album',
      title: rel.album_title,
      subtitle: rel.album_artist,
      coverUrl: rel.cover_art ? getCoverUrl(rel.cover_art.cover_id) : savedArtwork.get(rel.release_id) ?? null,
      fallbackCoverUrl: rel.cover_art ? savedArtwork.get(rel.release_id) ?? null : null,
      coverBlobKey: null,
      entityId: rel.release_id,
      scope: 'device',
    });
  }

  for (const alb of input.savedAlbums) {
    if (shortcuts.length >= 8) break;
    const releaseId = getSavedAlbumReleaseId(alb);
    // The local release already has a shortcut, including when its saved record
    // points to the matching album in a remote catalog.
    if (releaseId && seen.has(`album:${releaseId}`)) continue;
    const remoteRef = alb.ref?.provider !== 'device' ? alb.ref : null;
    const entityId = remoteRef?.id ?? releaseId ?? alb.album_key;
    const k = `album:${remoteRef ? `${remoteRef.provider}:${entityId}` : entityId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    shortcuts.push({
      id: `shortcut:${k}`,
      kind: 'album',
      title: alb.title,
      subtitle: alb.artist_display,
      coverUrl: alb.art?.path ?? null,
      coverBlobKey: alb.cover_blob_key,
      entityId,
      scope: remoteRef ? 'remote' : 'device',
      provider: remoteRef?.provider,
    });
  }

  return shortcuts.slice(0, 8);
}

export function composeMusicHome(input: MusicHomeInput): ComposedMusicHome {
  const isPt = input.locale === 'pt-BR';
  const shelves: Shelf[] = [];
  const localShelfLimit = input.localShelfLimit ?? 20;

  // 1. Continue Listening (up to 12 most recent incomplete items; hide when empty)
  const incomplete = input.listeningHistory
    .filter((h) => !h.completed && h.position_ms >= 10_000)
    .sort((a, b) => b.last_played_at - a.last_played_at)
    .slice(0, 12);

  if (incomplete.length > 0) {
    shelves.push({
      id: 'local_continue_listening',
      title: isPt ? 'Continuar ouvindo' : 'Continue listening',
      eyebrow: isPt ? 'RETOMAR' : 'RESUME',
      items: incomplete.map((h) => localSongFromHistory(h, input.offlineIndex, input.recordings, input.releases)),
      has_more: false,
    });
  }

  // 2. Saved Offline (releases + recordings committed to IDB)
  const offlineRecords = Object.values(input.offlineIndex).sort((a, b) => b.saved_at - a.saved_at);
  if (offlineRecords.length > 0) {
    const offlineItems: Array<Song | Album> = [];
    const addedReleases = new Set<string>();
    for (const off of offlineRecords) {
      if (off.release_id && input.releases[off.release_id] && !addedReleases.has(off.release_id)) {
        const rel = input.releases[off.release_id];
        addedReleases.add(off.release_id);
        offlineItems.push({
          ref: { provider: 'device', kind: 'album', id: rel.release_id },
          title: rel.album_title,
          art: rel.cover_art
            ? {
                path: getCoverUrl(rel.cover_art.cover_id),
                role: 'cover',
                width: rel.cover_art.width,
                height: rel.cover_art.height,
              }
            : null,
          artists: [{ name: rel.album_artist, artist: null }],
          release_type: 'album',
          edition_label: rel.edition_label,
          year: rel.release_year,
          track_count: rel.total_tracks ?? rel.tracks.length,
          explicit: null,
        });
      } else if (input.recordings[off.recording_id]) {
        const recording = input.recordings[off.recording_id];
        const release = resolveReleaseForRecording(off.recording_id, input.releases, off);
        offlineItems.push(localSongFromRecording(recording, release, off));
      }
      if (offlineItems.length >= localShelfLimit) break;
    }
    if (offlineItems.length > 0) {
      shelves.push({
        id: 'local_saved_offline',
        title: isPt ? 'Salvos offline' : 'Saved offline',
        eyebrow: isPt ? 'NESTE APARELHO' : 'ON THIS DEVICE',
        items: offlineItems,
        has_more: offlineRecords.length > localShelfLimit,
      });
    }
  }

  // 3. Your Playlists
  if (input.playlists.length > 0) {
    const plItems: Playlist[] = input.playlists.slice(0, localShelfLimit).map((pl) => {
      const cover = resolvePlaylistCoverUrl(pl, input.recordings, input.releases, input.offlineIndex);
      return {
        ref: { provider: 'device', kind: 'playlist', id: pl.playlist_id },
        title: pl.name,
        art: cover ? { path: cover, role: 'cover', width: 544, height: 544 } : null,
        owner_name: isPt ? 'Você' : 'You',
        track_count: pl.entries.length,
      };
    });
    shelves.push({
      id: 'local_your_playlists',
      title: isPt ? 'Suas playlists' : 'Your playlists',
      eyebrow: isPt ? 'SUA BIBLIOTECA' : 'YOUR LIBRARY',
      items: plItems,
      has_more: input.playlists.length > localShelfLimit,
    });
  }

  // 4. Remote editorial shelves (deduplicated by shelf.id)
  const localIds = new Set(shelves.map((s) => s.id));
  for (const remote of input.remoteShelves ?? []) {
    if (!remote.items.length || localIds.has(remote.id)) continue;
    shelves.push(remote);
  }

  const shortcuts = buildQuickAccessShortcuts(input);
  const isColdStart =
    input.listeningHistory.length === 0 &&
    Object.keys(input.likedTracks).length === 0 &&
    Object.keys(input.offlineIndex).length === 0 &&
    input.playlists.length === 0;

  return { shortcuts, shelves, isColdStart };
}
