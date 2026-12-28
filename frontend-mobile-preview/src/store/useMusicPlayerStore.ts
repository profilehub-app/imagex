/**
 * Dedicated 3-Layer Music Player Store (Phase 8 / U4 — Plan 3 §4.1 & §10.1).
 *
 * - Layer 1 (`userQueue`): "Up Next" — absolute priority, immune to Shuffle, clearable with Undo
 * - Layer 2 (`contextQueue` + `contextBaseOrder`): "Next from: [Origin]" — independently shuffleable
 * - Layer 3 (`autoplayQueue`): populated by R1 when `autoplayEnabled === true` and L1+L2 <= 2
 * - Rehydrates `last_player_session` from IDB ALWAYS paused (`status: 'paused'`) — never autoplays
 * - Completely isolated from video/Timeline player stores (`usePersistentPlayerStore` / `useMiniPlayerStore`)
 */

import { create } from 'zustand';
import type {
  LastPlayerSessionRecord,
  MusicConnectMode,
  MusicPlayerStoreState,
  MusicQueueContextSource,
  MusicQueueEntry,
  MusicTransportStatus,
} from '../types/musicHub';
import type { AudioTelemetry } from '../types/musicLab';
import {
  clearLastPlayerSession,
  getLastPlayerSession,
  saveLastPlayerSession,
} from '../services/musicOfflineDb';
import { useMusicPreferencesStore } from './useMusicPreferencesStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from './useContentSafetyStore';
import { patchQueueEntryForOfflineReplacement } from '../services/musicPlaybackIdentity';
import { MAX_RECONNECT_ATTEMPTS } from '../services/musicPlaybackResilience';

export interface YouTubeEmbedFallbackState {
  entryId: string;
  videoId: string;
  reason: 'stream_bot_check';
}

export interface YouTubeEmbedFailureState {
  entryId: string;
  videoId: string;
  code: number | 'load_failed';
  at: number;
}

const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const RESET_VIDEO_AND_FALLBACK = {
  playbackMode: 'music' as const,
  videoError: null as string | null,
  youtubeEmbedFallback: null as YouTubeEmbedFallbackState | null,
  youtubeEmbedFailure: null as YouTubeEmbedFailureState | null,
};

export function resolveEligibleYouTubeFallbackVideoId(
  entry: MusicQueueEntry | null,
  ctx: {
    httpStatus: number;
    streamError: string | null;
    isOffline: boolean;
    connectMode: MusicConnectMode;
    safeModeLocked: boolean;
    playbackSource: 'offline_blob' | 'remote_stream' | null;
  },
): string | null {
  // Strict double proof — ZERO false triggers
  if (ctx.httpStatus !== 503 || ctx.streamError !== 'stream_bot_check') return null;
  if (!entry || entry.kind !== 'song') return null;
  if (ctx.isOffline || ctx.playbackSource === 'offline_blob') return null;
  if (ctx.connectMode === 'remote_controlling' || ctx.safeModeLocked) return null;
  const candidate = entry.catalogOccurrence
    ? (entry.catalogOccurrence.audio?.provider === 'youtube_music' ? entry.catalogOccurrence.audio.id?.trim() : '') || ''
    : (entry.video_id?.trim() ||
      (entry.ref?.provider === 'youtube_music' ? entry.ref.id?.trim() : '') ||
      '');
  return YT_VIDEO_ID_RE.test(candidate) ? candidate : null;
}

function genEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `qe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

let persistenceEpoch = 0;
useMusicPreferencesStore.subscribe?.((state, previous) => {
  if (state.privateSessionUntil !== previous.privateSessionUntil) persistenceEpoch++;
});

export function withFreshEntryId(entry: Omit<MusicQueueEntry, 'entry_id'> & { entry_id?: string }): MusicQueueEntry {
  return {
    ...entry,
    entry_id: entry.entry_id || genEntryId(),
  };
}

function fisherYatesShuffle<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

type QueueComparison = (a: MusicQueueEntry, b: MusicQueueEntry) => number;

function bySourcePosition(a: MusicQueueEntry, b: MusicQueueEntry): number {
  return a.catalogOccurrence && b.catalogOccurrence
    ? a.catalogOccurrence.position - b.catalogOccurrence.position : 0;
}

function editableStart(queue: MusicQueueEntry[], frozen?: ReadonlySet<string>) {
  if (!frozen?.size) return 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (frozen.has(queue[i].entry_id)) return i + 1;
  }
  return 0;
}

export interface MusicPlayerStore extends MusicPlayerStoreState {
  sessionPersistenceFailed: boolean;
  progressiveContext: {
    id: string; seen: string[]; state: 'loading' | 'error' | 'complete'; waiting: boolean;
    frozenBase?: ReadonlySet<string>;
    frozenShuffle?: ReadonlySet<string>;
    retry?: () => Promise<void>;
  } | null;
  resumePositionSec: number;
  seekRequestSec: number | null;
  seekRequestNonce: number;
  retryRequestNonce: number;
  nowPlayingOpen: boolean;
  driveModeOpen: boolean;
  popoutOpen: boolean;
  contextPanelOpen: boolean;
  minimizedToNotificationCenter: boolean;
  playbackMode: 'music' | 'video';
  videoError: string | null;
  youtubeEmbedFallback: YouTubeEmbedFallbackState | null;
  youtubeEmbedFailure: YouTubeEmbedFailureState | null;
  offlineBotCheckHintAt: number | null;

  playEntries: (
    entries: MusicQueueEntry[],
    startIndex?: number,
    contextSource?: MusicQueueContextSource | null,
    opts?: { autoOpenContext?: boolean },
  ) => void;
  setPlaying: (playing: boolean) => void;
  setStatus: (status: MusicTransportStatus, errorCode?: string | null) => void;
  setPlaybackMeta: (meta: {
    playbackSource?: 'offline_blob' | 'remote_stream' | null;
    activeTelemetry?: AudioTelemetry | null;
    durationSec?: number | null;
    seekable?: boolean;
  }) => void;
  setStalledSince: (ts: number | null) => void;
  setReconnectState: (state: { attempt?: number; maxAttempts?: number; exhausted?: boolean }) => void;
  requestManualRetry: () => void;
  beginProgressiveContext: (seenOccurrenceIds: readonly string[], retry?: () => Promise<void>) => string;
  resumeProgressiveContext: (id: string) => void;
  appendProgressiveContext: (id: string, items: readonly { occurrenceId: string; entry: MusicQueueEntry }[], compare?: QueueComparison) => void;
  finishProgressiveContext: (id: string, failed?: boolean, canRetry?: boolean) => void;

  playNextInQueue: (entry: MusicQueueEntry) => void;
  addToUserQueue: (entry: MusicQueueEntry) => void;
  removeQueueEntry: (layer: 'user' | 'context' | 'autoplay', entryId: string) => MusicQueueEntry | null;
  reorderQueueEntry: (layer: 'user' | 'context', fromIndex: number, toIndex: number) => void;
  clearUserQueue: () => MusicQueueEntry[];
  restoreUserQueue: (entries: MusicQueueEntry[]) => void;
  setAutoplayQueue: (entries: MusicQueueEntry[]) => void;
  patchQueueEntryByRecordingId: (
    recordingId: string,
    patch: { provider?: string | null; externalId?: string | null; durationMs?: number | null },
  ) => void;
  jumpToQueueEntry: (layer: 'user' | 'context' | 'autoplay', entryId: string) => void;

  nextTrack: (naturalEnd?: boolean) => MusicQueueEntry | null;
  previousTrack: (currentTimeSec?: number) => { restarted: boolean; entry: MusicQueueEntry | null };
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setRepeat: (repeat: 'off' | 'all' | 'one') => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  requestSeek: (sec: number) => void;
  clearSeekRequest: () => void;

  setSleepTimer: (mode: 'off' | 'duration' | 'end_of_item', durationMinutes?: number) => void;
  extendSleepTimer: (extraMinutes: number) => void;
  setNowPlayingOpen: (open: boolean) => void;
  setDriveModeOpen: (open: boolean) => void;
  setPopoutOpen: (open: boolean) => void;
  setContextPanelOpen: (open: boolean) => void;
  setMinimizedToNotificationCenter: (minimized: boolean) => void;
  setConnectState: (mode: MusicConnectMode, deviceId?: string | null, deviceName?: string | null) => void;
  setActiveJamId: (jamId: string | null) => void;
  setPlaybackMode: (mode: 'music' | 'video') => void;
  setVideoError: (err: string | null) => void;
  failVideoMode: (message: string) => void;
  activateYouTubeEmbedFallback: (payload: {
    entryId: string;
    httpStatus: number;
    streamError: string | null;
  }) => boolean;
  clearYouTubeEmbedFallback: () => void;
  setYouTubeEmbedFailure: (payload: { entryId: string; videoId: string; code: number | 'load_failed' }) => void;
  clearYouTubeEmbedFailure: () => void;
  reportOfflineBotCheckFailure: () => void;
  clearOfflineBotCheckHint: () => void;

  persistSessionSnapshot: (positionSec: number) => Promise<void>;
  rehydrateLastSession: (safeModeLocked?: boolean) => Promise<boolean>;
  dismissPlayer: () => void;
  resetForSafeMode: () => void;
}

const INITIAL_STATE: MusicPlayerStoreState & {
  sessionPersistenceFailed: boolean;
  progressiveContext: MusicPlayerStore['progressiveContext'];
  resumePositionSec: number;
  seekRequestSec: number | null;
  seekRequestNonce: number;
  retryRequestNonce: number;
  nowPlayingOpen: boolean;
  driveModeOpen: boolean;
  popoutOpen: boolean;
  contextPanelOpen: boolean;
  minimizedToNotificationCenter: boolean;
  playbackMode: 'music' | 'video';
  videoError: string | null;
  youtubeEmbedFallback: YouTubeEmbedFallbackState | null;
  youtubeEmbedFailure: YouTubeEmbedFailureState | null;
  offlineBotCheckHintAt: number | null;
} = {
  generation: 0,
  status: 'idle',
  playbackSource: null,
  activeTelemetry: null,
  errorCode: null,
  sessionPersistenceFailed: false,
  stalledSince: null,
  reconnectAttempt: 0,
  reconnectMaxAttempts: MAX_RECONNECT_ATTEMPTS,
  reconnectExhausted: false,

  contextSource: null,
  progressiveContext: null,
  currentEntry: null,
  userQueue: [],
  contextQueue: [],
  contextBaseOrder: [],
  autoplayQueue: [],
  sessionHistory: [],

  shuffle: false,
  repeat: 'off',
  volume: 0.9,
  muted: false,
  durationSec: null,
  seekable: true,
  sleepTimerEndsAt: null,
  sleepTimerMode: 'off',

  connectMode: 'local',
  remoteDeviceId: null,
  remoteDeviceName: null,
  activeJamId: null,

  resumePositionSec: 0,
  seekRequestSec: null,
  seekRequestNonce: 0,
  retryRequestNonce: 0,
  nowPlayingOpen: false,
  driveModeOpen: false,
  popoutOpen: false,
  contextPanelOpen: false,
  minimizedToNotificationCenter: false,
  playbackMode: 'music',
  videoError: null,
  youtubeEmbedFallback: null,
  youtubeEmbedFailure: null,
  offlineBotCheckHintAt: null,
};

export const useMusicPlayerStore = create<MusicPlayerStore>((set, get) => ({
  ...INITIAL_STATE,

  playEntries: (entries, startIndex = 0, contextSource = null, opts) => {
    if (!entries || entries.length === 0) return;
    const normalized = entries.map((e) => withFreshEntryId(e));
    const clampedIdx = Math.max(0, Math.min(startIndex, normalized.length - 1));
    const current = normalized[clampedIdx];
    const remainingBase = normalized.slice(clampedIdx + 1);
    const prev = get();
    const history = prev.currentEntry
      ? [prev.currentEntry, ...prev.sessionHistory].slice(0, 100)
      : prev.sessionHistory;
    const contextQueue = prev.shuffle ? fisherYatesShuffle(remainingBase) : remainingBase;
    const shouldOpenContext =
      opts?.autoOpenContext !== false && useMusicPreferencesStore.getState().openContextOnPlay;

    set({
      generation: prev.generation + 1,
      status: 'resolving',
      errorCode: null,
      stalledSince: null,
      reconnectAttempt: 0,
      reconnectExhausted: false,
      contextSource,
      progressiveContext: null,
      currentEntry: current,
      contextBaseOrder: remainingBase,
      contextQueue,
      autoplayQueue: [],
      sessionHistory: history,
      resumePositionSec: 0,
      durationSec: current.duration_ms ? current.duration_ms / 1000 : null,
      contextPanelOpen: shouldOpenContext ? true : prev.contextPanelOpen,
      minimizedToNotificationCenter: false,
      connectMode: 'local',
      remoteDeviceId: null,
      remoteDeviceName: null,
      playbackMode: prev.youtubeEmbedFallback
        ? 'music'
        : (current.video_id || current.media_kind === 'music_video' ? prev.playbackMode : 'music'),
      videoError: null,
      youtubeEmbedFallback: null,
    });
  },

  setPlaying: (playing) => {
    const s = get();
    if (!s.currentEntry) return;
    if (playing && s.progressiveContext?.waiting) {
      if (s.userQueue.length || s.contextQueue.length) {
        get().nextTrack(false);
      } else if (s.progressiveContext.state === 'loading') {
        set({ status: 'buffering', errorCode: null });
      } else if (s.progressiveContext.state === 'complete') {
        set({ progressiveContext: null });
        get().nextTrack(false);
      }
      return;
    }
    set({
      status: playing ? 'playing' : 'paused',
      errorCode: playing ? null : s.errorCode,
    });
  },

  setStatus: (status, errorCode = null) => set({ status, errorCode }),

  setPlaybackMeta: (meta) =>
    set((s) => ({
      playbackSource: meta.playbackSource !== undefined ? meta.playbackSource : s.playbackSource,
      activeTelemetry: meta.activeTelemetry !== undefined ? meta.activeTelemetry : s.activeTelemetry,
      durationSec: meta.durationSec !== undefined ? meta.durationSec : s.durationSec,
      seekable: meta.seekable !== undefined ? meta.seekable : s.seekable,
    })),

  setStalledSince: (ts) => set({ stalledSince: ts }),

  setReconnectState: (state) =>
    set((s) => ({
      reconnectAttempt: state.attempt !== undefined ? state.attempt : s.reconnectAttempt,
      reconnectMaxAttempts: state.maxAttempts !== undefined ? state.maxAttempts : s.reconnectMaxAttempts,
      reconnectExhausted: state.exhausted !== undefined ? state.exhausted : s.reconnectExhausted,
    })),

  requestManualRetry: () =>
    set((s) => {
      if (!s.currentEntry) return s;
      return {
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        status: 'resolving',
        errorCode: null,
        retryRequestNonce: s.retryRequestNonce + 1,
      };
    }),

  beginProgressiveContext: (seenOccurrenceIds, retry) => {
    const id = genEntryId();
    set({ progressiveContext: { id, seen: [...new Set(seenOccurrenceIds)], state: 'loading', waiting: false, retry } });
    return id;
  },

  resumeProgressiveContext: (id) => {
    set((s) => s.progressiveContext?.id === id && s.progressiveContext.state === 'error'
      ? { progressiveContext: { ...s.progressiveContext, state: 'loading' } }
      : s);
  },

  appendProgressiveContext: (id, items, compare = bySourcePosition) => {
    let advance = false;
    set((s) => {
      const progress = s.progressiveContext;
      if (!progress || progress.id !== id || progress.state !== 'loading') return s;
      const seen = new Set(progress.seen);
      const added: MusicQueueEntry[] = [];
      for (const item of items) {
        if (!item.occurrenceId || seen.has(item.occurrenceId)) continue;
        seen.add(item.occurrenceId);
        added.push(withFreshEntryId({ ...item.entry, entry_id: undefined }));
      }
      if (!added.length) return s;
      const base = [...s.contextBaseOrder];
      const start = editableStart(base, progress.frozenBase);
      const nextQueue = s.shuffle ? [...s.contextQueue] : base;
      const shuffleStart = s.shuffle ? editableStart(nextQueue, progress.frozenShuffle) : 0;
      for (const entry of added) {
        // Binary insertion preserves the old entries and their IDs. A manual
        // move freezes the edited prefix even if a late title sorts before it.
        let lo = start;
        let hi = base.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (compare(base[mid], entry) <= 0) lo = mid + 1;
          else hi = mid;
        }
        base.splice(lo, 0, entry);
        if (s.shuffle) {
          const index = shuffleStart + Math.floor(Math.random() * (nextQueue.length - shuffleStart + 1));
          nextQueue.splice(index, 0, entry);
        }
      }
      advance = progress.waiting && s.status === 'buffering';
      return {
        contextQueue: nextQueue,
        contextBaseOrder: base,
        progressiveContext: { ...progress, seen: [...seen] },
      };
    });
    if (advance) get().nextTrack(false);
  },

  finishProgressiveContext: (id, failed = false, canRetry = true) => {
    const s = get();
    const progress = s.progressiveContext;
    if (!progress || progress.id !== id) return;
    if (failed) {
      set({ progressiveContext: { ...progress, state: 'error', retry: canRetry ? progress.retry : undefined },
        ...(progress.waiting && s.status === 'buffering' ? { status: 'paused' as const } : {}) });
      return;
    }
    if (progress.waiting && s.status !== 'buffering') {
      set({ progressiveContext: { ...progress, state: 'complete', retry: undefined } });
      return;
    }
    set({ progressiveContext: null });
    if (progress.waiting && s.status === 'buffering') get().nextTrack(false);
  },

  playNextInQueue: (entry) => {
    const wrapped = withFreshEntryId({ ...entry, entry_id: undefined });
    set((s) => ({ userQueue: [wrapped, ...s.userQueue] }));
  },

  addToUserQueue: (entry) => {
    const wrapped = withFreshEntryId({ ...entry, entry_id: undefined });
    set((s) => ({ userQueue: [...s.userQueue, wrapped] }));
  },

  removeQueueEntry: (layer, entryId) => {
    const s = get();
    if (layer === 'user') {
      const removed = s.userQueue.find((e) => e.entry_id === entryId) || null;
      if (!removed) return null;
      set({ userQueue: s.userQueue.filter((e) => e.entry_id !== entryId) });
      return removed;
    }
    if (layer === 'context') {
      const removed = s.contextQueue.find((e) => e.entry_id === entryId) || null;
      if (!removed) return null;
      set({
        contextQueue: s.contextQueue.filter((e) => e.entry_id !== entryId),
        contextBaseOrder: s.contextBaseOrder.filter((e) => e.entry_id !== entryId),
      });
      return removed;
    }
    const removed = s.autoplayQueue.find((e) => e.entry_id === entryId) || null;
    if (!removed) return null;
    set({ autoplayQueue: s.autoplayQueue.filter((e) => e.entry_id !== entryId) });
    return removed;
  },

  reorderQueueEntry: (layer, fromIndex, toIndex) => {
    set((s) => {
      const list = layer === 'user' ? [...s.userQueue] : [...s.contextQueue];
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= list.length ||
        toIndex >= list.length ||
        fromIndex === toIndex
      ) {
        return s;
      }
      const [moved] = list.splice(fromIndex, 1);
      list.splice(toIndex, 0, moved);
      if (layer === 'user') return { userQueue: list };
      const progress = s.progressiveContext;
      const key = s.shuffle ? 'frozenShuffle' : 'frozenBase';
      const end = Math.max(fromIndex + 1, toIndex + 1, editableStart(list, progress?.[key]));
      return {
        contextQueue: list,
        ...(!s.shuffle && { contextBaseOrder: list }),
        ...(progress && { progressiveContext: {
          ...progress, [key]: new Set(list.slice(0, end).map(entry => entry.entry_id)),
        } }),
      };
    });
  },

  clearUserQueue: () => {
    const prev = get().userQueue;
    set({ userQueue: [] });
    return prev;
  },

  restoreUserQueue: (entries) => set({ userQueue: [...entries] }),

  setAutoplayQueue: (entries) =>
    set({ autoplayQueue: entries.map((e) => withFreshEntryId(e)) }),

  patchQueueEntryByRecordingId: (recordingId, patch) => {
    if (!recordingId) return;
    const applyPatch = (entry: MusicQueueEntry): MusicQueueEntry =>
      patchQueueEntryForOfflineReplacement(entry, recordingId, patch);

    let touchedCurrent = false;
    set((s) => {
      const nextCurrent = s.currentEntry ? applyPatch(s.currentEntry) : null;
      touchedCurrent = Boolean(nextCurrent && s.currentEntry && nextCurrent !== s.currentEntry);
      return {
        currentEntry: nextCurrent,
        userQueue: s.userQueue.map(applyPatch),
        contextQueue: s.contextQueue.map(applyPatch),
        contextBaseOrder: s.contextBaseOrder.map(applyPatch),
        autoplayQueue: s.autoplayQueue.map(applyPatch),
        ...(touchedCurrent && patch.durationMs && patch.durationMs > 0
          ? { durationSec: patch.durationMs / 1000 }
          : {}),
      };
    });

    const cur = get();
    if (cur.currentEntry) {
      void cur.persistSessionSnapshot(cur.resumePositionSec);
    }
  },

  jumpToQueueEntry: (layer, entryId) => {
    const s = get();
    const pushHistory = (cur: MusicQueueEntry | null) =>
      cur ? [cur, ...s.sessionHistory].slice(0, 100) : s.sessionHistory;

    if (layer === 'user') {
      const idx = s.userQueue.findIndex((e) => e.entry_id === entryId);
      if (idx < 0) return;
      const target = s.userQueue[idx];
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        currentEntry: target,
        userQueue: s.userQueue.slice(idx + 1),
        progressiveContext: s.progressiveContext ? { ...s.progressiveContext, waiting: false } : null,
        sessionHistory: pushHistory(s.currentEntry),
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return;
    }
    if (layer === 'context') {
      const idx = s.contextQueue.findIndex((e) => e.entry_id === entryId);
      if (idx < 0) return;
      const target = s.contextQueue[idx];
      const nextContext = s.contextQueue.slice(idx + 1);
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        currentEntry: target,
        userQueue: [],
        contextQueue: nextContext,
        progressiveContext: s.progressiveContext ? { ...s.progressiveContext, waiting: false } : null,
        contextBaseOrder: s.contextBaseOrder.filter((e) => nextContext.some((n) => n.entry_id === e.entry_id)),
        sessionHistory: pushHistory(s.currentEntry),
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return;
    }
    const idx = s.autoplayQueue.findIndex((e) => e.entry_id === entryId);
    if (idx < 0) return;
    const target = s.autoplayQueue[idx];
    set({
      generation: s.generation + 1,
      status: 'resolving',
      stalledSince: null,
      reconnectAttempt: 0,
      reconnectExhausted: false,
      currentEntry: target,
      userQueue: [],
      contextQueue: [],
      contextBaseOrder: [],
      autoplayQueue: s.autoplayQueue.slice(idx + 1),
      progressiveContext: null,
      sessionHistory: pushHistory(s.currentEntry),
      resumePositionSec: 0,
      ...RESET_VIDEO_AND_FALLBACK,
    });
  },

  nextTrack: (naturalEnd = false) => {
    const s = get();
    if (!s.currentEntry) return null;

    // Sleep timer "end_of_item" pauses cleanly on natural end
    if (naturalEnd && s.sleepTimerMode === 'end_of_item') {
      set({ status: 'paused', sleepTimerMode: 'off', sleepTimerEndsAt: null });
      return s.currentEntry;
    }

    // Repeat 'one' repeats ONLY on natural track end (§4.1)
    if (naturalEnd && s.repeat === 'one') {
      set((cur) => ({
        seekRequestSec: 0,
        seekRequestNonce: cur.seekRequestNonce + 1,
        status: 'playing',
      }));
      return s.currentEntry;
    }

    const nextHistory = [s.currentEntry, ...s.sessionHistory].slice(0, 100);

    // Layer 1: userQueue has absolute priority
    if (s.userQueue.length > 0) {
      const [next, ...rest] = s.userQueue;
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        errorCode: null,
        currentEntry: next,
        userQueue: rest,
        progressiveContext: s.progressiveContext ? { ...s.progressiveContext, waiting: false } : null,
        sessionHistory: nextHistory,
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return next;
    }

    // Layer 2: contextQueue
    if (s.contextQueue.length > 0) {
      const [next, ...rest] = s.contextQueue;
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        errorCode: null,
        currentEntry: next,
        contextQueue: rest,
        progressiveContext: s.progressiveContext ? { ...s.progressiveContext, waiting: false } : null,
        contextBaseOrder: s.contextBaseOrder.filter((e) => e.entry_id !== next.entry_id),
        sessionHistory: nextHistory,
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return next;
    }

    // A partial context is neither the end of the playlist nor an invitation to radio.
    if (s.progressiveContext?.state === 'complete') {
      set({ progressiveContext: null });
      return get().nextTrack(false);
    }
    if (s.progressiveContext) {
      set({
        progressiveContext: { ...s.progressiveContext, waiting: true },
        status: s.progressiveContext.state === 'loading' ? 'buffering' : 'paused',
      });
      return null;
    }

    // Repeat 'all': recycle sessionHistory + currentEntry
    if (s.repeat === 'all') {
      const cycle = [...s.sessionHistory].reverse().concat([s.currentEntry]);
      const [first, ...rest] = cycle.map((e) => withFreshEntryId({ ...e, entry_id: undefined }));
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        errorCode: null,
        currentEntry: first,
        contextBaseOrder: rest,
        contextQueue: s.shuffle ? fisherYatesShuffle(rest) : rest,
        sessionHistory: [],
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return first;
    }

    // Layer 3: autoplayQueue (only if enabled & non-empty)
    if (useMusicPreferencesStore.getState().autoplayEnabled && s.autoplayQueue.length > 0) {
      const [next, ...rest] = s.autoplayQueue;
      set({
        generation: s.generation + 1,
        status: 'resolving',
        stalledSince: null,
        reconnectAttempt: 0,
        reconnectExhausted: false,
        errorCode: null,
        currentEntry: next,
        autoplayQueue: rest,
        sessionHistory: nextHistory,
        resumePositionSec: 0,
        ...RESET_VIDEO_AND_FALLBACK,
      });
      return next;
    }

    set({ status: 'ended' });
    return null;
  },

  previousTrack: (currentTimeSec = 0) => {
    const s = get();
    if (!s.currentEntry) return { restarted: false, entry: null };

    // Restart current track if > 3s elapsed (§4.1)
    if (currentTimeSec > 3 || s.sessionHistory.length === 0) {
      set((cur) => ({
        seekRequestSec: 0,
        seekRequestNonce: cur.seekRequestNonce + 1,
      }));
      return { restarted: true, entry: s.currentEntry };
    }

    const [prevEntry, ...restHistory] = s.sessionHistory;
    const restoredContext = [s.currentEntry, ...s.contextQueue];
    const restoredBase = [s.currentEntry, ...s.contextBaseOrder];
    set({
      generation: s.generation + 1,
      status: 'resolving',
      stalledSince: null,
      reconnectAttempt: 0,
      reconnectExhausted: false,
      errorCode: null,
      currentEntry: prevEntry,
      contextQueue: restoredContext,
      progressiveContext: s.progressiveContext ? { ...s.progressiveContext, waiting: false } : null,
      contextBaseOrder: restoredBase,
      sessionHistory: restHistory,
      resumePositionSec: 0,
      ...RESET_VIDEO_AND_FALLBACK,
    });
    return { restarted: false, entry: prevEntry };
  },

  toggleShuffle: () => {
    set((s) => {
      const nextShuffle = !s.shuffle;
      // Only Layer 2 (`contextQueue`) is shuffled; Layer 1 (`userQueue`) is NEVER touched!
      const nextContext = nextShuffle
        ? fisherYatesShuffle(s.contextBaseOrder)
        : [...s.contextBaseOrder];
      return {
        shuffle: nextShuffle, contextQueue: nextContext,
        ...(s.progressiveContext && { progressiveContext: { ...s.progressiveContext, frozenShuffle: undefined } }),
      };
    });
  },

  cycleRepeat: () => {
    set((s) => ({
      repeat: s.repeat === 'off' ? 'all' : s.repeat === 'all' ? 'one' : 'off',
    }));
  },

  setRepeat: (repeat) => {
    set({ repeat });
  },

  setVolume: (vol) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.9));
    set({ volume: clamped, muted: clamped === 0 ? true : false });
  },

  toggleMute: () => set((s) => ({ muted: !s.muted })),

  requestSeek: (sec) =>
    set((s) => ({
      seekRequestSec: Math.max(0, Number.isFinite(sec) ? sec : 0),
      seekRequestNonce: s.seekRequestNonce + 1,
    })),

  clearSeekRequest: () => set({ seekRequestSec: null }),

  setSleepTimer: (mode, durationMinutes = 15) => {
    if (mode === 'off') {
      set({ sleepTimerMode: 'off', sleepTimerEndsAt: null });
      return;
    }
    if (mode === 'end_of_item') {
      set({ sleepTimerMode: 'end_of_item', sleepTimerEndsAt: null });
      return;
    }
    const mins = Math.max(1, Math.min(240, durationMinutes));
    set({ sleepTimerMode: 'duration', sleepTimerEndsAt: Date.now() + mins * 60_000 });
  },

  extendSleepTimer: (extraMinutes) => {
    set((s) => {
      if (s.sleepTimerMode !== 'duration' || !s.sleepTimerEndsAt) return s;
      return { sleepTimerEndsAt: s.sleepTimerEndsAt + extraMinutes * 60_000 };
    });
  },

  setNowPlayingOpen: (open) =>
    set((s) => ({
      nowPlayingOpen: open,
      minimizedToNotificationCenter: open ? false : s.minimizedToNotificationCenter,
    })),
  setDriveModeOpen: (open) => set({ driveModeOpen: open }),
  setPopoutOpen: (open) => set({ popoutOpen: open }),
  setContextPanelOpen: (open) => set({ contextPanelOpen: open }),
  setMinimizedToNotificationCenter: (minimized) => set({ minimizedToNotificationCenter: minimized }),
  setConnectState: (connectMode, remoteDeviceId = null, remoteDeviceName = null) =>
    set({
      connectMode,
      remoteDeviceId,
      remoteDeviceName,
      ...(connectMode === 'remote_controlling' ? RESET_VIDEO_AND_FALLBACK : {}),
    }),
  setActiveJamId: (activeJamId) => set({ activeJamId }),
  setPlaybackMode: (playbackMode) =>
    set((s) => {
      if (playbackMode === 'music' && s.youtubeEmbedFallback) {
        return s;
      }
      return { playbackMode, videoError: null };
    }),
  setVideoError: (videoError) => set({ videoError }),
  failVideoMode: (message) =>
    set((s) => (s.youtubeEmbedFallback ? s : { playbackMode: 'music', videoError: message })),
  activateYouTubeEmbedFallback: ({ entryId, httpStatus, streamError }) => {
    const s = get();
    if (!s.currentEntry || s.currentEntry.entry_id !== entryId) return false;
    const isOffline =
      useMusicPreferencesStore.getState().offlineModeManual ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);
    const safeModeLocked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), false);
    const videoId = resolveEligibleYouTubeFallbackVideoId(s.currentEntry, {
      httpStatus,
      streamError,
      isOffline,
      connectMode: s.connectMode,
      safeModeLocked,
      playbackSource: s.playbackSource,
    });
    if (!videoId) return false;
    set({
      youtubeEmbedFallback: { entryId, videoId, reason: 'stream_bot_check' },
      youtubeEmbedFailure: null,
      playbackMode: 'video',
      videoError: null,
      errorCode: null,
      stalledSince: null,
      reconnectAttempt: 0,
      reconnectExhausted: false,
      status: 'paused',
    });
    return true;
  },
  clearYouTubeEmbedFallback: () => set({ ...RESET_VIDEO_AND_FALLBACK }),
  setYouTubeEmbedFailure: ({ entryId, videoId, code }) =>
    set({ youtubeEmbedFailure: { entryId, videoId, code, at: Date.now() } }),
  clearYouTubeEmbedFailure: () => set({ youtubeEmbedFailure: null }),
  reportOfflineBotCheckFailure: () => set({ offlineBotCheckHintAt: Date.now() }),
  clearOfflineBotCheckHint: () => set({ offlineBotCheckHintAt: null }),

  persistSessionSnapshot: async (positionSec) => {
    if (useMusicPreferencesStore.getState().isPrivateSessionActive()) return;
    const epoch = persistenceEpoch;
    const s = get();
    if (!s.currentEntry) return;
    const snap: LastPlayerSessionRecord = {
      session_key: 'active',
      contextSource: s.contextSource,
      currentEntry: s.currentEntry,
      positionSec: Math.max(0, Number.isFinite(positionSec) ? positionSec : 0),
      userQueue: s.userQueue,
      contextQueue: s.contextQueue,
      contextBaseOrder: s.contextBaseOrder,
      contextIncomplete: Boolean(s.progressiveContext && s.progressiveContext.state !== 'complete'),
      shuffle: s.shuffle,
      repeat: s.repeat,
      updated_at: Date.now(),
    };
    try {
      await saveLastPlayerSession(snap, () => epoch === persistenceEpoch &&
        !useMusicPreferencesStore.getState().isPrivateSessionActive());
      if (epoch === persistenceEpoch && get().sessionPersistenceFailed) set({ sessionPersistenceFailed: false });
    } catch {
      if (epoch === persistenceEpoch) set({ sessionPersistenceFailed: true });
    }
  },

  rehydrateLastSession: async (safeModeLocked = false) => {
    if (safeModeLocked || useMusicPreferencesStore.getState().isPrivateSessionActive()) return false;
    const epoch = persistenceEpoch;
    if (get().currentEntry) return false;
    const startGen = get().generation;
    try {
      const snap = await getLastPlayerSession();
      const restoredEntry = snap?.currentEntry;
      if (!snap || !restoredEntry) return false;
      if (epoch !== persistenceEpoch || get().currentEntry || get().generation !== startGen) return false;
      set((s) => ({
        generation: s.generation + 1,
        // ALWAYS rehydrate paused — never autoplay after reload or iOS suspension (§4.1)
        status: 'paused',
        contextSource: snap.contextSource,
        currentEntry: restoredEntry,
        userQueue: Array.isArray(snap.userQueue) ? [...snap.userQueue] : [],
        contextQueue: Array.isArray(snap.contextQueue) ? [...snap.contextQueue] : [],
        contextBaseOrder: Array.isArray(snap.contextBaseOrder) ? [...snap.contextBaseOrder]
          : Array.isArray(snap.contextQueue) ? [...snap.contextQueue] : [],
        progressiveContext: snap.contextIncomplete
          ? { id: genEntryId(), seen: [], state: 'error', waiting: false } : null,
        shuffle: Boolean(snap.shuffle),
        repeat: snap.repeat || 'off',
        resumePositionSec: Math.max(0, Number(snap.positionSec) || 0),
        durationSec: restoredEntry.duration_ms ? restoredEntry.duration_ms / 1000 : null,
        ...RESET_VIDEO_AND_FALLBACK,
      }));
      return true;
    } catch {
      if (epoch === persistenceEpoch && get().generation === startGen) set({ sessionPersistenceFailed: true });
      return false;
    }
  },

  dismissPlayer: () => {
    const epoch = ++persistenceEpoch;
    const prev = get();
    set({
      ...INITIAL_STATE,
      generation: prev.generation + 1,
      volume: prev.volume,
      muted: prev.muted,
      shuffle: prev.shuffle,
      repeat: prev.repeat,
    });
    void clearLastPlayerSession().catch(() => {
      if (epoch === persistenceEpoch) set({ sessionPersistenceFailed: true });
    });
  },

  resetForSafeMode: () => {
    persistenceEpoch++;
    const prevGen = get().generation;
    set({
      ...INITIAL_STATE,
      generation: prevGen + 1,
      volume: get().volume,
    });
  },
}));
