import type { SavedCatalogPlaylist } from './musicApi';
import type { MusicUserPlaylist, MusicPlaylistEntry, MusicRecording } from '../types/musicLab';

type Track = SavedCatalogPlaylist['tracks'][number];
export const MAX_CATALOG_PLAYLIST_TRACKS = 2000;
export const CATALOG_PLAYLIST_LIMIT_ERROR = 'catalog_playlist_too_large';
type Mapping = NonNullable<MusicUserPlaylist['sourceMap']>;
type Plan =
  | { kind: 'conflict'; reason: string }
  | { kind: 'no_change' }
  | { kind: 'apply'; entries: MusicPlaylistEntry[]; sourceMap: Mapping; removedSourceKeys: string[];
      additions: Track[] };

function conflict(reason = 'catalog_playlist_baseline_changed'): Plan {
  return { kind: 'conflict', reason };
}

function sameSource(original: Track, remote: Track, sourceId?: string | null): boolean {
  if (original.release_id && original.release_id !== remote.release_id) return false;
  if (original.recording.version_tag && original.recording.version_tag !== remote.recording.version_tag) return false;
  return original.recording.recording_id === remote.recording.recording_id ||
    original.recording.recording_id === sourceId ||
    Boolean(original.catalog_source_id && original.catalog_source_id === remote.catalog_source_id);
}

export function catalogEntry(track: Track, entryId: string, position: number, timestamp: number): MusicPlaylistEntry {
  return {
    entry_id: entryId, recording_id: track.recording.recording_id, release_id: track.release_id,
    added_at: timestamp, playlist_position: position,
    ...(track.art_path && /^\/api\/music\/catalog\/v1\/[a-z0-9_]+\/art\/[A-Za-z0-9_-]+$/.test(track.art_path)
      ? { art_path: track.art_path } : {}),
    ...(track.catalogOccurrence && { catalogOccurrence: track.catalogOccurrence }),
    ...(track.artOwner && { artOwner: track.artOwner }),
    ...(track.catalog_source_id && { catalog_source_id: track.catalog_source_id }),
    ...(track.source_occurrence_id && { source_occurrence_id: track.source_occurrence_id }),
  };
}

/** Given an immutable import, a personal playlist and a complete new manifest, only insert missing occurrences. */
export function planCompletion(
  baseline: SavedCatalogPlaylist, local: MusicUserPlaylist, remote: SavedCatalogPlaylist,
  sourceIds: readonly (string | null)[], timestamp: number, proposedIds: readonly string[],
): Plan {
  const id = local.playlist_id;
  if (remote.tracks.length > MAX_CATALOG_PLAYLIST_TRACKS) return conflict(CATALOG_PLAYLIST_LIMIT_ERROR);
  if (!baseline.tracks.length || id !== baseline.playlist_id || id !== remote.playlist_id ||
      remote.tracks.length < baseline.tracks.length) return conflict();
  const order = new Map(local.entries.map((entry, i) => [entry.entry_id, i]));
  if (order.size !== local.entries.length) return conflict();
  const removed = new Set(local.removed_entry_ids);
  const excluded = new Set(local.removedSourceKeys);
  const sourceMap = { ...local.sourceMap };
  const stable = remote.tracks.map(t => t.source_occurrence_id);
  const stableIndexes = new Map(stable.flatMap((key, i) => key ? [[key, i] as const] : []));
  if (stableIndexes.size !== stable.filter(Boolean).length) return conflict();
  const keys = remote.tracks.map((track, i) => track.source_occurrence_id
    ? 'source:' + track.source_occurrence_id
    : JSON.stringify([i, sourceIds[i] ?? track.recording.recording_id, track.release_id, track.recording.version_tag]));
  const known = new Map<number, string>();
  const mappedIds = new Set<string>();
  for (const [i, original] of baseline.tracks.entries()) {
    const index = original.source_occurrence_id ? stableIndexes.get(original.source_occurrence_id) : i;
    if (index == null || known.has(index) || !sameSource(original, remote.tracks[index], sourceIds[index])) return conflict();
    const key = keys[index];
    const entryId = sourceMap[key]?.entry_id ?? `${id}:${i + 1}`;
    known.set(index, entryId);
    sourceMap[key] = { entry_id: entryId, position: index + 1, source_id: sourceIds[index] ?? original.recording.recording_id };
    if (!order.has(entryId) || removed.has(entryId)) excluded.add(key);
  }
  for (const [key, previous] of Object.entries(sourceMap)) {
    if (!order.has(previous.entry_id) || removed.has(previous.entry_id)) excluded.add(key);
    if (mappedIds.has(previous.entry_id)) return conflict();
    mappedIds.add(previous.entry_id);
    if (!key.startsWith('source:') && keys[previous.position - 1] !== key) return conflict();
  }
  let proofChanged = false;
  const anchors = new Map<number, number>();
  for (const [index, key] of keys.entries()) {
    const previous = sourceMap[key];
    if (!previous) continue;
    const old = order.get(previous.entry_id);
    if (old !== undefined && !excluded.has(key)) {
      anchors.set(index, old);
      const localEntry = local.entries[old];
      const track = remote.tracks[index];
      if (localEntry.recording_id === sourceIds[index] && !localEntry.catalogOccurrence &&
          (!localEntry.release_id || localEntry.release_id === track.release_id) && track.catalogOccurrence) {
        const verified = catalogEntry(track, previous.entry_id, index + 1, localEntry.added_at);
        if (JSON.stringify(local.sourceMap?.[key]?.verified) !== JSON.stringify(verified)) proofChanged = true;
        sourceMap[key] = { ...previous, verified };
      }
    }
    known.set(index, previous.entry_id);
  }
  const manual = new Set(local.entries.filter(e => !mappedIds.has(e.entry_id) && !e.entry_id.startsWith(id + ':'))
    .map(entry => entry.recording_id));
  const additions: Track[] = [];
  const before = new Map<number, MusicPlaylistEntry[]>();
  const lastKnown = Math.max(...known.keys());
  const firstKnown = Math.min(...known.keys());
  const nextAnchor: Array<number | undefined> = [];
  let right: number | undefined;
  for (let i = keys.length - 1; i >= 0; --i) {
    nextAnchor[i] = right;
    right = anchors.get(i) ?? right;
  }
  let left: number | undefined;
  for (const [i, track] of remote.tracks.entries()) {
    left = anchors.get(i) ?? left;
    const key = keys[i];
    if (known.has(i) || excluded.has(key)) continue;
    const legacyId = `${id}:${i + 1}`;
    if (!mappedIds.has(legacyId) && (removed.has(legacyId) || order.has(legacyId))) {
      const previous = local.entries[order.get(legacyId) ?? -1];
      if (previous && previous.recording_id !== track.recording.recording_id && previous.recording_id !== sourceIds[i]) {
        return conflict();
      }
      continue;
    }
    if (manual.has(track.recording.recording_id) || manual.has(sourceIds[i] ?? '')) {
      return conflict('catalog_playlist_ambiguous_occurrence');
    }
    let target = local.entries.length;
    if (i < lastKnown) {
      const next = nextAnchor[i];
      if (next === undefined || (i > firstKnown && (left === undefined || left >= next))) return conflict();
      target = next;
    }
    const entryId = proposedIds[i];
    if (!entryId || mappedIds.has(entryId) || order.has(entryId) || removed.has(entryId)) return conflict();
    mappedIds.add(entryId);
    sourceMap[key] = { entry_id: entryId, position: i + 1, source_id: sourceIds[i] ?? track.recording.recording_id };
    const group = before.get(target) ?? [];
    group.push(catalogEntry(track, entryId, 0, timestamp + additions.length));
    before.set(target, group);
    additions.push(track);
  }
  if (!additions.length && !proofChanged) return { kind: 'no_change' };
  if (local.entries.length + additions.length > MAX_CATALOG_PLAYLIST_TRACKS) {
    return conflict(CATALOG_PLAYLIST_LIMIT_ERROR);
  }
  const entries = local.entries.flatMap((entry, i) => [...(before.get(i) ?? []), entry]);
  entries.push(...(before.get(local.entries.length) ?? []));
  return { kind: 'apply', entries: entries.map((entry, i) => ({ ...entry, playlist_position: i + 1 })),
    additions, sourceMap, removedSourceKeys: [...excluded] };
}

export function compatibleRecording(existing: MusicRecording, incoming: MusicRecording): boolean {
  if (existing.recording_id !== incoming.recording_id) return false;
  const a = existing.source_ref, b = incoming.source_ref;
  return (a?.external_id ?? null) === (b?.external_id ?? null) &&
    (a?.provider ?? null) === (b?.provider ?? null) && existing.version_tag === incoming.version_tag;
}
