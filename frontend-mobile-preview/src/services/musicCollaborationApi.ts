/**
 * Collaborative LAN Playlists & Jam Sessions API Client (Phase 13 / U9).
 *
 * Registers synchronous SSE abort cleanup in `musicSafetySession.ts` so locking
 * Safe Mode immediately closes any active Jam stream.
 */

import { registerMusicSafetyCleanup } from './musicSafetySession';
import { getOrCreateMusicDeviceId, parseSseFrames } from './musicDeviceHandoff';

export interface CollabCollaborator {
  collaborator_id: string;
  display_name: string;
  role: 'owner' | 'editor' | 'viewer';
  joined_at: number;
}

export interface CollabInvite {
  invite_code: string;
  role: 'editor' | 'viewer';
  created_by: string;
  expires_at: number;
}

export interface CollabActivityEntry {
  id: number;
  actor_id: string;
  actor_name: string;
  action: string;
  detail: string;
  created_at: number;
}

export interface CollabPlaylistState {
  playlist_id: string;
  owner_id: string;
  title: string;
  description: string;
  revision: number;
  items: Array<Record<string, unknown>>;
  updated_at: number;
  collaborators: CollabCollaborator[];
  invites: CollabInvite[];
  activity: CollabActivityEntry[];
}

export interface JamParticipant {
  device_id: string;
  name: string;
  role: 'host' | 'guest';
  joined_at: number;
}

export interface JamState {
  jam_id: string;
  join_code: string;
  host_device_id: string;
  host_name: string;
  allow_guest_controls: boolean;
  is_playing: boolean;
  position_sec: number;
  current_track: Record<string, unknown> | null;
  shared_queue: Array<Record<string, unknown>>;
  participants: JamParticipant[];
  created_at: number;
}

function devHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-imagex-device-id': getOrCreateMusicDeviceId(),
  };
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...devHeaders(),
      ...(init?.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.detail || `http_${res.status}`) as Error & {
      status?: number;
      currentRevision?: number;
    };
    err.status = res.status;
    if (typeof body?.current_revision === 'number') {
      err.currentRevision = body.current_revision;
    }
    throw err;
  }
  return body as T;
}

// ── Collaborative Playlists API ───────────────────────────────────────────────

export function enableCollabPlaylistApi(
  playlistId: string,
  payload: { owner_name: string; title: string; description?: string; items?: Array<Record<string, unknown>> },
): Promise<CollabPlaylistState> {
  return reqJson(`/api/music/collab/playlists/${encodeURIComponent(playlistId)}/enable`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function getCollabPlaylistApi(playlistId: string): Promise<CollabPlaylistState> {
  return reqJson(`/api/music/collab/playlists/${encodeURIComponent(playlistId)}`);
}

export function createCollabInviteApi(
  playlistId: string,
  role: 'editor' | 'viewer' = 'editor',
  ttlHours = 24,
): Promise<CollabInvite> {
  return reqJson(`/api/music/collab/playlists/${encodeURIComponent(playlistId)}/invites`, {
    method: 'POST',
    body: JSON.stringify({ role, ttl_hours: ttlHours }),
  });
}

export function revokeCollabInviteApi(playlistId: string, inviteCode: string): Promise<{ revoked: boolean }> {
  return reqJson(
    `/api/music/collab/playlists/${encodeURIComponent(playlistId)}/invites/${encodeURIComponent(inviteCode)}`,
    { method: 'DELETE' },
  );
}

export function joinCollabInviteApi(inviteCode: string, displayName: string): Promise<CollabPlaylistState> {
  return reqJson(`/api/music/collab/invites/${encodeURIComponent(inviteCode)}/join`, {
    method: 'POST',
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function mutateCollabPlaylistApi(
  playlistId: string,
  payload: {
    actor_name: string;
    expected_revision: number;
    action: 'add' | 'remove' | 'reorder';
    item?: Record<string, unknown>;
    entry_id?: string;
    from_index?: number;
    to_index?: number;
  },
): Promise<CollabPlaylistState> {
  return reqJson(`/api/music/collab/playlists/${encodeURIComponent(playlistId)}/mutate`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function removeCollaboratorApi(playlistId: string, targetId: string): Promise<CollabPlaylistState> {
  return reqJson(
    `/api/music/collab/playlists/${encodeURIComponent(playlistId)}/collaborators/${encodeURIComponent(targetId)}`,
    { method: 'DELETE' },
  );
}

// ── LAN Jam API & Safe-Mode-Aware SSE ─────────────────────────────────────────

export function createJamApi(payload: {
  host_device_id: string;
  host_name: string;
  allow_guest_controls?: boolean;
  current_track?: Record<string, unknown> | null;
}): Promise<JamState> {
  return reqJson('/api/music/jam/create', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function joinJamApi(payload: {
  join_code: string;
  device_id: string;
  display_name: string;
}): Promise<JamState> {
  return reqJson('/api/music/jam/join', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function addJamQueueApi(
  jamId: string,
  actorName: string,
  track: Record<string, unknown>,
): Promise<JamState> {
  return reqJson(`/api/music/jam/${encodeURIComponent(jamId)}/queue`, {
    method: 'POST',
    body: JSON.stringify({ actor_name: actorName, track }),
  });
}

export function updateJamPlaybackApi(
  jamId: string,
  payload: { device_id: string; is_playing?: boolean; position_sec?: number; advance_next?: boolean },
): Promise<JamState> {
  return reqJson(`/api/music/jam/${encodeURIComponent(jamId)}/playback`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function endJamApi(jamId: string, deviceId: string): Promise<{ ended: boolean }> {
  return reqJson(`/api/music/jam/${encodeURIComponent(jamId)}/end`, {
    method: 'POST',
    body: JSON.stringify({ device_id: deviceId }),
  });
}

const activeJamControllers = new Set<AbortController>();
let jamSafetyRegistered = false;

function ensureJamSafetyCleanup(): void {
  if (jamSafetyRegistered) return;
  jamSafetyRegistered = true;
  registerMusicSafetyCleanup(() => {
    for (const ctrl of Array.from(activeJamControllers)) {
      ctrl.abort();
    }
    activeJamControllers.clear();
  });
}

export function subscribeJamEvents(
  jamId: string,
  handlers: {
    onState: (state: JamState) => void;
    onEnded: (reason: string) => void;
  },
): () => void {
  ensureJamSafetyCleanup();
  const ctrl = new AbortController();
  activeJamControllers.add(ctrl);

  void (async () => {
    try {
      const res = await fetch(`/api/music/jam/${encodeURIComponent(jamId)}/events`, {
        credentials: 'same-origin',
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!ctrl.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parsed = parseSseFrames(buf);
        buf = parsed.rest;
        for (const frame of parsed.frames) {
          if (frame.event === 'jam_state' && frame.data && typeof frame.data === 'object') {
            handlers.onState(frame.data as JamState);
          } else if (frame.event === 'jam_ended') {
            const reason =
              frame.data && typeof frame.data === 'object'
                ? String((frame.data as Record<string, unknown>).reason || 'ended')
                : 'ended';
            handlers.onEnded(reason);
            ctrl.abort();
            return;
          }
        }
      }
    } catch {
      // Aborted or network disconnected
    } finally {
      activeJamControllers.delete(ctrl);
    }
  })();

  return () => {
    ctrl.abort();
    activeJamControllers.delete(ctrl);
  };
}
