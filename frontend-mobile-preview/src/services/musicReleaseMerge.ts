/**
 * Pure release-edition merge & tracklist recovery helpers (Stage S6).
 *
 * Prevents metadata-only backend responses (with tracks: []) from wiping locally
 * saved album tracks, and recovers an already-wiped release tracklist from local
 * IndexedDB offlineIndex/recordings (and optionally playlist preview order) with
 * zero audio re-downloads and zero duplicates.
 */

import type {
  MusicRecording,
  MusicReleaseEdition,
  MusicReleaseTrack,
  OfflineIndexRecord,
} from '../types/musicLab';
import type { YoutubePlaylistPreviewItem } from './musicApi';

function extractVideoIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = url.match(/[?&]v=([A-Za-z0-9_-]{11})/) || url.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  return match ? match[1] : null;
}

function normalizeTitleKey(title: string | null | undefined): string {
  return (title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Merge incoming release metadata (e.g. from /api/music/metadata/releases) with an
 * existing local release without ever wiping existing tracks or cover art.
 */
export function mergeReleaseEdition(
  existing: MusicReleaseEdition | undefined,
  incoming: MusicReleaseEdition,
): MusicReleaseEdition {
  if (!existing) return incoming;

  const mergedTracks: MusicReleaseTrack[] =
    incoming.tracks && incoming.tracks.length > 0
      ? incoming.tracks.map((inTrack, idx) => {
          const prev =
            existing.tracks.find(
              (t) =>
                t.recording_id === inTrack.recording_id ||
                (t.disc_number === inTrack.disc_number && t.track_number === inTrack.track_number),
            ) || existing.tracks[idx];
          return {
            ...inTrack,
            recording: inTrack.recording || prev?.recording || null,
          };
        })
      : existing.tracks;

  return {
    ...existing,
    ...incoming,
    album_title: incoming.album_title || existing.album_title,
    album_artist: incoming.album_artist || existing.album_artist,
    edition_label: incoming.edition_label ?? existing.edition_label,
    release_year: incoming.release_year ?? existing.release_year,
    release_date: incoming.release_date ?? existing.release_date,
    total_tracks: incoming.total_tracks ?? existing.total_tracks ?? (mergedTracks.length || null),
    total_discs: incoming.total_discs || existing.total_discs || 1,
    cover_art: incoming.cover_art ?? existing.cover_art,
    tracks: mergedTracks,
  };
}

/**
 * Recover a release's tracks 100% offline from local offlineIndex + recordings
 * (ordered by original serial download timestamp saved_at), deduplicated by recording_id.
 */
export function recoverReleaseTracksFromOffline(
  release: MusicReleaseEdition,
  offlineIndex: Record<string, OfflineIndexRecord>,
  recordings: Record<string, MusicRecording>,
): MusicReleaseTrack[] {
  if (release.tracks.length > 0) return release.tracks;

  const matchingOffline = Object.values(offlineIndex)
    .filter((item) => item.release_id === release.release_id)
    .sort((a, b) => a.saved_at - b.saved_at);

  const seen = new Set<string>();
  const recovered: MusicReleaseTrack[] = [];

  for (const item of matchingOffline) {
    if (seen.has(item.recording_id)) continue;
    seen.add(item.recording_id);
    const rec = recordings[item.recording_id] || null;
    recovered.push({
      release_id: release.release_id,
      recording_id: item.recording_id,
      disc_number: 1,
      track_number: recovered.length + 1,
      recording: rec,
    });
  }

  return recovered;
}

/**
 * Realign already-saved local tracks to the exact order returned by the original
 * YouTube / YouTube Music playlist preview — zero audio downloads, zero duplicates.
 */
export function reconcileReleaseTracksWithPreview(
  release: MusicReleaseEdition,
  previewItems: readonly YoutubePlaylistPreviewItem[],
  offlineIndex: Record<string, OfflineIndexRecord>,
  recordings: Record<string, MusicRecording>,
): MusicReleaseTrack[] {
  const pool: MusicRecording[] = [];
  const seenPool = new Set<string>();

  for (const tr of release.tracks) {
    const rec = tr.recording || recordings[tr.recording_id];
    if (rec && !seenPool.has(rec.recording_id)) {
      seenPool.add(rec.recording_id);
      pool.push(rec);
    }
  }
  for (const item of Object.values(offlineIndex)) {
    if (item.release_id !== release.release_id) continue;
    const rec = recordings[item.recording_id];
    if (rec && !seenPool.has(rec.recording_id)) {
      seenPool.add(rec.recording_id);
      pool.push(rec);
    }
  }

  const byVideoId = new Map<string, MusicRecording>();
  const byTitle = new Map<string, MusicRecording[]>();
  for (const rec of pool) {
    const vid = rec.source_ref?.external_id || extractVideoIdFromUrl(rec.source_ref?.source_url);
    if (vid && !byVideoId.has(vid)) {
      byVideoId.set(vid, rec);
    }
    const tKey = normalizeTitleKey(rec.title);
    if (tKey) {
      const arr = byTitle.get(tKey) || [];
      arr.push(rec);
      byTitle.set(tKey, arr);
    }
  }

  const usedRecIds = new Set<string>();
  const ordered: MusicReleaseTrack[] = [];

  for (let i = 0; i < previewItems.length; i += 1) {
    const item = previewItems[i];
    let matched: MusicRecording | undefined = byVideoId.get(item.video_id);
    if (matched && usedRecIds.has(matched.recording_id)) {
      matched = undefined;
    }
    if (!matched) {
      const titleCandidates = byTitle.get(normalizeTitleKey(item.video_title)) || [];
      matched = titleCandidates.find((c) => !usedRecIds.has(c.recording_id));
    }

    if (matched) {
      usedRecIds.add(matched.recording_id);
      ordered.push({
        release_id: release.release_id,
        recording_id: matched.recording_id,
        disc_number: 1,
        track_number: i + 1,
        recording: matched,
      });
    }
  }

  // Append any remaining local tracks not matched by preview so nothing is ever lost
  for (const rec of pool) {
    if (!usedRecIds.has(rec.recording_id)) {
      usedRecIds.add(rec.recording_id);
      ordered.push({
        release_id: release.release_id,
        recording_id: rec.recording_id,
        disc_number: 1,
        track_number: ordered.length + 1,
        recording: rec,
      });
    }
  }

  return ordered;
}
