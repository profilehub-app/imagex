import type { Song } from '../types/musicCatalog';

/** Identifies the chosen view without depending on pages that have arrived so far. */
export function collectionSelectionKey(input: {
  kind: 'playlist' | 'album';
  scope: 'remote' | 'device';
  provider: string;
  id: string;
  locale: string;
  market: string;
  offlineOnly: boolean;
  filterText: string;
  onlyDownloaded: boolean;
  sortMode?: string;
}): string {
  return JSON.stringify([
    input.kind, input.scope, input.scope === 'remote' ? input.provider : null,
    input.id, input.scope === 'remote' ? input.locale : null,
    input.scope === 'remote' ? input.market : null, input.offlineOnly,
    input.filterText.trim().toLowerCase(), input.onlyDownloaded, input.sortMode ?? null,
  ]);
}

/** Preserve the selected occurrence when a recording appears more than once. */
export function selectPlayableQueue(song: Song, queue?: readonly Song[], selectedIndex?: number): { songs: Song[]; startIndex: number } {
  const input = queue?.length ? queue : [song];
  const matches = (item: Song) => item.ref.provider === song.ref.provider && item.ref.id === song.ref.id;
  const explicit = selectedIndex != null && Number.isInteger(selectedIndex) && selectedIndex >= 0 &&
    selectedIndex < input.length && input[selectedIndex].available && matches(input[selectedIndex]) ? selectedIndex : -1;
  const identity = explicit < 0 ? input.findIndex(item => item === song && item.available) : -1;
  const selected = explicit >= 0 ? explicit : identity >= 0 ? identity : input.findIndex(item => item.available && matches(item));
  const songs = input.filter(item => item.available);
  if (selected < 0) return { songs: [song, ...songs], startIndex: 0 };
  return { songs, startIndex: input.slice(0, selected).filter(item => item.available).length };
}
