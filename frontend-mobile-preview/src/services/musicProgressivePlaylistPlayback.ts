import type { AlbumDetail, Entry, PlaylistDetail } from '../types/musicCatalog';
import type { MusicQueueEntry } from '../types/musicHub';
import type { MusicPlayerStore } from '../store/useMusicPlayerStore';
import {
  hasIncompleteOrigin,
  type PlaylistReaderSnapshot,
  type RemotePlaylistReader,
} from '../components/music/hub/screens/remotePlaylistState';

import type { CollectionSnapshot, MusicCollectionReader } from './musicCollectionReader';

type PlayerPort = {
  getState: () => MusicPlayerStore;
  subscribe: (listener: (state: MusicPlayerStore) => void) => () => void;
};

/** Keep the queue subscribed to its reader independently of the visible screen. */
export function startProgressivePlaylistPlayback(options: {
  reader: RemotePlaylistReader | MusicCollectionReader<PlaylistDetail> | MusicCollectionReader<AlbumDetail>;
  selectedId?: string;
  ordered?: boolean;
  compare?: (a: MusicQueueEntry, b: MusicQueueEntry) => number;
  player: PlayerPort;
  initialOccurrenceIds: readonly string[];
  skippedOccurrenceIds?: readonly string[];
  toQueue: (entries: readonly Entry[]) => { occurrenceId: string; entry: MusicQueueEntry }[];
}): void {
  const { reader, player } = options;
  const seen = new Set(options.initialOccurrenceIds);
  const release = reader.retain();
  let stopped = false;
  const retry = async () => {
    const active = player.getState().progressiveContext;
    if (stopped || active?.id !== id || active.state !== 'error') return;
    player.getState().resumeProgressiveContext(id);
    try {
      if ('retry' in reader) await reader.retry();
      else await reader.readAll();
      if (!stopped) consume(reader.current());
    } catch {
      if (!stopped) player.getState().finishProgressiveContext(id, true);
    }
  };
  const id = player.getState().beginProgressiveContext([...seen], retry);
  for (const skipped of options.skippedOccurrenceIds ?? []) seen.add(skipped);
  let unsubscribeReader = () => {};
  let unsubscribePlayer = () => {};
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribeReader();
    unsubscribePlayer();
    release();
  };
  let next = 0;
  const consume = (snapshot: PlaylistReaderSnapshot | CollectionSnapshot<AlbumDetail>) => {
    if (stopped || player.getState().progressiveContext?.id !== id) return;
    const page = 'entries' in snapshot.detail ? snapshot.detail.entries : snapshot.detail.tracks;
    // Album rows in manifest mode have required positions and IDs checked by validateManifestPage.
    const entries = page.items as Entry[];
    if (!next && options.selectedId && options.ordered) {
      const index = entries.findIndex(item => item.entry_id === options.selectedId);
      if (index < 0) throw new Error('collection_selection_changed');
      next = index + 1;
    }
    const fresh: Entry[] = [];
    let waiting = false;
    let failed = false;
    let i = options.ordered ? next : 0;
    for (; i < entries.length; i++) {
      const entry = entries[i];
      if (seen.has(entry.entry_id)) continue;
      if (entry.resolution?.status === 'pending' || entry.resolution?.status === 'retryable_error') {
        waiting = true;
        failed ||= entry.resolution.status === 'retryable_error';
        if (options.ordered) {
          if ('prioritize' in reader) reader.prioritize(entry.entry_id);
          break;
        }
        continue;
      }
      if (entry.resolution?.status !== 'unavailable') fresh.push(entry);
    }
    const queueEntries = options.toQueue(fresh);
    if (options.ordered) next = i;
    for (const item of queueEntries) seen.add(item.occurrenceId);
    player.getState().resumeProgressiveContext(id);
    if (queueEntries.length) player.getState().appendProgressiveContext(id, queueEntries, options.compare);
    if (failed) player.getState().finishProgressiveContext(id, true);
    if (!page.next_cursor && !waiting) {
      const incomplete = hasIncompleteOrigin(snapshot.issues, snapshot.partial, false);
      player.getState().finishProgressiveContext(id, incomplete, false);
      stop();
    }
  };
  unsubscribeReader = reader.subscribe(snapshot => {
    try { consume(snapshot); } catch {
      player.getState().finishProgressiveContext(id, true, false);
      stop();
    }
  });
  unsubscribePlayer = player.subscribe(state => {
    if (state.progressiveContext?.id !== id) stop();
  });
  try {
    consume(reader.current());
  } catch {
    player.getState().finishProgressiveContext(id, true, false);
    stop();
    return;
  }
  if (!stopped) {
    void ('awaitSettled' in reader ? reader.awaitSettled() : reader.readAll()).catch(() => {
      if (!stopped && player.getState().progressiveContext?.id === id) {
        // Keep the listener so a retry initiated by the screen can continue the queue.
        player.getState().finishProgressiveContext(id, true);
      }
    });
  }
}
