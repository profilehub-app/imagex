import { useEffect, useRef, useState } from 'react';
import type { TrackListRow } from '../components/music/hub/parts/MusicTrackList';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';
import { verifiedStreamUrl, warmVerifiedStream } from '../services/musicCatalogApi';
import { isIosWebKit } from '../services/musicAudioGraph';
import { useMusicStore } from '../store/useMusicStore';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../store/useContentSafetyStore';

/** A click on a visible but unresolved row is an intent, never permission to play its video. */
export function usePendingTrackPlay(rows: TrackListRow[], selection: string, failed: boolean, offlineOnly: boolean) {
  const first = rows.find(row => row.song.available || row.song.unavailable_reason === 'audio_pending');
  const occurrence = first?.song.catalogOccurrence;
  const blocked = useContentSafetyStore(s => selectIsMusicLockedForAudio(s, offlineOnly));
  useEffect(() => {
    if (!occurrence || blocked || offlineOnly || failed || !isIosWebKit() ||
        (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const player = useMusicPlayerStore.getState();
      if (document.hidden || !navigator.onLine || useMusicPreferencesStore.getState().offlineModeManual ||
          player.connectMode === 'remote_controlling' || ['playing', 'resolving', 'buffering'].includes(player.status)) return;
      const { audio } = occurrence;
      if (Object.values(useMusicStore.getState().offlineIndex).some(item =>
        item.audio_source?.provider === audio.provider && item.audio_source.id === audio.id)) return;
      void verifiedStreamUrl(occurrence, false, controller.signal)
        .then(url => warmVerifiedStream(url, controller.signal)).catch(() => undefined);
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [occurrence, blocked, offlineOnly, failed]);
  const intent = useRef<{ id: string; slot?: string; selection: string; generation: number; paused: boolean } | null>(null);
  const [waitingId, setWaitingId] = useState<string | null>(null);
  const play = useRef<((row: TrackListRow) => void) | null>(null);
  function cancel() {
    if (!intent.current) return;
    intent.current = null;
    setWaitingId(null);
  }
  // Observe transport changes synchronously. React can batch pause + resume
  // into one render, but a pause must still revoke a previous selection.
  useEffect(() => useMusicPlayerStore.subscribe(state => {
    const request = intent.current;
    if (request && (state.generation !== request.generation || state.connectMode === 'remote_controlling' ||
        (state.status === 'paused') !== request.paused)) cancel();
  }), []);
  useEffect(() => {
    const request = intent.current;
    if (!request) return;
    const state = useMusicPlayerStore.getState();
    const row = rows.find(item => item.entryId === request.id) ?? (request.slot
      ? rows.find(item => albumSlot(item) === request.slot) : undefined);
    if (!row || request.selection !== selection || state.generation !== request.generation ||
        (state.status === 'paused') !== request.paused || blocked || offlineOnly) {
      cancel();
      return;
    }
    if (row.song.unavailable_reason === 'audio_pending') {
      if (failed) cancel();
      return;
    }
    cancel();
    if (row.song.available) play.current?.(row);
  });
  function albumSlot(row: TrackListRow) {
    return row.trackNumber ? JSON.stringify([row.discNumber ?? 1, row.trackNumber,
      row.song.title.trim().toLocaleLowerCase(), row.song.version_tag]) : undefined;
  }
  return {
    play, waitingId, cancel,
    defer(row: TrackListRow, reader?: { prioritize(id: string, selected: boolean): void } | null) {
      const toggled = intent.current?.id === row.entryId && intent.current.selection === selection;
      cancel();
      if (toggled) return true;
      if (row.song.unavailable_reason !== 'audio_pending') return false;
      const state = useMusicPlayerStore.getState();
      if (blocked || offlineOnly || failed) return true;
      intent.current = { id: row.entryId, slot: reader ? undefined : albumSlot(row), selection,
        generation: state.generation, paused: state.status === 'paused' };
      setWaitingId(row.entryId);
      reader?.prioritize(row.catalogEntryId ?? row.entryId, true);
      return true;
    },
  };
}
