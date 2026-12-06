/**
 * Listening Events Tracker for R1 Recommendations (Phase 8 / F4 — Plan 2 §8 R1).
 *
 * - Records audible playback events (never seeks, buffering, previews, or duplicates)
 * - Caps 1 completion event per queue `entry_id`
 * - Respects Private Session (`isPrivateSessionActive()`) & playlist `exclude_from_taste`
 * - Enforces 90-day rolling window in IDB `listening_events`
 */

import type { ListeningEventRecord, ListeningEventType, MusicQueueEntry } from '../types/musicHub';
import { appendListeningEvent, listListeningEvents } from './musicOfflineDb';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';

const completedEntryIds = new Set<string>();
let currentSessionId = `msess_${Date.now().toString(36)}`;

export function resetListeningEventSession(): void {
  completedEntryIds.clear();
  currentSessionId = `msess_${Date.now().toString(36)}`;
}

function makeEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface RecordMusicEventInput {
  entry?: MusicQueueEntry | null;
  localEntityId: string;
  artistNames: string[];
  genres?: string[];
  kind: ListeningEventType;
  playedMs?: number;
  durationMs?: number | null;
  context?: string;
  excludeFromTaste?: boolean;
}

export async function recordMusicListeningEvent(input: RecordMusicEventInput): Promise<boolean> {
  // Never record spoken content into music taste profile, nor during Private Session or excluded playlists
  if (input.entry && input.entry.kind !== 'song') return false;
  if (input.excludeFromTaste) return false;
  if (useMusicPreferencesStore.getState().isPrivateSessionActive()) return false;

  if (input.kind === 'complete_listen' && input.entry?.entry_id) {
    if (completedEntryIds.has(input.entry.entry_id)) return false;
    completedEntryIds.add(input.entry.entry_id);
  }

  const record: ListeningEventRecord = {
    event_id: makeEventId(),
    session_id: currentSessionId,
    local_entity_id: input.localEntityId,
    artist_names: input.artistNames.filter(Boolean),
    genres: (input.genres || []).filter(Boolean),
    kind: input.kind,
    occurred_at: Date.now(),
    played_ms: Math.max(0, Math.round(input.playedMs || 0)),
    duration_ms: input.durationMs ?? null,
    context: input.context || 'hub',
  };

  try {
    await appendListeningEvent(record);
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('imagex:music-listening-event'));
    return true;
  } catch {
    return false;
  }
}

export async function loadRecentListeningEvents(): Promise<ListeningEventRecord[]> {
  try {
    return await listListeningEvents();
  } catch {
    return [];
  }
}
