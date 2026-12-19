/**
 * Unified Music Transport Controller (Local + IMAGEX Connect Remote Control).
 *
 * Centralizes all playback transport & volume actions so every UI surface
 * (PlayerBar, Keyboard Shortcuts, NowPlaying, PopoutMiniPlayer, DriveMode)
 * routes commands cleanly:
 * - When `connectMode === 'remote_controlling'` and `remoteDeviceId` is set:
 *   NEVER mutates local playback state; dispatches remote commands to the target device
 *   (with light ~150ms throttling for continuous seek/volume drags).
 * - Otherwise: delegates directly to `useMusicPlayerStore`.
 */

import { useMusicPlayerStore, type MusicPlayerStore } from '../store/useMusicPlayerStore';
import {
  musicConnectClient,
  type ConnectDeviceInfo,
  type ConnectUiState,
  type RemoteCommandName,
} from './musicDeviceHandoff';
import { getPlaybackTimeSec } from '../components/music/player/MusicAudioEngine';

export const REMOTE_SLIDER_THROTTLE_MS = 150;

export function getRemoteControlledDevice(
  connectUi: Pick<ConnectUiState, 'devices'>,
  remoteDeviceId: string | null | undefined,
): ConnectDeviceInfo | null {
  if (!remoteDeviceId || !Array.isArray(connectUi?.devices)) return null;
  return connectUi.devices.find((d) => d.device_id === remoteDeviceId) || null;
}

export function resolveRemoteProgressSec(
  device: ConnectDeviceInfo | null | undefined,
  nowMs = Date.now(),
): number {
  if (!device) return 0;
  const basePos =
    typeof device.position_sec === 'number' && Number.isFinite(device.position_sec)
      ? Math.max(0, device.position_sec)
      : 0;
  let current = basePos;
  if (
    device.is_playing &&
    typeof device.received_at_ms === 'number' &&
    Number.isFinite(device.received_at_ms)
  ) {
    const elapsedSec = Math.max(0, (nowMs - device.received_at_ms) / 1000);
    current = basePos + elapsedSec;
  }
  if (
    typeof device.duration_sec === 'number' &&
    Number.isFinite(device.duration_sec) &&
    device.duration_sec >= 0
  ) {
    return Math.max(0, Math.min(device.duration_sec, current));
  }
  return Math.max(0, current);
}

interface ThrottleSlot {
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  pending: { targetId: string; value: number } | null;
}

export interface MusicTransportDeps {
  getPlayerState: () => MusicPlayerStore;
  getConnectState: () => ConnectUiState;
  sendRemoteCommand: (
    targetDeviceId: string,
    command: RemoteCommandName,
    value?: unknown,
  ) => Promise<boolean>;
  getLocalPlaybackTimeSec: () => number;
  now: () => number;
  throttleMs: number;
}

export function createMusicTransportController(overrides?: Partial<MusicTransportDeps>) {
  const deps: MusicTransportDeps = {
    getPlayerState: () => useMusicPlayerStore.getState(),
    getConnectState: () => musicConnectClient.getState(),
    sendRemoteCommand: (targetId, command, value) =>
      musicConnectClient.sendRemoteCommand(targetId, command, value),
    getLocalPlaybackTimeSec: () => getPlaybackTimeSec(),
    now: () => Date.now(),
    throttleMs: REMOTE_SLIDER_THROTTLE_MS,
    ...overrides,
  };

  const seekSlot: ThrottleSlot = { lastSentAt: 0, timer: null, pending: null };
  const volumeSlot: ThrottleSlot = { lastSentAt: 0, timer: null, pending: null };

  const dispatchThrottled = (
    slot: ThrottleSlot,
    command: 'seek' | 'volume',
    targetId: string,
    value: number,
  ) => {
    const now = deps.now();
    const elapsed = now - slot.lastSentAt;
    if (elapsed >= deps.throttleMs || slot.lastSentAt === 0) {
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.pending = null;
      slot.lastSentAt = now;
      void deps.sendRemoteCommand(targetId, command, value);
      return;
    }

    slot.pending = { targetId, value };
    if (slot.timer === null) {
      const waitMs = Math.max(0, deps.throttleMs - elapsed);
      slot.timer = setTimeout(() => {
        slot.timer = null;
        const latest = slot.pending;
        slot.pending = null;
        if (!latest) return;
        const active = getRemoteTarget();
        if (!active || active.targetId !== latest.targetId) return;
        slot.lastSentAt = deps.now();
        void deps.sendRemoteCommand(latest.targetId, command, latest.value);
      }, waitMs);
    }
  };

  const getRemoteTarget = (): { targetId: string; device: ConnectDeviceInfo | null } | null => {
    const ps = deps.getPlayerState();
    if (ps.connectMode !== 'remote_controlling' || !ps.remoteDeviceId) return null;
    const device = getRemoteControlledDevice(deps.getConnectState(), ps.remoteDeviceId);
    return { targetId: ps.remoteDeviceId, device };
  };

  return {
    togglePlay(): void {
      const remote = getRemoteTarget();
      if (remote) {
        const nextCmd = remote.device?.is_playing ? 'pause' : 'play';
        void deps.sendRemoteCommand(remote.targetId, nextCmd);
        return;
      }
      const ps = deps.getPlayerState();
      if (!ps.currentEntry) return;
      ps.setPlaying(ps.status !== 'playing' && ps.status !== 'resolving' && ps.status !== 'buffering');
    },

    play(): void {
      const remote = getRemoteTarget();
      if (remote) {
        void deps.sendRemoteCommand(remote.targetId, 'play');
        return;
      }
      const ps = deps.getPlayerState();
      if (!ps.currentEntry) return;
      ps.setPlaying(true);
    },

    pause(): void {
      const remote = getRemoteTarget();
      if (remote) {
        void deps.sendRemoteCommand(remote.targetId, 'pause');
        return;
      }
      const ps = deps.getPlayerState();
      if (!ps.currentEntry) return;
      ps.setPlaying(false);
    },

    next(): void {
      const remote = getRemoteTarget();
      if (remote) {
        void deps.sendRemoteCommand(remote.targetId, 'next');
        return;
      }
      deps.getPlayerState().nextTrack(false);
    },

    previous(currentLocalTimeSec?: number): void {
      const remote = getRemoteTarget();
      if (remote) {
        const forcePrev = currentLocalTimeSec === 0 ? 0 : undefined;
        void deps.sendRemoteCommand(remote.targetId, 'previous', forcePrev);
        return;
      }
      const pos =
        typeof currentLocalTimeSec === 'number' && Number.isFinite(currentLocalTimeSec)
          ? currentLocalTimeSec
          : deps.getLocalPlaybackTimeSec();
      deps.getPlayerState().previousTrack(pos);
    },

    seek(sec: number): void {
      const targetSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
      const remote = getRemoteTarget();
      if (remote) {
        const clamped =
          typeof remote.device?.duration_sec === 'number' && remote.device.duration_sec >= 0
            ? Math.min(remote.device.duration_sec, targetSec)
            : targetSec;
        dispatchThrottled(seekSlot, 'seek', remote.targetId, clamped);
        return;
      }
      deps.getPlayerState().requestSeek(targetSec);
    },

    seekDelta(deltaSec: number): void {
      const remote = getRemoteTarget();
      if (remote) {
        const cur = resolveRemoteProgressSec(remote.device, deps.now());
        const maxDur =
          typeof remote.device?.duration_sec === 'number' && remote.device.duration_sec > 0
            ? remote.device.duration_sec
            : Math.max(cur + Math.max(0, deltaSec), 0);
        const next = Math.max(0, Math.min(maxDur, cur + deltaSec));
        dispatchThrottled(seekSlot, 'seek', remote.targetId, next);
        return;
      }
      const ps = deps.getPlayerState();
      if (!ps.currentEntry) return;
      const cur = deps.getLocalPlaybackTimeSec();
      const next = Math.max(0, Math.min(ps.durationSec || 99999, cur + deltaSec));
      ps.requestSeek(next);
    },

    setVolume(vol: number): void {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.9));
      const remote = getRemoteTarget();
      if (remote) {
        dispatchThrottled(volumeSlot, 'volume', remote.targetId, clamped);
        return;
      }
      deps.getPlayerState().setVolume(clamped);
    },

    volumeDelta(delta: number): void {
      const remote = getRemoteTarget();
      if (remote) {
        const base =
          typeof remote.device?.volume === 'number' && Number.isFinite(remote.device.volume)
            ? remote.device.volume
            : 0.9;
        const clamped = Math.max(0, Math.min(1, base + delta));
        dispatchThrottled(volumeSlot, 'volume', remote.targetId, clamped);
        return;
      }
      const ps = deps.getPlayerState();
      ps.setVolume(Math.max(0, Math.min(1, ps.volume + delta)));
    },

    toggleMute(): void {
      const remote = getRemoteTarget();
      if (remote) {
        const nextMuted =
          typeof remote.device?.muted === 'boolean' ? !remote.device.muted : undefined;
        void deps.sendRemoteCommand(remote.targetId, 'mute', nextMuted);
        return;
      }
      deps.getPlayerState().toggleMute();
    },

    toggleShuffle(): void {
      const remote = getRemoteTarget();
      if (remote) {
        const nextShuffle =
          typeof remote.device?.shuffle === 'boolean' ? !remote.device.shuffle : undefined;
        void deps.sendRemoteCommand(remote.targetId, 'shuffle', nextShuffle);
        return;
      }
      deps.getPlayerState().toggleShuffle();
    },

    cycleRepeat(): void {
      const remote = getRemoteTarget();
      if (remote) {
        const cur = remote.device?.repeat;
        const nextRepeat =
          cur === 'off' ? 'all' : cur === 'all' ? 'one' : cur === 'one' ? 'off' : undefined;
        void deps.sendRemoteCommand(remote.targetId, 'repeat', nextRepeat);
        return;
      }
      deps.getPlayerState().cycleRepeat();
    },
  };
}

export const musicTransport = createMusicTransportController();
