/**
 * IMAGEX Connect LAN Handoff, Remote Control & Audio Output Service (Phase 12 / U8).
 *
 * - Stable per-browser device_id (`imagex_music_device_id_v1`)
 * - 20s heartbeat (`POST /api/music/devices/heartbeat`)
 * - Fetch-streaming SSE (`GET /api/music/devices/events`) sending HttpOnly LAN cookie
 * - Outgoing handoff capped to 200 items with 5s `handoff_ack` timeout before local pause
 * - Incoming handoff loads queue + position and handles autoplay blocks (`awaiting_gesture`)
 * - Synchronous Safe Mode teardown registered in `musicSafetySession.ts`
 */

import type { MusicQueueEntry } from '../types/musicHub';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { registerMusicSafetyCleanup } from './musicSafetySession';
import { getPlaybackTimeSec } from '../components/music/player/MusicAudioEngine';

export const CONNECT_HEARTBEAT_MS = 20_000;
export const HANDOFF_ACK_TIMEOUT_MS = 5_000;
export const MAX_HANDOFF_QUEUE = 200;
const DEVICE_ID_STORAGE_KEY = 'imagex_music_device_id_v1';

export interface ConnectDeviceInfo {
  device_id: string;
  label: string;
  kind: 'desktop' | 'mobile' | 'tablet' | 'web';
  is_playing: boolean;
  current_title: string | null;
  current_artist: string | null;
  position_sec: number;
  duration_sec: number | null;
  volume: number;
  active_jam_id: string | null;
  lease_remaining_sec: number;
}

export interface HandoffPayload {
  from_device_id: string;
  handoff_id: string;
  position_sec: number;
  is_playing: boolean;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  current_index: number;
  queue: MusicQueueEntry[];
}

export interface ConnectUiState {
  connected: boolean;
  selfDeviceId: string;
  devices: ConnectDeviceInfo[];
  awaitingGesture: boolean;
  pendingHandoffTarget: string | null;
  lastError: string | null;
}

export function getOrCreateMusicDeviceId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
      const fresh = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, fresh);
      return fresh;
    }
  } catch {
    // Safari Private fallback
  }
  return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function detectDeviceKind(): 'desktop' | 'mobile' | 'tablet' | 'web' {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  if (/iPad|Tablet/i.test(ua)) return 'tablet';
  if (/iPhone|Android.*Mobile|Mobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function getDefaultDeviceLabel(): string {
  const custom = useMusicPreferencesStore.getState().deviceLabel;
  if (custom && custom.trim()) return custom.trim().slice(0, 60);
  const kind = detectDeviceKind();
  if (kind === 'mobile') return 'IMAGEX Mobile';
  if (kind === 'tablet') return 'IMAGEX Tablet';
  return 'IMAGEX Desktop';
}

/**
 * Pure helper: build a capped (<= 200 items) handoff payload from current player state.
 */
export function buildHandoffPayload(
  fromDeviceId: string,
  state: {
    currentEntry: MusicQueueEntry | null;
    userQueue: readonly MusicQueueEntry[];
    contextQueue: readonly MusicQueueEntry[];
    status: string;
    shuffle: boolean;
    repeat: 'off' | 'all' | 'one';
  },
  positionSec: number,
): HandoffPayload | null {
  if (!state.currentEntry) return null;
  const combined: MusicQueueEntry[] = [
    state.currentEntry,
    ...state.userQueue,
    ...state.contextQueue,
  ].slice(0, MAX_HANDOFF_QUEUE);

  return {
    from_device_id: fromDeviceId,
    handoff_id: `ho_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    position_sec: Math.max(0, Math.round(positionSec * 10) / 10),
    is_playing: state.status === 'playing',
    shuffle: state.shuffle,
    repeat: state.repeat,
    current_index: 0,
    queue: combined,
  };
}

/**
 * Pure helper: find another LAN device currently playing (for the Pull banner).
 */
export function findActiveRemotePlaybackDevice(
  devices: readonly ConnectDeviceInfo[],
  selfDeviceId: string,
): ConnectDeviceInfo | null {
  return (
    devices.find(
      (d) => d.device_id !== selfDeviceId && d.is_playing && Boolean(d.current_title),
    ) || null
  );
}

/**
 * Pure helper: parse raw SSE text chunks into `{ event, data }` frames.
 */
export function parseSseFrames(buffer: string): {
  frames: Array<{ event: string; data: unknown }>;
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() || '';
  const frames: Array<{ event: string; data: unknown }> = [];

  for (const block of parts) {
    if (!block.trim() || block.startsWith(':')) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    const rawData = dataLines.join('\n');
    if (!rawData) continue;
    try {
      frames.push({ event: eventName, data: JSON.parse(rawData) });
    } catch {
      frames.push({ event: eventName, data: rawData });
    }
  }
  return { frames, rest };
}

/**
 * Check whether browser supports `HTMLMediaElement.prototype.setSinkId`.
 */
export function supportsSetSinkId(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    typeof (HTMLMediaElement.prototype as HTMLMediaElement & { setSinkId?: unknown }).setSinkId ===
      'function'
  );
}

export function supportsAirPlayPicker(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    typeof (
      HTMLMediaElement.prototype as HTMLMediaElement & {
        webkitShowPlaybackTargetPicker?: unknown;
      }
    ).webkitShowPlaybackTargetPicker === 'function'
  );
}

export async function listAudioOutputDevices(): Promise<MediaDeviceInfo[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audiooutput');
  } catch {
    return [];
  }
}

// ── Singleton Connect Client ──────────────────────────────────────────────────

type Listener = (state: ConnectUiState) => void;

class MusicConnectClient {
  private state: ConnectUiState = {
    connected: false,
    selfDeviceId: getOrCreateMusicDeviceId(),
    devices: [],
    awaitingGesture: false,
    pendingHandoffTarget: null,
    lastError: null,
  };
  private listeners = new Set<Listener>();
  private running = false;
  private sseAbort: AbortController | null = null;
  private heartbeatTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private pendingAck = new Map<string, { resolve: (ok: boolean) => void; timer: number }>();
  private safetyUnregister: (() => void) | null = null;

  public getState(): ConnectUiState {
    return this.state;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private emit(patch: Partial<ConnectUiState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) {
      try {
        fn(this.state);
      } catch {
        // Ignore
      }
    }
  }

  public start(): void {
    if (this.running || typeof window === 'undefined') return;
    this.running = true;
    if (!this.safetyUnregister) {
      this.safetyUnregister = registerMusicSafetyCleanup(() => this.stopForSafeMode());
    }
    if (typeof document !== 'undefined' && !this.visibilityBound) {
      this.visibilityBound = true;
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    void this.registerAndConnect();
  }

  private visibilityBound = false;

  private handleVisibilityChange = (): void => {
    if (!this.running) return;
    if (typeof document !== 'undefined' && document.hidden) {
      // Release HTTP/1.1 SSE socket while tab is backgrounded so multi-tab never exhausts 6-socket pool
      if (this.sseAbort) {
        this.sseAbort.abort();
        this.sseAbort = null;
      }
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    } else if (!this.sseAbort) {
      void this.openSseLoop();
    }
  };

  public stop(): void {
    this.running = false;
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, pending] of this.pendingAck) {
      window.clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingAck.clear();
    this.emit({ connected: false, pendingHandoffTarget: null });
  }

  public stopForSafeMode(): void {
    this.stop();
    this.emit({ devices: [], awaitingGesture: false, lastError: null });
  }

  public clearAwaitingGesture(): void {
    this.emit({ awaitingGesture: false });
  }

  private async registerAndConnect(): Promise<void> {
    if (!this.running) return;
    try {
      const res = await fetch('/api/music/devices/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: this.state.selfDeviceId,
          label: getDefaultDeviceLabel(),
          kind: detectDeviceKind(),
        }),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.devices)) {
        this.emit({ devices: data.devices, lastError: null });
      }
      this.startHeartbeatLoop();
      void this.openSseLoop();
    } catch {
      // LAN server unreachable / offline
    }
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = window.setInterval(() => {
      void this.sendHeartbeatNow();
    }, CONNECT_HEARTBEAT_MS);
  }

  public async sendHeartbeatNow(): Promise<void> {
    if (!this.running) return;
    const ps = useMusicPlayerStore.getState();
    try {
      await fetch('/api/music/devices/heartbeat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: this.state.selfDeviceId,
          label: getDefaultDeviceLabel(),
          is_playing: ps.status === 'playing',
          current_title: ps.currentEntry?.title || null,
          current_artist: ps.currentEntry?.artist_display || null,
          position_sec: getPlaybackTimeSec(),
          duration_sec: ps.durationSec,
          volume: ps.volume,
          active_jam_id: ps.activeJamId,
        }),
      });
    } catch {
      // Transient failure
    }
  }

  public async refreshDevices(): Promise<ConnectDeviceInfo[]> {
    try {
      const res = await fetch('/api/music/devices', { credentials: 'same-origin' });
      if (!res.ok) return this.state.devices;
      const data = await res.json();
      const list = Array.isArray(data?.devices) ? data.devices : [];
      this.emit({ devices: list });
      return list;
    } catch {
      return this.state.devices;
    }
  }

  private async openSseLoop(): Promise<void> {
    if (!this.running) return;
    if (this.sseAbort) this.sseAbort.abort();
    const ctrl = new AbortController();
    this.sseAbort = ctrl;

    try {
      const res = await fetch(
        `/api/music/devices/events?device_id=${encodeURIComponent(this.state.selfDeviceId)}`,
        { credentials: 'same-origin', signal: ctrl.signal },
      );
      if (!res.ok || !res.body) {
        this.emit({ connected: false });
        return;
      }
      this.emit({ connected: true });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (this.running) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFrames(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          this.handleSseEvent(frame.event, frame.data);
        }
      }
    } catch {
      // Aborted or network reset
    } finally {
      if (this.sseAbort === ctrl) this.sseAbort = null;
      this.emit({ connected: false });
      if (this.running) {
        this.reconnectTimer = window.setTimeout(() => void this.registerAndConnect(), 5000);
      }
    }
  }

  private handleSseEvent(event: string, data: unknown): void {
    const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    if (event === 'safe_mode_revoke') {
      this.stopForSafeMode();
      return;
    }
    if ((event === 'connected' || event === 'devices_changed') && Array.isArray(obj.devices)) {
      this.emit({ devices: obj.devices as ConnectDeviceInfo[] });
      return;
    }
    if (event === 'handoff' && obj.payload && typeof obj.payload === 'object') {
      this.applyIncomingHandoff(obj.payload as HandoffPayload);
      return;
    }
    if (event === 'remote_command' && typeof obj.command === 'string') {
      this.applyRemoteCommand(
        obj.command,
        obj.value,
        typeof obj.from_device_id === 'string' ? obj.from_device_id : '',
      );
    }
  }

  private applyIncomingHandoff(payload: HandoffPayload): void {
    const ps = useMusicPlayerStore.getState();
    if (!Array.isArray(payload.queue) || payload.queue.length === 0) return;

    ps.setConnectState('local', null, null);
    ps.playEntries(payload.queue, payload.current_index || 0, null, { autoOpenContext: false });
    if (payload.position_sec > 0.5) {
      window.setTimeout(() => useMusicPlayerStore.getState().requestSeek(payload.position_sec), 180);
    }

    // Send ACK immediately back to originating device
    if (payload.from_device_id) {
      void this.sendRemoteCommand(payload.from_device_id, 'handoff_ack', {
        handoff_id: payload.handoff_id,
      });
    }

    // If browser blocks autoplay without user gesture, surface 1-tap play pill
    if (payload.is_playing) {
      window.setTimeout(() => {
        if (useMusicPlayerStore.getState().status !== 'playing') {
          this.emit({ awaitingGesture: true });
        }
      }, 600);
    }
  }

  private applyRemoteCommand(command: string, value: unknown, fromDeviceId: string): void {
    const ps = useMusicPlayerStore.getState();
    switch (command) {
      case 'handoff_ack': {
        const handoffId =
          value && typeof value === 'object'
            ? String((value as Record<string, unknown>).handoff_id || '')
            : '';
        const pending = this.pendingAck.get(handoffId);
        if (pending) {
          window.clearTimeout(pending.timer);
          this.pendingAck.delete(handoffId);
          pending.resolve(true);
        }
        break;
      }
      case 'play':
        ps.setPlaying(true);
        break;
      case 'pause':
        ps.setPlaying(false);
        break;
      case 'next':
        ps.nextTrack(false);
        break;
      case 'previous':
        ps.previousTrack(getPlaybackTimeSec());
        break;
      case 'seek':
        if (typeof value === 'number' && Number.isFinite(value)) ps.requestSeek(value);
        break;
      case 'volume':
        if (typeof value === 'number' && Number.isFinite(value)) ps.setVolume(value);
        break;
      case 'pull_request':
        if (fromDeviceId) {
          void this.handoffToDevice(fromDeviceId);
        }
        break;
    }
  }

  public async handoffToDevice(targetDeviceId: string): Promise<boolean> {
    const ps = useMusicPlayerStore.getState();
    const payload = buildHandoffPayload(this.state.selfDeviceId, ps, getPlaybackTimeSec());
    if (!payload) return false;

    this.emit({ pendingHandoffTarget: targetDeviceId, lastError: null });
    const ackPromise = new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingAck.delete(payload.handoff_id);
        resolve(false);
      }, HANDOFF_ACK_TIMEOUT_MS);
      this.pendingAck.set(payload.handoff_id, { resolve, timer });
    });

    try {
      const res = await fetch(
        `/api/music/devices/${encodeURIComponent(targetDeviceId)}/handoff`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        this.emit({ pendingHandoffTarget: null, lastError: 'handoff_failed' });
        return false;
      }
      const acked = await ackPromise;
      const target = this.state.devices.find((d) => d.device_id === targetDeviceId);
      if (acked) {
        ps.setPlaying(false);
        ps.setConnectState('remote_controlling', targetDeviceId, target?.label || targetDeviceId);
      } else {
        this.emit({ lastError: 'handoff_ack_timeout' });
      }
      this.emit({ pendingHandoffTarget: null });
      return acked;
    } catch {
      this.emit({ pendingHandoffTarget: null, lastError: 'handoff_failed' });
      return false;
    }
  }

  public async sendRemoteCommand(
    targetDeviceId: string,
    command: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'volume' | 'handoff_ack' | 'pull_request',
    value?: unknown,
  ): Promise<boolean> {
    try {
      const res = await fetch(
        `/api/music/devices/${encodeURIComponent(targetDeviceId)}/command`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from_device_id: this.state.selfDeviceId,
            command,
            value,
          }),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }
}

export const musicConnectClient = new MusicConnectClient();
