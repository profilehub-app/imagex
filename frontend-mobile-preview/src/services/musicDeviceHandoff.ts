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
  sse_connected?: boolean;
  active_subscribers?: number;
  lease_remaining_sec: number;
  server_ts?: number;
  received_at_ms?: number;
}

export type HandoffAckStage = 'received' | 'awaiting_gesture' | 'playing' | 'ready';

export type HandoffErrorCode =
  | 'handoff_local_sse_disconnected'
  | 'handoff_target_not_listening'
  | 'handoff_ack_timeout'
  | 'handoff_playback_not_started'
  | 'handoff_failed';

export interface AwaitingRemoteGestureTarget {
  deviceId: string;
  label: string;
  handoffId: string;
}

export interface HandoffDiagnostics {
  handoffId: string;
  targetDeviceId: string;
  deliveredSubscribers: number | null;
  ackReceived: boolean;
  ackStage: HandoffAckStage | null;
  reason: string;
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
  awaitingRemoteGestureTarget: AwaitingRemoteGestureTarget | null;
  lastError: HandoffErrorCode | string | null;
  lastHandoffDiagnostics: HandoffDiagnostics | null;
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

interface PendingAckEntry {
  resolve: (result: {
    outcome: 'playing' | 'ready' | 'awaiting_gesture' | 'timeout';
    receivedAck: boolean;
  }) => void;
  timer: number;
  receivedAck: boolean;
}

interface PendingIncomingHandoff {
  handoffId: string;
  fromDeviceId: string;
  awaitingGestureSent: boolean;
}

export class MusicConnectClient {
  private state: ConnectUiState = {
    connected: false,
    selfDeviceId: getOrCreateMusicDeviceId(),
    devices: [],
    awaitingGesture: false,
    pendingHandoffTarget: null,
    awaitingRemoteGestureTarget: null,
    lastError: null,
    lastHandoffDiagnostics: null,
  };
  private listeners = new Set<Listener>();
  private running = false;
  private sseAbort: AbortController | null = null;
  private heartbeatTimer: number | null = null;
  private debouncedHeartbeatTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private storeUnsubscribe: (() => void) | null = null;
  private pendingAck = new Map<string, PendingAckEntry>();
  private awaitingGestureHandoff: AwaitingRemoteGestureTarget | null = null;
  private pendingIncomingHandoff: PendingIncomingHandoff | null = null;
  private handoffTimers = new Set<number>();
  private safetyUnregister: (() => void) | null = null;
  private visibilityBound = false;
  private autoplayBound = false;
  private registerPromise: Promise<void> | null = null;
  private lastReRegisterAt = 0;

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
    if (
      typeof document !== 'undefined' &&
      document.hidden &&
      useMusicPlayerStore.getState().status !== 'playing'
    ) {
      return;
    }
    if (this.debouncedHeartbeatTimer !== null) {
      window.clearTimeout(this.debouncedHeartbeatTimer);
    }
    this.debouncedHeartbeatTimer = window.setTimeout(() => {
      this.debouncedHeartbeatTimer = null;
      void this.sendHeartbeatNow();
    }, delayMs);
  }

  private handleAutoplayBlockedEvent = (): void => {
    this.notifyAutoplayBlocked();
  };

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
    if (!this.autoplayBound && typeof window.addEventListener === 'function') {
      this.autoplayBound = true;
      window.addEventListener('imagex:music-autoplay-blocked', this.handleAutoplayBlockedEvent);
    }
    if (!this.storeUnsubscribe && typeof useMusicPlayerStore?.subscribe === 'function') {
      this.storeUnsubscribe = useMusicPlayerStore.subscribe((state, prev) => {
        if (!this.running) return;
        if (state.status !== prev.status) {
          this.checkPendingIncomingHandoff(state.status);
        }
        if (state.connectMode === 'remote_controlling') return;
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

  private handleVisibilityChange = (): void => {
    if (!this.running) return;
    if (typeof document !== 'undefined' && document.hidden) {
      // Release HTTP/1.1 SSE socket while tab is backgrounded so multi-tab never exhausts 6-socket pool
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.sseAbort) {
        const prev = this.sseAbort;
        this.sseAbort = null;
        prev.abort();
        this.emit({ connected: false });
      }
      if (useMusicPlayerStore.getState().status !== 'playing') {
        if (this.heartbeatTimer !== null) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.debouncedHeartbeatTimer !== null) {
          window.clearTimeout(this.debouncedHeartbeatTimer);
          this.debouncedHeartbeatTimer = null;
        }
      }
    } else {
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (!this.sseAbort) {
        void this.registerAndConnect();
      }
    }
  };

  public stop(): void {
    this.running = false;
    if (this.storeUnsubscribe) {
      this.storeUnsubscribe();
      this.storeUnsubscribe = null;
    }
    if (this.autoplayBound && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('imagex:music-autoplay-blocked', this.handleAutoplayBlockedEvent);
      this.autoplayBound = false;
    }
    if (this.sseAbort) {
      const prev = this.sseAbort;
      this.sseAbort = null;
      prev.abort();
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
      pending.resolve({ outcome: 'timeout', receivedAck: pending.receivedAck });
    }
    this.pendingAck.clear();
    this.awaitingGestureHandoff = null;
    this.pendingIncomingHandoff = null;
    for (const timerId of this.handoffTimers) {
      window.clearTimeout(timerId);
    }
    this.handoffTimers.clear();
    this.emit({
      connected: false,
      pendingHandoffTarget: null,
      awaitingRemoteGestureTarget: null,
    });
  }

  public stopForSafeMode(): void {
    this.stop();
    this.emit({
      devices: [],
      awaitingGesture: false,
      awaitingRemoteGestureTarget: null,
      lastError: null,
      lastHandoffDiagnostics: null,
    });
  }

  public clearAwaitingGesture(): void {
    this.emit({ awaitingGesture: false });
  }

  public cancelAwaitingRemoteGesture(): void {
    this.awaitingGestureHandoff = null;
    this.emit({ awaitingRemoteGestureTarget: null });
  }

  public notifyAutoplayBlocked(): void {
    const pending = this.pendingIncomingHandoff;
    if (!pending || pending.awaitingGestureSent) return;
    pending.awaitingGestureSent = true;
    this.emit({ awaitingGesture: true });
    if (pending.fromDeviceId) {
      void this.sendRemoteCommand(pending.fromDeviceId, 'handoff_ack', {
        handoff_id: pending.handoffId,
        stage: 'awaiting_gesture',
      });
    }
  }

  public checkPendingIncomingHandoff(status: string): void {
    const pending = this.pendingIncomingHandoff;
    if (!pending) return;
    if (status === 'playing') {
      this.pendingIncomingHandoff = null;
      if (this.state.awaitingGesture) {
        this.emit({ awaitingGesture: false });
      }
      if (pending.fromDeviceId) {
        void this.sendRemoteCommand(pending.fromDeviceId, 'handoff_ack', {
          handoff_id: pending.handoffId,
          stage: 'playing',
        });
      }
      this.scheduleHeartbeat(COMMAND_HEARTBEAT_DELAY_MS);
    } else if (status === 'paused' && !pending.awaitingGestureSent) {
      this.notifyAutoplayBlocked();
    }
  }

  private scheduleReconnect(delayMs = 5000): void {
    if (!this.running || typeof window === 'undefined') return;
    if (
      typeof document !== 'undefined' &&
      document.hidden &&
      useMusicPlayerStore.getState().status !== 'playing'
    ) {
      return;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running) return;
      if (
        typeof document !== 'undefined' &&
        document.hidden &&
        useMusicPlayerStore.getState().status !== 'playing'
      ) {
        return;
      }
      void this.registerAndConnect();
    }, delayMs);
  }

  private async registerAndConnect(): Promise<void> {
    if (!this.running) return;
    if (this.registerPromise) {
      return this.registerPromise;
    }
    const run = (async () => {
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
        if (!res.ok) {
          if (res.status === 403) {
            this.stopForSafeMode();
            return;
          }
          this.scheduleReconnect(5000);
          return;
        }
        const data = await res.json();
        if (!this.running) return;
        if (Array.isArray(data?.devices)) {
          this.emit({
            devices: stampDevicesReceivedAt(data.devices as ConnectDeviceInfo[]),
            lastError: null,
          });
        }
        this.startHeartbeatLoop();
        void this.sendHeartbeatNow({ allowReRegister: false });
        void this.openSseLoop();
      } catch {
        // LAN server unreachable / offline
        this.scheduleReconnect(5000);
      }
    })();
    this.registerPromise = run;
    try {
      await run;
    } finally {
      if (this.registerPromise === run) {
        this.registerPromise = null;
      }
    }
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = window.setInterval(() => {
      void this.sendHeartbeatNow();
    }, CONNECT_HEARTBEAT_MS);
  }

  public async sendHeartbeatNow(opts?: { allowReRegister?: boolean }): Promise<void> {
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
          cover_url: sanitizeShareableCoverUrl(ps.currentEntry?.art?.path) ??
            (ps.currentEntry?.album_art?.path.startsWith('/api/music/')
              ? sanitizeShareableCoverUrl(ps.currentEntry.album_art.path)
              : null),
          position_sec: getPlaybackTimeSec(),
          duration_sec: ps.durationSec,
          volume: ps.volume,
          muted: ps.muted,
          shuffle: ps.shuffle,
          repeat: ps.repeat,
          active_jam_id: ps.activeJamId,
        };
    try {
      const res = await fetch('/api/music/devices/heartbeat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res || typeof res.status !== 'number') return;
      if (res.status === 403) {
        this.stopForSafeMode();
        return;
      }
      if (res.status === 404 && opts?.allowReRegister !== false && this.running) {
        const isHiddenPaused =
          typeof document !== 'undefined' &&
          document.hidden &&
          useMusicPlayerStore.getState().status !== 'playing';
        if (isHiddenPaused) {
          if (this.heartbeatTimer !== null) {
            window.clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }
          return;
        }
        const nowMs = Date.now();
        if (nowMs - this.lastReRegisterAt < 10_000) return;
        this.lastReRegisterAt = nowMs;
        const regRes = await fetch('/api/music/devices/register', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            device_id: this.state.selfDeviceId,
            label: getDefaultDeviceLabel(),
            kind: detectDeviceKind(),
          }),
        });
        if (!regRes.ok) {
          if (regRes.status === 403) {
            this.stopForSafeMode();
          }
          return;
        }
        const regData = await regRes.json().catch(() => null);
        if (!this.running) return;
        if (Array.isArray(regData?.devices)) {
          this.emit({
            devices: stampDevicesReceivedAt(regData.devices as ConnectDeviceInfo[]),
            lastError: null,
          });
        }
        if (!this.sseAbort && (typeof document === 'undefined' || !document.hidden)) {
          void this.openSseLoop();
        }
        await this.sendHeartbeatNow({ allowReRegister: false });
      }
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
    if (typeof document !== 'undefined' && document.hidden) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sseAbort) {
      const prev = this.sseAbort;
      this.sseAbort = null;
      prev.abort();
    }
    const ctrl = new AbortController();
    this.sseAbort = ctrl;

    try {
      const res = await fetch(
        `/api/music/devices/events?device_id=${encodeURIComponent(this.state.selfDeviceId)}`,
        { credentials: 'same-origin', signal: ctrl.signal },
      );
      if (this.sseAbort !== ctrl) return;
      if (!res.ok || !res.body) {
        this.emit({ connected: false });
        return;
      }
      this.emit({ connected: true });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (this.running && this.sseAbort === ctrl) {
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
      if (this.sseAbort === ctrl) {
        this.sseAbort = null;
        this.emit({ connected: false });
        const isVisible = typeof document === 'undefined' || !document.hidden;
        const isBrowserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (this.running && isVisible && isBrowserOnline) {
          if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            void this.registerAndConnect();
          }, 5000);
        }
      }
    }
  }

  public handleSseEvent(event: string, data: unknown): void {
    const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    if (event === 'safe_mode_revoke') {
      this.stopForSafeMode();
      return;
    }
    if (event === 'library_changed') {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        const evt =
          typeof CustomEvent === 'function'
            ? new CustomEvent('imagex:music-library-changed', { detail: obj })
            : ({ type: 'imagex:music-library-changed', detail: obj } as unknown as Event);
        window.dispatchEvent(evt);
      }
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

    this.pendingIncomingHandoff = null;
    if (this.state.awaitingGesture) {
      this.emit({ awaitingGesture: false });
    }

    // Confirm receipt immediately so sender can distinguish delivery vs. playback start
    if (payload.from_device_id) {
      void this.sendRemoteCommand(payload.from_device_id, 'handoff_ack', {
        handoff_id: payload.handoff_id,
        stage: 'received',
      });
    }

    useMusicPlayerStore.setState({
      shuffle: Boolean(payload.shuffle),
      repeat: payload.repeat === 'all' || payload.repeat === 'one' ? payload.repeat : 'off',
    });

    ps.setConnectState('local', null, null);
    ps.playEntries(payload.queue, payload.current_index || 0, null, { autoOpenContext: false });

    if (payload.position_sec > 0.5 && typeof window !== 'undefined') {
      const seekTimer = window.setTimeout(() => {
        this.handoffTimers.delete(seekTimer);
        if (!this.running) return;
        useMusicPlayerStore.getState().requestSeek(payload.position_sec);
      }, 180);
      this.handoffTimers.add(seekTimer);
    }

    if (!payload.is_playing) {
      useMusicPlayerStore.getState().setPlaying(false);
      if (payload.from_device_id) {
        void this.sendRemoteCommand(payload.from_device_id, 'handoff_ack', {
          handoff_id: payload.handoff_id,
          stage: 'ready',
        });
      }
      this.scheduleHeartbeat(COMMAND_HEARTBEAT_DELAY_MS);
      return;
    }

    // Only send `stage: 'playing'` when `<audio>` actually reaches `status === 'playing'`.
    // If Safari blocks autoplay (NotAllowedError / paused), send `stage: 'awaiting_gesture'`
    // so the sender preserves playback until the user taps Play here.
    this.pendingIncomingHandoff = {
      handoffId: payload.handoff_id,
      fromDeviceId: payload.from_device_id,
      awaitingGestureSent: false,
    };
    this.checkPendingIncomingHandoff(useMusicPlayerStore.getState().status);
    this.scheduleHeartbeat(COMMAND_HEARTBEAT_DELAY_MS);
  }

  private completeHandoffSwitchToRemote(
    targetDeviceId: string,
    targetLabel: string,
    handoffId: string,
    stage: 'playing' | 'ready',
    reason: string,
  ): void {
    const ps = useMusicPlayerStore.getState();
    ps.setPlaying(false);
    ps.setConnectState('remote_controlling', targetDeviceId, targetLabel);
    this.awaitingGestureHandoff = null;
    this.emit({
      pendingHandoffTarget: null,
      awaitingRemoteGestureTarget: null,
      lastError: null,
      lastHandoffDiagnostics: {
        handoffId,
        targetDeviceId,
        deliveredSubscribers: this.state.lastHandoffDiagnostics?.handoffId === handoffId
          ? this.state.lastHandoffDiagnostics.deliveredSubscribers
          : null,
        ackReceived: true,
        ackStage: stage,
        reason,
      },
    });
    void this.sendHeartbeatNow();
  }

  private applyRemoteCommand(command: string, value: unknown, fromDeviceId: string): void {
    const ps = useMusicPlayerStore.getState();
    let shouldPushState = false;
    switch (command) {
      case 'handoff_ack': {
        const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const handoffId = String(obj.handoff_id || '');
        const rawStage = obj.stage;
        const stage: HandoffAckStage =
          rawStage === 'received' ||
          rawStage === 'awaiting_gesture' ||
          rawStage === 'playing' ||
          rawStage === 'ready'
            ? rawStage
            : 'playing';

        const pending = this.pendingAck.get(handoffId);
        if (pending) {
          if (stage === 'received') {
            pending.receivedAck = true;
            if (this.state.lastHandoffDiagnostics?.handoffId === handoffId) {
              this.emit({
                lastHandoffDiagnostics: {
                  ...this.state.lastHandoffDiagnostics,
                  ackReceived: true,
                  ackStage: 'received',
                  reason: 'target_received_waiting_playback',
                },
              });
            }
          } else {
            window.clearTimeout(pending.timer);
            this.pendingAck.delete(handoffId);
            pending.resolve({ outcome: stage, receivedAck: true });
          }
          break;
        }

        if (
          this.awaitingGestureHandoff &&
          this.awaitingGestureHandoff.handoffId === handoffId &&
          (stage === 'playing' || stage === 'ready')
        ) {
          const { deviceId, label } = this.awaitingGestureHandoff;
          this.completeHandoffSwitchToRemote(
            deviceId,
            label,
            handoffId,
            stage,
            'confirmed_after_gesture',
          );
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
      case 'previous': {
        const pos = typeof value === 'number' && Number.isFinite(value) ? value : getPlaybackTimeSec();
        ps.previousTrack(pos);
        shouldPushState = true;
        break;
      }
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

    this.awaitingGestureHandoff = null;

    if (!this.state.connected) {
      this.emit({
        pendingHandoffTarget: null,
        awaitingRemoteGestureTarget: null,
        lastError: 'handoff_local_sse_disconnected',
        lastHandoffDiagnostics: {
          handoffId: payload.handoff_id,
          targetDeviceId,
          deliveredSubscribers: null,
          ackReceived: false,
          ackStage: null,
          reason: 'local_sse_disconnected',
        },
      });
      if (this.running && !this.sseAbort) {
        void this.openSseLoop();
      }
      return false;
    }

    this.emit({
      pendingHandoffTarget: targetDeviceId,
      awaitingRemoteGestureTarget: null,
      lastError: null,
      lastHandoffDiagnostics: {
        handoffId: payload.handoff_id,
        targetDeviceId,
        deliveredSubscribers: null,
        ackReceived: false,
        ackStage: null,
        reason: 'sending',
      },
    });

    const pendingRef: { current?: PendingAckEntry } = {};
    const ackPromise = new Promise<{
      outcome: 'playing' | 'ready' | 'awaiting_gesture' | 'timeout';
      receivedAck: boolean;
    }>((resolve) => {
      const entry: PendingAckEntry = {
        resolve,
        receivedAck: false,
        timer: window.setTimeout(() => {
          this.pendingAck.delete(payload.handoff_id);
          resolve({ outcome: 'timeout', receivedAck: entry.receivedAck });
        }, HANDOFF_ACK_TIMEOUT_MS),
      };
      pendingRef.current = entry;
      this.pendingAck.set(payload.handoff_id, entry);
    });

    const cancelPendingAck = () => {
      if (pendingRef.current) {
        window.clearTimeout(pendingRef.current.timer);
      }
      this.pendingAck.delete(payload.handoff_id);
    };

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
        cancelPendingAck();
        this.emit({
          pendingHandoffTarget: null,
          lastError: 'handoff_failed',
          lastHandoffDiagnostics: {
            handoffId: payload.handoff_id,
            targetDeviceId,
            deliveredSubscribers: null,
            ackReceived: false,
            ackStage: null,
            reason: `http_${res.status}`,
          },
        });
        return false;
      }

      const body = await res.json().catch(() => null);
      const deliveredSubscribers =
        body && typeof body.delivered_subscribers === 'number'
          ? body.delivered_subscribers
          : null;

      if (deliveredSubscribers !== null && deliveredSubscribers <= 0) {
        cancelPendingAck();
        this.emit({
          pendingHandoffTarget: null,
          lastError: 'handoff_target_not_listening',
          lastHandoffDiagnostics: {
            handoffId: payload.handoff_id,
            targetDeviceId,
            deliveredSubscribers: 0,
            ackReceived: false,
            ackStage: null,
            reason: 'target_no_sse_subscriber',
          },
        });
        return false;
      }

      this.emit({
        lastHandoffDiagnostics: {
          handoffId: payload.handoff_id,
          targetDeviceId,
          deliveredSubscribers,
          ackReceived: pendingRef.current?.receivedAck ?? false,
          ackStage: pendingRef.current?.receivedAck ? 'received' : null,
          reason: 'delivered_waiting_ack',
        },
      });

      const result = await ackPromise;
      const target = this.state.devices.find((d) => d.device_id === targetDeviceId);
      const targetLabel = target?.label || targetDeviceId;

      if (result.outcome === 'playing' || result.outcome === 'ready') {
        this.completeHandoffSwitchToRemote(
          targetDeviceId,
          targetLabel,
          payload.handoff_id,
          result.outcome,
          'confirmed',
        );
        return true;
      }

      if (result.outcome === 'awaiting_gesture') {
        // Preserve local playback until the user taps Play on the target device
        const waiting: AwaitingRemoteGestureTarget = {
          deviceId: targetDeviceId,
          label: targetLabel,
          handoffId: payload.handoff_id,
        };
        this.awaitingGestureHandoff = waiting;
        this.emit({
          pendingHandoffTarget: null,
          awaitingRemoteGestureTarget: waiting,
          lastError: null,
          lastHandoffDiagnostics: {
            handoffId: payload.handoff_id,
            targetDeviceId,
            deliveredSubscribers,
            ackReceived: true,
            ackStage: 'awaiting_gesture',
            reason: 'awaiting_target_gesture',
          },
        });
        return false;
      }

      const errorCode: HandoffErrorCode = result.receivedAck
        ? 'handoff_playback_not_started'
        : 'handoff_ack_timeout';
      this.emit({
        pendingHandoffTarget: null,
        lastError: errorCode,
        lastHandoffDiagnostics: {
          handoffId: payload.handoff_id,
          targetDeviceId,
          deliveredSubscribers,
          ackReceived: result.receivedAck,
          ackStage: result.receivedAck ? 'received' : null,
          reason: result.receivedAck
            ? 'playback_not_started_within_5s'
            : 'ack_not_returned_within_5s',
        },
      });
      return false;
    } catch {
      cancelPendingAck();
      this.emit({
        pendingHandoffTarget: null,
        lastError: 'handoff_failed',
        lastHandoffDiagnostics: {
          handoffId: payload.handoff_id,
          targetDeviceId,
          deliveredSubscribers: null,
          ackReceived: false,
          ackStage: null,
          reason: 'network_error',
        },
      });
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
