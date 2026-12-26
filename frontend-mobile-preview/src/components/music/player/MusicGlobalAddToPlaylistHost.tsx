/**
 * Global host for MusicAddToPlaylistModal (Etapa 3 — Trilha C.2).
 *
 * Mounted at App root so users can add ANY currently playing track (including random tracks
 * from Home, Search, Radio, or Related that are not yet in the local library) to any playlist
 * from MusicNowPlaying or MusicPlayerBar even while browsing outside the Music Hub view.
 */

import React, { useEffect, useState } from 'react';
import { useAppStore } from '../../../store/useAppStore';
import {
  selectIsMusicLockedBySafeMode,
  useContentSafetyStore,
} from '../../../store/useContentSafetyStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import { MusicAddToPlaylistModal } from '../hub/parts/MusicAddToPlaylistModal';
import type { MusicQueueEntry } from '../../../types/musicHub';
import type { MusicRecording } from '../../../types/musicLab';

export const OPEN_ADD_TO_PLAYLIST_EVENT = 'imagex:music-open-add-to-playlist';

export interface OpenAddToPlaylistDetail {
  entry?: MusicQueueEntry | null;
  recordingId?: string | null;
}

/**
 * Guarantees a local MusicRecording exists in useMusicStore for any playing queue entry
 * (including tracks played directly from Home/Search/Related/Radio) and returns its recording_id.
 */
export async function ensureRecordingIdFromQueueEntry(
  entry: MusicQueueEntry,
): Promise<string | null> {
  const store = useMusicStore.getState();
  const existingId = (entry.recording_id || '').trim();
  if (existingId && Boolean(store.recordings[existingId])) {
    return existingId;
  }

  const refId = (entry.ref?.id || entry.video_id || '').trim();
  const recId = existingId || (refId ? `yt_${refId}` : `rec_${entry.entry_id}`);
  if (Boolean(store.recordings[recId])) {
    return recId;
  }

  const now = new Date().toISOString();
  const artists = (entry.artist_display || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const synthetic: MusicRecording = {
    recording_id: recId,
    title: entry.title || 'Unknown track',
    version_tag: entry.version_tag || null,
    recording_type: 'original',
    track_artists: artists.length > 0 ? artists : ['Unknown artist'],
    featuring_artists: [],
    artist_display: entry.artist_display || 'Unknown artist',
    duration_ms: typeof entry.duration_ms === 'number' && entry.duration_ms > 0 ? entry.duration_ms : null,
    explicit: Boolean(entry.explicit),
    isrc: null,
    local_track_id: null,
    source_ref: {
      provider: entry.ref?.provider || (refId ? 'youtube_music' : 'local'),
      id: refId || recId,
      url: null,
    },
    art_path: entry.art?.path || null,
    created_at: now,
    updated_at: now,
  } as unknown as MusicRecording;

  try {
    await store.upsertRecordingLocal(synthetic);
  } catch {
    // Even if IDB write fails in restricted mode, return the id so modal can attempt add
  }
  return recId;
}

export function dispatchOpenAddToPlaylistForEntry(entry: MusicQueueEntry | null | undefined): void {
  if (!entry || typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<OpenAddToPlaylistDetail>(OPEN_ADD_TO_PLAYLIST_EVENT, {
      detail: { entry },
    }),
  );
}

export const MusicGlobalAddToPlaylistHost: React.FC = () => {
  const language = useAppStore((s) => s.settings.language);
  const isSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const playlists = useMusicStore((s) => s.playlists);
  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);
  const removeFromPlaylist = useMusicStore((s) => s.removeFromPlaylist);

  const [recordingIds, setRecordingIds] = useState<string[]>([]);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
      const detail = (ev as CustomEvent<OpenAddToPlaylistDetail>).detail;
      if (!detail) return;
      if (detail.recordingId) {
        setRecordingIds([detail.recordingId]);
        return;
      }
      if (detail.entry) {
        void ensureRecordingIdFromQueueEntry(detail.entry).then((recId) => {
          if (recId) setRecordingIds([recId]);
        });
      }
    };
    window.addEventListener(OPEN_ADD_TO_PLAYLIST_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ADD_TO_PLAYLIST_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (isSafeModeLocked && recordingIds.length > 0) {
      setRecordingIds([]);
    }
  }, [isSafeModeLocked, recordingIds.length]);

  if (isSafeModeLocked || recordingIds.length === 0) return null;

  const t = translations[language === 'en-US' ? 'en-US' : 'pt-BR'].musicHub;
  const lt = t.library;

  return (
    <MusicAddToPlaylistModal
      open={recordingIds.length > 0}
      recordingIds={recordingIds}
      playlists={playlists}
      labels={{
        title: lt.addToPlaylistTitle,
        newPlaylist: lt.newPlaylist,
        done: lt.done,
        batchDuplicatesPrompt: lt.batchDuplicatesPrompt,
        skipDuplicates: lt.skipDuplicates,
        addAllAnyway: lt.addAllAnyway,
        tracksCount: t.rail.tracksCount,
        close: t.close,
        dragHandle: t.sheet.dragHandle,
      }}
      onClose={() => setRecordingIds([])}
      onQuickCreatePlaylist={(name) => createPlaylist(name)}
      onApply={async ({ addTo, removeFrom, skipDuplicates }) => {
        for (const plId of addTo) {
          const pl = useMusicStore.getState().playlists.find((p) => p.playlist_id === plId);
          const existing = new Set(pl?.entries.map((e) => e.recording_id) || []);
          for (const recId of recordingIds) {
            if (skipDuplicates && existing.has(recId)) continue;
            await addToPlaylist(plId, recId, null);
          }
        }
        if (recordingIds.length === 1) {
          const targetRecId = recordingIds[0];
          for (const plId of removeFrom) {
            const pl = useMusicStore.getState().playlists.find((p) => p.playlist_id === plId);
            const match = pl?.entries.find((e) => e.recording_id === targetRecId);
            if (match) {
              await removeFromPlaylist(plId, match.entry_id);
            }
          }
        }
        setRecordingIds([]);
      }}
    />
  );
};
