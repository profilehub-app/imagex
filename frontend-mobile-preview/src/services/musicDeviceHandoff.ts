/**
 * IMAGEX Connect LAN Handoff, Remote Control & Audio Output Service (Phase 12 / U8).
 *
 * - Stable per-browser device_id (`imagex_music_device_id_v1`)
 * - 20s heartbeat (`POST /api/music/devices/heartbeat`) + reactive store push (~250ms debounce)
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
export const REACTIVE_HEARTBEAT_DEBOUNCE_MS = 250;
export const COMMAND_HEARTBEAT_DELAY_MS = 120;
const DEVICE_ID_STORAGE_KEY = 'imagex_music_device_id_v1';

export type RemoteCommandName =
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'shuffle'
  | 'repeat'
  | 'handoff_ack'
  | 'pull_request';

export interface ConnectDeviceInfo {
  device_id: string;
  label: string;
  kind: 'desktop' | 'mobile' | 'tablet' | 'web';
  is_playing: boolean;
  current_title: string | null;
  current_artist: string | null;
  recording_id?: string | null;
  cover_url?: string | null;
  position_sec: number;
  duration_sec: number | null;
  volume: number;
  muted?: boolean;
  shuffle?: boolean;
  repeat?: 'off' | 'all' | 'one';
  active_jam_id: string | null;
  lease_remaining_sec: number;
  server_ts?: number;
  received_at_ms?: number;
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

export function stampDevicesReceivedAt(
  devices: readonly ConnectDeviceInfo[],
  nowMs = Date.now(),
): ConnectDeviceInfo[] {
  return devices.map((d) => ({
    ...d,
    received_at_ms: nowMs,
  }));
}

function sanitizeShareableCoverUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 1000) return null;
  if (cleaned.startsWith('/api/music/')) return cleaned;
  if (/^https:\/\/\S+$/i.test(cleaned)) return cleaned;
  return null;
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
  private debouncedHeartbeatTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private storeUnsubscribe: (() => void) | null = null;
  private pendingAck = new Map<string, { resolve: (ok: boolean) => void; timer: number }>();
  private handoffTimers = new Set<number>();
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

  private scheduleHeartbeat(delayMs: number): void {
    if (!this.running || typeof window === 'undefined') return;
    if (this.debouncedHeartbeatTimer !== null) {
      window.clearTimeout(this.debouncedHeartbeatTimer);
    }
    this.debouncedHeartbeatTimer = window.setTimeout(() => {
      this.debouncedHeartbeatTimer = null;
      void this.sendHeartbeatNow();
    }, delayMs);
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
    if (!this.storeUnsubscribe && typeof useMusicPlayerStore?.subscribe === 'function') {
      this.storeUnsubscribe = useMusicPlayerStore.subscribe((state, prev) => {
        if (!this.running || state.connectMode === 'remote_controlling') return;
        const changed =
          state.currentEntry?.entry_id !== prev.currentEntry?.entry_id ||
          state.status !== prev.status ||
          state.durationSec !== prev.durationSec ||
          state.volume !== prev.volume ||
          state.muted !== prev.muted ||
          state.shuffle !== prev.shuffle ||
          state.repeat !== prev.repeat ||
          state.seekRequestNonce !== prev.seekRequestNonce;
        if (changed) {
          this.scheduleHeartbeat(REACTIVE_HEARTBEAT_DEBOUNCE_MS);
        }
      });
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
    if (this.storeUnsubscribe) {
      this.storeUnsubscribe();
      this.storeUnsubscribe = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.debouncedHeartbeatTimer !== null) {
      window.clearTimeout(this.debouncedHeartbeatTimer);
      this.debouncedHeartbeatTimer = null;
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
    for (const timerId of this.handoffTimers) {
      window.clearTimeout(timerId);
    }
    this.handoffTimers.clear();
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
        this.emit({
          devices: stampDevicesReceivedAt(data.devices as ConnectDeviceInfo[]),
          lastError: null,
        });
      }
      this.startHeartbeatLoop();
      void this.sendHeartbeatNow();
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
    const isRemoteController = ps.connectMode === 'remote_controlling';
    const body = isRemoteController
      ? {
          device_id: this.state.selfDeviceId,
          label: getDefaultDeviceLabel(),
          is_playing: false,
          current_title: null,
          current_artist: null,
          recording_id: null,
          cover_url: null,
          position_sec: 0,
          duration_sec: null,
          volume: ps.volume,
          muted: ps.muted,
          shuffle: ps.shuffle,
          repeat: ps.repeat,
          active_jam_id: ps.activeJamId,
        }
      : {
          device_id: this.state.selfDeviceId,
          label: getDefaultDeviceLabel(),
          is_playing: ps.status === 'playing',
          current_title: ps.currentEntry?.title || null,
          current_artist: ps.currentEntry?.artist_display || null,
          recording_id: ps.currentEntry?.recording_id ?? null,
          cover_url: sanitizeShareableCoverUrl(ps.currentEntry?.art?.path),
          position_sec: getPlaybackTimeSec(),
          duration_sec: ps.durationSec,
          volume: ps.volume,
          muted: ps.muted,
          shuffle: ps.shuffle,
          repeat: ps.repeat,
          active_jam_id: ps.activeJamId,
        };
    try {
      await fetch('/api/music/devices/heartbeat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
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
      const list = Array.isArray(data?.devices)
        ? stampDevicesReceivedAt(data.devices as ConnectDeviceInfo[])
        : [];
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
      this.emit({
        devices: stampDevicesReceivedAt(obj.devices as ConnectDeviceInfo[]),
      });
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
      const seekTimer = window.setTimeout(() => {
        this.handoffTimers.delete(seekTimer);
        if (!this.running) return;
        useMusicPlayerStore.getState().requestSeek(payload.position_sec);
      }, 180);
      this.handoffTimers.add(seekTimer);
    }

    // Send ACK immediately back to originating device
    if (payload.from_device_id) {
      void this.sendRemoteCommand(payload.from_device_id, 'handoff_ack', {
        handoff_id: payload.handoff_id,
      });
    }

    // If browser blocks autoplay without user gesture, surface 1-tap play pill
    if (payload.is_playing) {
      const gestureTimer = window.setTimeout(() => {
        this.handoffTimers.delete(gestureTimer);
        if (!this.running) return;
        if (useMusicPlayerStore.getState().status !== 'playing') {
          this.emit({ awaitingGesture: true });
        }
      }, 600);
      this.handoffTimers.add(gestureTimer);
    }
    this.scheduleHeartbeat(COMMAND_HEARTBEAT_DELAY_MS);
  }

  private applyRemoteCommand(command: string, value: unknown, fromDeviceId: string): void {
    const ps = useMusicPlayerStore.getState();
    let shouldPushState = false;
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
        shouldPushState = true;
        break;
      case 'pause':
        ps.setPlaying(false);
        shouldPushState = true;
        break;
      case 'next':
        ps.nextTrack(false);
        shouldPushState = true;
        break;
      case 'previous':
        ps.previousTrack(getPlaybackTimeSec());
        shouldPushState = true;
        break;
      case 'seek':
        if (typeof value === 'number' && Number.isFinite(value)) {
          ps.requestSeek(value);
          shouldPushState = true;
        }
        break;
      case 'volume':
        if (typeof value === 'number' && Number.isFinite(value)) {
          ps.setVolume(value);
          shouldPushState = true;
        }
        break;
      case 'mute':
        if (typeof value === 'boolean') {
          if (ps.muted !== value) ps.toggleMute();
        } else {
          ps.toggleMute();
        }
        shouldPushState = true;
        break;
      case 'shuffle':
        if (typeof value === 'boolean') {
          if (ps.shuffle !== value) ps.toggleShuffle();
        } else {
          ps.toggleShuffle();
        }
        shouldPushState = true;
        break;
      case 'repeat':
        if (value === 'off' || value === 'all' || value === 'one') {
          useMusicPlayerStore.setState({ repeat: value });
        } else {
          ps.cycleRepeat();
        }
        shouldPushState = true;
        break;
      case 'pull_request':
        if (fromDeviceId) {
          void this.handoffToDevice(fromDeviceId);
        }
        break;
    }
    if (shouldPushState) {
      this.scheduleHeartbeat(COMMAND_HEARTBEAT_DELAY_MS);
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
        void this.sendHeartbeatNow();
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
    command: RemoteCommandName,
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
