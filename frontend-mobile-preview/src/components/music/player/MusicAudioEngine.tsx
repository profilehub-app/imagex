/**
 * Headless Persistent Dual-Deck Music Audio Engine (Phases 8–10 / U4–U6 — Plan 3 §4.1–§4.3).
 *
 * Mounted globally in App.tsx (never unmounts when leaving `music-lab` or toggling online/offline).
 * Responsibilities:
 * - Dual-Deck `<audio>` (Deck A / Deck B) driven by `useMusicPlayerStore` (3-layer queue)
 * - Web Audio DSP Graph (`MusicAudioGraph`): 5-band EQ, mono collapse, L/R balance,
 *   ITU-R BS.1770 LUFS loudness normalization, `-1 dB` safety limiter, and FFT `AnalyserNode` tap
 * - Native iOS Safari fallback: bypasses Web Audio when active DSP is off to protect lockscreen playback
 * - Imperative `<audio>.src` management + synchronous single-deck offline `blob:` handoff on `onEnded`
 * - Equal-power Dual-Deck Crossfade (0–8s) using interval timer (resilient to minimized desktop windows)
 *   with automatic inhibition on podcasts, audiobooks, `<30s` tracks, `repeat=one`, consecutive Gapless
 *   album tracks, and remote Connect
 * - Gapless Standby Deck pre-buffering at `T - max(8, crossfade + 4)s`
 * - Sleep Timer 3-second smooth cosine fade-out before pause
 * - Offline-first IDB Blob resolution + iOS lockscreen `data:` artwork + single MediaSession stack
 * - Deferred IDB write transactions while document is hidden + bounded 1-retry local `blob:` recovery
 * - Single audible focus with `<video>` + synchronous Safe Mode teardown of both decks
 */

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import type { MusicQueueEntry } from '../../../types/musicHub';
import { getAudioBlob, getCoverBlob } from '../../../services/musicOfflineDb';
import { extractIdbCoverKey } from '../../../services/musicCoverArt';
import { getCoverBlobRevision, subscribeCoverBlobCache } from '../../../services/musicCoverBlobCache';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { getStreamAudioUrl } from '../../../services/musicApi';
import { matchesOccurrence, offlineAudioMatchesQueueSource, recordingMatchesQueueSource } from '../../../services/musicPlaybackIdentity';
import { getEpisodeStreamUrl, readyStreamUrl, verifiedStreamUrl, warmVerifiedStream } from '../../../services/musicCatalogApi';
import { registerMusicSafetyCleanup } from '../../../services/musicSafetySession';
import {
  attachMusicPlaybackFocusCoordinator,
  claimAudioFocusForMusic,
  MUSIC_AUDIO_ATTR,
} from '../../../services/musicPlaybackFocus';
import {
  BUFFERING_DEBOUNCE_MS,
  PRE_RESOLVE_LEAD_SECONDS,
  STALL_WATCHDOG_MS,
  getCachedPreResolvedAccess,
  preResolveQueueEntry,
  silentRefreshRemoteStream,
} from '../../../services/musicPlaybackResilience';
import { useMusicMediaSession } from '../../../services/musicPlaybackSession';
import {
  recordMusicListeningEvent,
  type RecordMusicEventInput,
} from '../../../services/musicListeningEvents';
import {
  MusicAudioGraph,
  isIosWebKit,
  needsWebAudioDsp,
} from '../../../services/musicAudioGraph';
import {
  computeEqualPowerGains,
  computeSleepFadeGain,
  evaluateCrossfadeEligibility,
  shouldStartPreloadDeckB,
} from '../../../services/musicCrossfadeEngine';
import {
  patchFragmentedMp4BlobIfNeeded,
  resolveEffectiveDurationSec,
} from '../../../services/musicMp4DurationFix';

// ── High-Frequency Playback Time & Analyser Pub/Sub (Zero Global Re-renders) ──

type TimeListener = (sec: number) => void;
const timeListeners = new Set<TimeListener>();
let latestTimeSec = 0;
let activeGraphSingleton: MusicAudioGraph | null = null;

export function getPlaybackTimeSec(): number {
  return latestTimeSec;
}

export function getMusicAnalyserNode(): AnalyserNode | null {
  return activeGraphSingleton?.getAnalyserNode() ?? null;
}

export function subscribePlaybackTime(listener: TimeListener): () => void {
  timeListeners.add(listener);
  listener(latestTimeSec);
  return () => {
    timeListeners.delete(listener);
  };
}

function publishPlaybackTime(sec: number): void {
  latestTimeSec = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  for (const fn of timeListeners) {
    try {
      fn(latestTimeSec);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('data_url_failed'));
    };
    reader.onerror = () => reject(reader.error || new Error('data_url_failed'));
    reader.readAsDataURL(blob);
  });
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

const PRELOAD_NEXT_OFFLINE_LEAD_SECONDS = 20;
const CROSSFADE_TICK_MS = 50;

type DeckId = 'A' | 'B';

interface StandbyDeckState {
  entryId: string;
  url: string;
  isObjectUrl: boolean;
  ready: boolean;
  playbackSource: 'offline_blob' | 'remote_stream';
}

interface PreloadedOfflineTrack {
  entryId: string;
  recordingId: string | null;
  url: string;
  offlineRev: number;
}

export const MusicAudioEngine: React.FC<{ localOnly?: boolean }> = ({ localOnly = false }) => {
  const safeModeEnabled = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, localOnly));

  const generation = useMusicPlayerStore((s) => s.generation);
  const status = useMusicPlayerStore((s) => s.status);
  const playbackSource = useMusicPlayerStore((s) => s.playbackSource);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const language = useAppStore((s) => s.settings.language);
  const selectedArtwork = useMusicPlayerCover(connectMode === 'remote_controlling' ? null : currentEntry, language, localOnly);
  const getArtworkRevision = () => getCoverBlobRevision(selectedArtwork);
  const artworkRevision = useSyncExternalStore(subscribeCoverBlobCache, getArtworkRevision, getArtworkRevision);
  const activeTelemetry = useMusicPlayerStore((s) => s.activeTelemetry);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const seekRequestSec = useMusicPlayerStore((s) => s.seekRequestSec);
  const seekRequestNonce = useMusicPlayerStore((s) => s.seekRequestNonce);
  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);
  const sleepTimerEndsAt = useMusicPlayerStore((s) => s.sleepTimerEndsAt);

  const setStatus = useMusicPlayerStore((s) => s.setStatus);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const setPlaybackMeta = useMusicPlayerStore((s) => s.setPlaybackMeta);
  const setStalledSince = useMusicPlayerStore((s) => s.setStalledSince);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const previousTrack = useMusicPlayerStore((s) => s.previousTrack);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const clearSeekRequest = useMusicPlayerStore((s) => s.clearSeekRequest);
  const persistSessionSnapshot = useMusicPlayerStore((s) => s.persistSessionSnapshot);
  const rehydrateLastSession = useMusicPlayerStore((s) => s.rehydrateLastSession);

  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const offlineAudioRevisionByRecording = useMusicStore((s) => s.offlineAudioRevisionByRecording);
  const recordListeningCheckpoint = useMusicStore((s) => s.recordListeningCheckpoint);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const musicPlaybackRate = useMusicPreferencesStore((s) => s.musicPlaybackRate);
  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const eqEnabled = useMusicPreferencesStore((s) => s.eqEnabled);
  const eqBands = useMusicPreferencesStore((s) => s.eqBands);
  const monoAudio = useMusicPreferencesStore((s) => s.monoAudio);
  const balance = useMusicPreferencesStore((s) => s.balance);
  const loudnessMode = useMusicPreferencesStore((s) => s.loudnessMode);
  const crossfadeSeconds = useMusicPreferencesStore((s) => s.crossfadeSeconds);
  const gaplessEnabled = useMusicPreferencesStore((s) => s.gaplessEnabled);
  const immersiveSpectrum = useMusicPreferencesStore((s) => s.immersiveSpectrum);
  const preferredSinkId = useMusicPreferencesStore((s) => s.preferredSinkId);

  const localOnlyRef = useRef<boolean>(localOnly);
  localOnlyRef.current = localOnly;

  const deckARef = useRef<HTMLAudioElement | null>(null);
  const deckBRef = useRef<HTMLAudioElement | null>(null);
  const activeDeckRef = useRef<DeckId>('A');
  const graphRef = useRef<MusicAudioGraph | null>(null);

  const [deckASrc, setDeckASrc] = useState<string | null>(null);
  const [deckBSrc, setDeckBSrc] = useState<string | null>(null);
  const [loadedDeckGen, setLoadedDeckGen] = useState<number>(-1);
  const loadedDeckGenRef = useRef<number>(-1);
  const deckMediaRef = useRef<Record<DeckId, { gen: number; src: string | null }>>({
    A: { gen: -1, src: null },
    B: { gen: -1, src: null },
  });
  const [lockscreenArtSrc, setLockscreenArtSrc] = useState<string | null>(null);
  const [lockscreenArtMime, setLockscreenArtMime] = useState<string>('image/jpeg');
  const [onlineRecoveryNonce, setOnlineRecoveryNonce] = useState(0);

  const markLoadedDeckGen = (gen: number) => {
    loadedDeckGenRef.current = gen;
    setLoadedDeckGen(gen);
  };

  const bindDeckMedia = (deckId: DeckId, src: string | null, gen: number) => {
    deckMediaRef.current[deckId] = { gen, src };
    if (deckId === activeDeckRef.current) {
      markLoadedDeckGen(gen);
    }
  };

  const clearDeckMedia = (deckId: DeckId) => {
    deckMediaRef.current[deckId] = { gen: -1, src: null };
    if (deckId === activeDeckRef.current) {
      markLoadedDeckGen(-1);
    }
  };

  const clearAllDeckMedia = () => {
    deckMediaRef.current.A = { gen: -1, src: null };
    deckMediaRef.current.B = { gen: -1, src: null };
    markLoadedDeckGen(-1);
  };

  const isDeckEventForActiveGeneration = (
    deckId: DeckId,
    el: HTMLAudioElement | null,
    expectedGen = useMusicPlayerStore.getState().generation,
  ): boolean => {
    if (deckId !== activeDeckRef.current) return false;
    const bound = deckMediaRef.current[deckId];
    if (bound.gen !== expectedGen || loadedDeckGenRef.current !== expectedGen) return false;
    if (!bound.src) return false;
    if (el && el.getAttribute('src') !== bound.src) return false;
    return true;
  };

  const activeObjectUrlRef = useRef<string | null>(null);
  const standbyStateRef = useRef<StandbyDeckState | null>(null);
  const promotedEntryIdRef = useRef<string | null>(null);
  const crossfadeTimerRef = useRef<number | null>(null);
  const crossfadingEntryIdRef = useRef<string | null>(null);
  const sleepFadeMultiplierRef = useRef<number>(1);

  const preloadedNextOfflineRef = useRef<PreloadedOfflineTrack | null>(null);
  const preloadingNextEntryIdRef = useRef<string | null>(null);
  const isHandingOffRef = useRef<boolean>(false);
  const handedOffEntryIdRef = useRef<string | null>(null);
  const playInFlightGenRef = useRef<number | null>(null);
  const pendingRecoverySeekRef = useRef<{ generation: number; timeSec: number } | null>(null);
  const localBlobRecoveryGenRef = useRef<number>(-1);
  const clampedDurationRef = useRef<{ gen: number; durationSec: number } | null>(null);
  const earlyEndedGenRef = useRef<number>(-1);
  const pendingListeningEventsRef = useRef<RecordMusicEventInput[]>([]);

  const refreshedForGenRef = useRef<number>(-1);
  const preResolvedNextIdRef = useRef<string | null>(null);
  const warmup = useRef<AbortController | null>(null);
  const upcomingId = (userQueue[0] ?? contextQueue[0])?.entry_id;
  useEffect(() => () => {
    warmup.current?.abort();
    warmup.current = null;
    preResolvedNextIdRef.current = null;
  }, [generation, upcomingId, localOnly, offlineModeManual, safeModeEnabled, repeat, sleepTimerMode, connectMode]);
  const lastCheckpointAtRef = useRef<number>(0);
  const audibleSecondsRef = useRef<number>(0);
  const lastTimeTickRef = useRef<number>(0);
  const completedEntryRef = useRef<string | null>(null);
  const bufferingTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const offlineSkipCountRef = useRef<number>(0);
  const lastObservedOfflineRevRef = useRef<{ entryId: string | null; rev: number }>({
    entryId: null,
    rev: 0,
  });
  const hadOfflineForEntryRef = useRef<{ entryId: string | null; hadOffline: boolean }>({
    entryId: null,
    hadOffline: false,
  });

  const getDeckEl = (id: DeckId): HTMLAudioElement | null =>
    id === 'A' ? deckARef.current : deckBRef.current;

  const getActiveEl = (): HTMLAudioElement | null => getDeckEl(activeDeckRef.current);
  const getStandbyDeckId = (): DeckId => (activeDeckRef.current === 'A' ? 'B' : 'A');

  const setDeckElementSrc = (el: HTMLAudioElement | null, url: string | null): void => {
    if (!el) return;
    if (!url) {
      if (el.hasAttribute('src')) {
        el.removeAttribute('src');
        el.load();
      }
      return;
    }
    if (el.getAttribute('src') !== url) {
      el.src = url;
    }
  };

  const setDeckSrc = (id: DeckId, src: string | null) => {
    setDeckElementSrc(getDeckEl(id), src);
    if (id === 'A') setDeckASrc(src);
    else setDeckBSrc(src);
  };

  const flushPendingListeningEvents = () => {
    if (pendingListeningEventsRef.current.length === 0) return;
    const batch = pendingListeningEventsRef.current.splice(0, pendingListeningEventsRef.current.length);
    for (const ev of batch) {
      void recordMusicListeningEvent(ev);
    }
  };

  const enqueueOrRecordListeningEvent = (input: RecordMusicEventInput) => {
    if (isDocumentHidden()) {
      if (pendingListeningEventsRef.current.length >= 200) {
        pendingListeningEventsRef.current.shift();
      }
      pendingListeningEventsRef.current.push(input);
      return;
    }
    void recordMusicListeningEvent(input);
  };

  const clearPreloadedNextOffline = () => {
    const prev = preloadedNextOfflineRef.current;
    preloadedNextOfflineRef.current = null;
    preloadingNextEntryIdRef.current = null;
    if (prev?.url) {
      URL.revokeObjectURL(prev.url);
    }
  };

  const activePlaybackRate =
    currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter')
      ? (spokenSpeedByEntity[currentEntry.ref?.id || currentEntry.entry_id] ?? 1)
      : musicPlaybackRate;

  const ensureAudioGraphIfNeeded = () => {
    const ios = isIosWebKit();
    const dspRequired = needsWebAudioDsp(
      { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
      crossfadeSeconds,
      immersiveSpectrum,
      ios,
    );
    // Protect native iOS Safari background playback when active DSP is not engaged
    if (ios && !dspRequired) {
      return null;
    }
    if (!graphRef.current) {
      graphRef.current = new MusicAudioGraph();
      activeGraphSingleton = graphRef.current;
    }
    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (deckA && deckB && !graphRef.current.isInitialized()) {
      const ok = graphRef.current.init(deckA, deckB);
      if (ok) {
        const gA = activeDeckRef.current === 'A' ? 1 : 0;
        const gB = activeDeckRef.current === 'B' ? 1 : 0;
        graphRef.current.setDeckGains(gA, gB, 0);
      }
    }
    return graphRef.current.isInitialized() ? graphRef.current : null;
  };

  const applyVolumeAndMaster = (sleepMul = sleepFadeMultiplierRef.current) => {
    const baseVol = muted ? 0 : Math.max(0, Math.min(1, volume));
    const effective = baseVol * Math.max(0, Math.min(1, sleepMul));
    const graph = graphRef.current;
    if (graph?.isInitialized()) {
      graph.setMasterGain(effective, 0.02);
      if (deckARef.current) deckARef.current.volume = 1;
      if (deckBRef.current) deckBRef.current.volume = 1;
    } else {
      const activeEl = getActiveEl();
      if (activeEl) activeEl.volume = effective;
    }
  };

  const cancelCrossfade = () => {
    if (crossfadeTimerRef.current !== null) {
      window.clearInterval(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    crossfadingEntryIdRef.current = null;
  };

  const clearStandby = () => {
    const prev = standbyStateRef.current;
    standbyStateRef.current = null;
    const standbyId = getStandbyDeckId();
    deckMediaRef.current[standbyId] = { gen: -1, src: null };
    const standbyEl = getDeckEl(standbyId);
    if (standbyEl) {
      standbyEl.pause();
    }
    setDeckSrc(standbyId, null);
    if (prev?.isObjectUrl) {
      URL.revokeObjectURL(prev.url);
    }
  };

  function readyRemoteSource(entry: MusicQueueEntry): string | null {
    if (entry.catalogOccurrence) {
      return matchesOccurrence(entry) ? readyStreamUrl(entry.catalogOccurrence) : null;
    }
    const recId = entry.recording_id;
    const rec = recId ? useMusicStore.getState().recordings[recId] : undefined;
    if (entry.kind === 'episode' && entry.ref) {
      return getEpisodeStreamUrl(entry.ref.provider, entry.ref.id);
    }

    const remoteSongRef = entry.kind === 'song' && entry.ref && entry.ref.provider !== 'device' ? entry.ref : null;
    const cachedAccess = getCachedPreResolvedAccess(entry, remoteSongRef?.id ?? rec?.source_ref?.external_id ?? null);
    const rawStreamKey =
      remoteSongRef?.id ||
      rec?.track_id ||
      rec?.source_ref?.external_id ||
      (entry.ref && entry.ref.provider !== 'device' ? entry.ref.id : recId) ||
      entry.entry_id;
    const streamKey = rawStreamKey.startsWith('rec:youtube_music:')
      ? rawStreamKey.slice('rec:youtube_music:'.length)
      : rawStreamKey;
    return cachedAccess?.stream_path || getStreamAudioUrl(streamKey);
  }

  const resolveEntryAudioSource = async (
    entry: MusicQueueEntry,
    signal?: AbortSignal,
  ): Promise<{ url: string; isObjectUrl: boolean; playbackSource: 'offline_blob' | 'remote_stream' } | null> => {
    const recId = entry.recording_id;
    const musicState = useMusicStore.getState();
    const rec = recId ? musicState.recordings[recId] : undefined;
    const candidateOffline = recId ? musicState.offlineIndex[recId] : undefined;
    const offEntry = recordingMatchesQueueSource(entry, rec) && offlineAudioMatchesQueueSource(entry, candidateOffline)
      ? candidateOffline : undefined;
    const epRec =
      entry.kind === 'episode' && entry.ref?.id
        ? useMusicStore.getState().podcastEpisodes[entry.ref.id]
        : undefined;

    const blobKey = offEntry?.blob_key || epRec?.offline_blob_key || null;
    if (blobKey) {
      const stored = await getAudioBlob(blobKey).catch(() => undefined);
      if (stored?.blob) {
        const normalizedBlob = await patchFragmentedMp4BlobIfNeeded(stored.blob);
        return {
          url: URL.createObjectURL(normalizedBlob),
          isObjectUrl: true,
          playbackSource: 'offline_blob',
        };
      }
    }

    if (localOnlyRef.current || useMusicPreferencesStore.getState().offlineModeManual) {
      return null;
    }

    if (entry.catalogOccurrence && !matchesOccurrence(entry)) throw new Error('catalog_recording_changed');
    const url = readyRemoteSource(entry) ?? (entry.catalogOccurrence
      ? await verifiedStreamUrl(entry.catalogOccurrence, false, signal) : null);
    return url ? { url, isObjectUrl: false, playbackSource: 'remote_stream' } : null;
  };

  const preloadNextOfflineBlob = async (nextEntry: MusicQueueEntry) => {
    if (safeModeEnabled) return;
    if (preloadedNextOfflineRef.current?.entryId === nextEntry.entry_id) return;
    if (preloadingNextEntryIdRef.current === nextEntry.entry_id) return;

    const recId = nextEntry.recording_id ?? null;
    const musicState = useMusicStore.getState();
    const candidateOffline = recId ? musicState.offlineIndex[recId] : undefined;
    const offEntry = recordingMatchesQueueSource(nextEntry, recId ? musicState.recordings[recId] : undefined) &&
      offlineAudioMatchesQueueSource(nextEntry, candidateOffline) ? candidateOffline : undefined;
    const epRec =
      nextEntry.kind === 'episode' && nextEntry.ref?.id
        ? musicState.podcastEpisodes[nextEntry.ref.id]
        : undefined;
    const blobKey = offEntry?.blob_key || epRec?.offline_blob_key || null;
    if (!blobKey) return;

    const expectedEntryId = nextEntry.entry_id;
    const expectedRev = recId ? (musicState.offlineAudioRevisionByRecording[recId] ?? 0) : 0;
    preloadingNextEntryIdRef.current = expectedEntryId;

    const stored = await getAudioBlob(blobKey).catch(() => undefined);
    const latestPlayer = useMusicPlayerStore.getState();
    const latestNext = latestPlayer.userQueue[0] || latestPlayer.contextQueue[0] || null;
    const latestRev = recId
      ? (useMusicStore.getState().offlineAudioRevisionByRecording[recId] ?? 0)
      : 0;
    const locked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current);

    if (
      !stored?.blob ||
      locked ||
      preloadingNextEntryIdRef.current !== expectedEntryId ||
      latestNext?.entry_id !== expectedEntryId ||
      latestRev !== expectedRev
    ) {
      if (preloadingNextEntryIdRef.current === expectedEntryId) {
        preloadingNextEntryIdRef.current = null;
      }
      return;
    }

    const normalizedBlob = await patchFragmentedMp4BlobIfNeeded(stored.blob);
    const url = URL.createObjectURL(normalizedBlob);
    const prev = preloadedNextOfflineRef.current;
    preloadedNextOfflineRef.current = {
      entryId: expectedEntryId,
      recordingId: recId,
      url,
      offlineRev: expectedRev,
    };
    preloadingNextEntryIdRef.current = null;
    if (prev?.url && prev.url !== url) {
      URL.revokeObjectURL(prev.url);
    }
  };

  // 1. Rehydrate last_player_session ONCE on boot (ALWAYS paused, never under Safe Mode)
  useEffect(() => {
    if (!safeModeEnabled) {
      void rehydrateLastSession(false);
    }
  }, [safeModeEnabled, rehydrateLastSession]);

  // 1b. Flush deferred listening events when returning to visible or on pagehide
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        flushPendingListeningEvents();
      }
    };
    const handlePageHide = () => {
      flushPendingListeningEvents();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  // 1c. Cleanup crossfade timer and preloaded offline blob on unmount
  useEffect(() => {
    return () => {
      cancelCrossfade();
      clearPreloadedNextOffline();
      if (bufferingTimerRef.current !== null) window.clearTimeout(bufferingTimerRef.current);
      if (stallTimerRef.current !== null) window.clearTimeout(stallTimerRef.current);
    };
  }, []);

  // 1d. Revoke preloaded next offline blob when next queue entry, offline revision, or Safe Mode changes
  const nextQueueEntry = userQueue[0] || contextQueue[0] || null;
  const nextQueueEntryId = nextQueueEntry?.entry_id ?? null;
  const nextQueueRecId = nextQueueEntry?.recording_id ?? null;
  const nextQueueOfflineRev = nextQueueRecId
    ? (offlineAudioRevisionByRecording[nextQueueRecId] ?? 0)
    : 0;

  useEffect(() => {
    if (safeModeEnabled) {
      clearPreloadedNextOffline();
      return;
    }
    const preloaded = preloadedNextOfflineRef.current;
    if (
      preloaded &&
      (preloaded.entryId !== nextQueueEntryId || preloaded.offlineRev !== nextQueueOfflineRev)
    ) {
      clearPreloadedNextOffline();
    } else if (
      preloadingNextEntryIdRef.current &&
      preloadingNextEntryIdRef.current !== nextQueueEntryId
    ) {
      preloadingNextEntryIdRef.current = null;
    }
  }, [nextQueueEntryId, nextQueueOfflineRev, safeModeEnabled]);

  // 2. Register synchronous Safe Mode teardown cleanup for BOTH decks & Web Audio graph
  useEffect(() => {
    return registerMusicSafetyCleanup(() => {
      cancelCrossfade();
      clearPreloadedNextOffline();
      isHandingOffRef.current = false;
      handedOffEntryIdRef.current = null;
      playInFlightGenRef.current = null;
      pendingRecoverySeekRef.current = null;
      localBlobRecoveryGenRef.current = -1;
      pendingListeningEventsRef.current = [];
      clearAllDeckMedia();
      for (const el of [deckARef.current, deckBRef.current]) {
        if (el) {
          el.pause();
          setDeckElementSrc(el, null);
        }
      }
      if (bufferingTimerRef.current !== null) {
        window.clearTimeout(bufferingTimerRef.current);
        bufferingTimerRef.current = null;
      }
      if (stallTimerRef.current !== null) {
        window.clearTimeout(stallTimerRef.current);
        stallTimerRef.current = null;
      }
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
      if (standbyStateRef.current?.isObjectUrl) {
        URL.revokeObjectURL(standbyStateRef.current.url);
      }
      standbyStateRef.current = null;
      promotedEntryIdRef.current = null;
      graphRef.current?.suspend();
      setDeckASrc(null);
      setDeckBSrc(null);
      setLockscreenArtSrc(null);
      publishPlaybackTime(0);
    });
  }, []);

  // 3. Enforce audio focus exclusivity with `<video>` (without touching video-player/*)
  useEffect(() => {
    return attachMusicPlaybackFocusCoordinator({
      onExternalAudibleMedia: () => {
        cancelCrossfade();
        for (const el of [deckARef.current, deckBRef.current]) {
          if (el && !el.paused) el.pause();
        }
        if (useMusicPlayerStore.getState().status === 'playing') {
          setPlaying(false);
        }
      },
    });
  }, [setPlaying]);

  // 4. Sync DSP Preferences (EQ 5-band, mono, L/R balance, LUFS loudness) in real time
  useEffect(() => {
    const graph = ensureAudioGraphIfNeeded();
    if (!graph) return;
    const lufs =
      activeTelemetry?.saved_file?.integrated_lufs ?? activeTelemetry?.source?.integrated_lufs ?? null;
    const truePeak =
      activeTelemetry?.saved_file?.true_peak_db ?? activeTelemetry?.source?.true_peak_db ?? null;
    graph.syncPreferences(
      { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
      lufs,
      truePeak,
    );
  }, [
    eqEnabled,
    eqBands,
    monoAudio,
    balance,
    loudnessMode,
    crossfadeSeconds,
    immersiveSpectrum,
    activeTelemetry,
  ]);

  // 4b. Apply local audio output device (`setSinkId`) to both decks when supported
  useEffect(() => {
    for (const el of [deckARef.current, deckBRef.current]) {
      const sinkEl = el as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
      if (sinkEl && typeof sinkEl.setSinkId === 'function') {
        void sinkEl.setSinkId(preferredSinkId || '').catch(() => undefined);
      }
    }
  }, [preferredSinkId]);

  // 5. Sleep Timer duration watchdog with 3-second smooth cosine fade-out (Plan 3 §4.2)
  useEffect(() => {
    if (sleepTimerMode !== 'duration' || !sleepTimerEndsAt) {
      sleepFadeMultiplierRef.current = 1;
      applyVolumeAndMaster(1);
      return;
    }

    const tick = () => {
      const remainingSec = (sleepTimerEndsAt - Date.now()) / 1000;
      if (remainingSec <= 0) {
        sleepFadeMultiplierRef.current = 1;
        setPlaying(false);
        useMusicPlayerStore.getState().setSleepTimer('off');
        applyVolumeAndMaster(1);
        return;
      }
      if (remainingSec <= 3) {
        const gain = computeSleepFadeGain(remainingSec, 3);
        sleepFadeMultiplierRef.current = gain;
        applyVolumeAndMaster(gain);
      } else if (sleepFadeMultiplierRef.current !== 1) {
        sleepFadeMultiplierRef.current = 1;
        applyVolumeAndMaster(1);
      }
    };

    tick();
    const id = window.setInterval(tick, 150);
    return () => window.clearInterval(id);
  }, [sleepTimerMode, sleepTimerEndsAt, setPlaying]);

  // MediaSession artwork can change during playback without reopening the audio source.
  useEffect(() => {
    let active = true;
    const key = selectedArtwork && extractIdbCoverKey(selectedArtwork);
    if (key) {
      void getCoverBlob(key).then(async (stored) => {
        if (!stored?.blob) return;
        const dataUrl = await blobToDataUrl(stored.blob);
        if (active) {
          setLockscreenArtMime(stored.mime_type || 'image/jpeg');
          setLockscreenArtSrc(dataUrl);
        }
      }).catch(() => undefined);
    } else {
      setLockscreenArtMime('image/jpeg');
      setLockscreenArtSrc(selectedArtwork);
    }
    return () => { active = false; };
  }, [selectedArtwork, artworkRevision]);

  function startDeckPlayback(el: HTMLAudioElement, generation: number, retryAbort = true) {
    const src = el.getAttribute('src');
    const isCurrent = () => useMusicPlayerStore.getState().generation === generation &&
      el === getActiveEl() && el.getAttribute('src') === src;
    playInFlightGenRef.current = generation;
    el.play()
      .then(() => {
        if (!isCurrent()) return;
        if (playInFlightGenRef.current === generation) {
          playInFlightGenRef.current = null;
        }
        const latest = useMusicPlayerStore.getState();
        if (latest.generation === generation) {
          if (latest.status === 'paused' || latest.status === 'idle' || latest.status === 'ended') {
            el.pause();
          } else {
            setStatus('playing', null);
          }
        }
      })
      .catch((err) => {
        if (!isCurrent() || playInFlightGenRef.current !== generation) return;
        playInFlightGenRef.current = null;
        const latest = useMusicPlayerStore.getState();
        if (latest.status !== 'resolving' && latest.status !== 'playing' && latest.status !== 'buffering') return;
        const errName = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
        // A source change can abort play after canplay already fired. Retry only
        // for the same native element, generation and outstanding play intent.
        if (errName === 'AbortError' && retryAbort && el.paused && !el.error &&
            !latest.progressiveContext?.waiting && latest.connectMode !== 'remote_controlling') {
          startDeckPlayback(el, generation, false);
          return;
        }
        if (errName !== 'NotAllowedError') {
          // Media errors are handled by onError, including one lease refresh.
          if (!el.error && el.paused) setStatus('error', 'stream_playback_error');
          return;
        }
        setStatus('paused', null);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('imagex:music-autoplay-blocked'));
        }
      });
  }

  // Zustand publishes synchronously inside the tap handler. Use the existing native
  // element before returning to WebKit, without waiting for React effects or artwork.
  useEffect(() => {
    if (!isIosWebKit()) return;
    return useMusicPlayerStore.subscribe((next, prev) => {
      const entry = next.currentEntry;
      if (!entry || next.connectMode === 'remote_controlling' || next.progressiveContext?.waiting ||
          (next.status !== 'resolving' && next.status !== 'playing') ||
          (next.generation === prev.generation && prev.status !== 'paused') ||
          (navigator.userActivation && !navigator.userActivation.isActive) ||
          selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current)) return;
      const el = getActiveEl();
      if (!el || playInFlightGenRef.current === next.generation) return;
      const deck = activeDeckRef.current;
      if (!isDeckEventForActiveGeneration(deck, el, next.generation)) {
        const library = useMusicStore.getState();
        if (next.generation === prev.generation || localOnlyRef.current ||
            useMusicPreferencesStore.getState().offlineModeManual ||
            (entry.recording_id && library.offlineIndex[entry.recording_id]) ||
            (entry.kind === 'episode' && entry.ref && library.podcastEpisodes[entry.ref.id]?.offline_blob_key)) return;
        const url = readyRemoteSource(entry);
        if (!url) return;
        if (el.getAttribute('src') === url) el.currentTime = 0;
        setDeckSrc(deck, url);
        bindDeckMedia(deck, url, next.generation);
      }
      claimAudioFocusForMusic();
      void ensureAudioGraphIfNeeded()?.resumeIfSuspended();
      applyVolumeAndMaster();
      startDeckPlayback(el, next.generation);
    });
  }, [volume, muted, eqEnabled, eqBands, monoAudio, balance, loudnessMode, crossfadeSeconds, immersiveSpectrum]);

  // 6. Resolve audio source when currentEntry/generation changes
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    cancelCrossfade();
    clearWaitTimers();
    refreshedForGenRef.current = -1;
    localBlobRecoveryGenRef.current = -1;
    clampedDurationRef.current = null;
    earlyEndedGenRef.current = -1;
    pendingRecoverySeekRef.current = null;
    preResolvedNextIdRef.current = null;
    audibleSecondsRef.current = 0;
    lastTimeTickRef.current = 0;
    completedEntryRef.current = null;

    async function load() {
      if (!currentEntry || safeModeEnabled) {
        cancelCrossfade();
        clearStandby();
        clearPreloadedNextOffline();
        clearAllDeckMedia();
        isHandingOffRef.current = false;
        handedOffEntryIdRef.current = null;
        playInFlightGenRef.current = null;
        for (const el of [deckARef.current, deckBRef.current]) {
          if (el) {
            el.pause();
            setDeckElementSrc(el, null);
          }
        }
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
          activeObjectUrlRef.current = null;
        }
        setDeckASrc(null);
        setDeckBSrc(null);
        publishPlaybackTime(0);
        return;
      }

      // If this entry was JUST handed off synchronously in onEnded on the active deck, sync metadata/artwork only!
      if (handedOffEntryIdRef.current === currentEntry.entry_id) {
        handedOffEntryIdRef.current = null;
        const activeId = activeDeckRef.current;
        const activeUrl =
          deckMediaRef.current[activeId].src ??
          getDeckEl(activeId)?.getAttribute('src') ??
          (activeId === 'A' ? deckASrc : deckBSrc);
        bindDeckMedia(activeId, activeUrl, generation);
        const offEntry = currentEntry.recording_id
          ? useMusicStore.getState().offlineIndex[currentEntry.recording_id]
          : undefined;
        setPlaybackMeta({
          playbackSource: 'offline_blob',
          activeTelemetry: offEntry?.telemetry ?? null,
          durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
        });
        return;
      }

      // If this entry was JUST promoted seamlessly from standby deck (Crossfade or Gapless), keep playing!
      if (promotedEntryIdRef.current === currentEntry.entry_id) {
        promotedEntryIdRef.current = null;
        const activeId = activeDeckRef.current;
        const activeUrl =
          deckMediaRef.current[activeId].src ??
          getDeckEl(activeId)?.getAttribute('src') ??
          (activeId === 'A' ? deckASrc : deckBSrc);
        bindDeckMedia(activeId, activeUrl, generation);
        const offEntry = currentEntry.recording_id
          ? useMusicStore.getState().offlineIndex[currentEntry.recording_id]
          : undefined;
        setPlaybackMeta({
          activeTelemetry: offEntry?.telemetry ?? null,
        });
        return;
      }

      clearStandby();
      const prevObjUrl = activeObjectUrlRef.current;
      activeObjectUrlRef.current = null;
      publishPlaybackTime(0);
      setPlaybackMeta({
        durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
      });

      if (loadedDeckGenRef.current !== generation) getActiveEl()?.pause();
      let resolved;
      try {
        resolved = await resolveEntryAudioSource(currentEntry, controller.signal);
      } catch {
        if (!cancelled && useMusicPlayerStore.getState().generation === generation) {
          clearDeckMedia(activeDeckRef.current);
          setDeckSrc(activeDeckRef.current, null);
          setStatus('error', 'stream_playback_error');
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        return;
      }
      if (cancelled || useMusicPlayerStore.getState().generation !== generation) {
        if (resolved?.isObjectUrl) URL.revokeObjectURL(resolved.url);
        return;
      }

      if (!resolved) {
        // Offline manual mode: skip unavailable tracks with hard cycle guard (prevents repeat=all freeze!)
        offlineSkipCountRef.current += 1;
        const ps = useMusicPlayerStore.getState();
        const maxSkips = Math.min(12, ps.userQueue.length + ps.contextQueue.length + 1);
        const next = offlineSkipCountRef.current <= maxSkips ? nextTrack(false) : null;
        if (!next || offlineSkipCountRef.current > maxSkips) {
          offlineSkipCountRef.current = 0;
          clearDeckMedia(activeDeckRef.current);
          setStatus('paused', 'offline_unavailable');
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        return;
      }

      offlineSkipCountRef.current = 0;

      if (resolved.isObjectUrl) {
        activeObjectUrlRef.current = resolved.url;
      }

      const activeId = activeDeckRef.current;
      deckMediaRef.current[activeId] = { gen: -1, src: null };
      setDeckSrc(activeId, resolved.url);
      if (playInFlightGenRef.current !== null && playInFlightGenRef.current !== generation) {
        playInFlightGenRef.current = null;
      }
      bindDeckMedia(activeId, resolved.url, generation);
      if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
      const curState = useMusicPlayerStore.getState();
      if (curState.errorCode === 'offline_unavailable') {
        setStatus(curState.status, null);
      }

      const offEntry = currentEntry.recording_id
        ? useMusicStore.getState().offlineIndex[currentEntry.recording_id]
        : undefined;
      setPlaybackMeta({
        playbackSource: resolved.playbackSource,
        activeTelemetry: resolved.playbackSource === 'offline_blob' ? (offEntry?.telemetry ?? null) : null,
        durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
      });

      const graph = graphRef.current;
      if (graph?.isInitialized()) {
        graph.setDeckGains(activeId === 'A' ? 1 : 0, activeId === 'B' ? 1 : 0, 0);
      }

    }

    void load();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [currentEntry?.entry_id, generation, safeModeEnabled, onlineRecoveryNonce]);

  // 6b. React to in-place offline audio replacement vs offline removal for the active track
  const currentEntryRecId = currentEntry?.recording_id ?? null;
  const currentOfflineRev = currentEntryRecId
    ? (offlineAudioRevisionByRecording[currentEntryRecId] ?? 0)
    : 0;
  const hasCurrentOfflineCopy = Boolean(currentEntryRecId && offlineIndex[currentEntryRecId]);

  useEffect(() => {
    const entryId = currentEntry?.entry_id ?? null;
    if (!currentEntry || !currentEntryRecId || safeModeEnabled) {
      lastObservedOfflineRevRef.current = { entryId, rev: currentOfflineRev };
      hadOfflineForEntryRef.current = { entryId, hadOffline: hasCurrentOfflineCopy };
      return;
    }

    // Track switched: sync baseline refs (effect #6 handles initial load)
    if (lastObservedOfflineRevRef.current.entryId !== entryId) {
      lastObservedOfflineRevRef.current = { entryId, rev: currentOfflineRev };
      hadOfflineForEntryRef.current = { entryId, hadOffline: hasCurrentOfflineCopy };
      return;
    }

    const prevRev = lastObservedOfflineRevRef.current.rev;
    const prevHadOffline = hadOfflineForEntryRef.current.hadOffline;
    lastObservedOfflineRevRef.current = { entryId, rev: currentOfflineRev };
    hadOfflineForEntryRef.current = { entryId, hadOffline: hasCurrentOfflineCopy };

    // Case A: In-place replacement of offline audio for the currently loaded track
    if (currentOfflineRev > prevRev) {
      // The library item can be linked to a different catalog occurrence. Keep
      // the current deck and position when its replacement is not this source.
      if (!offlineAudioMatchesQueueSource(currentEntry, offlineIndex[currentEntryRecId])) return;
      let cancelled = false;
      const wasPlaying = useMusicPlayerStore.getState().status === 'playing';
      const snapGen = useMusicPlayerStore.getState().generation;

      cancelCrossfade();
      clearStandby();

      void (async () => {
        const resolved = await resolveEntryAudioSource(currentEntry).catch(() => null);
        if (cancelled || useMusicPlayerStore.getState().generation !== snapGen) {
          if (resolved?.isObjectUrl) URL.revokeObjectURL(resolved.url);
          return;
        }
        const prevObjUrl = activeObjectUrlRef.current;
        if (!resolved) {
          activeObjectUrlRef.current = null;
          clearDeckMedia(activeDeckRef.current);
          setDeckSrc(activeDeckRef.current, null);
          if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
          if (localOnlyRef.current || offlineModeManual) {
            setStatus('paused', 'offline_unavailable');
          }
          return;
        }

        activeObjectUrlRef.current = resolved.isObjectUrl ? resolved.url : null;
        const activeId = activeDeckRef.current;
        deckMediaRef.current[activeId] = { gen: -1, src: null };
        setDeckSrc(activeId, resolved.url);
        if (useMusicPlayerStore.getState().generation === snapGen) {
          bindDeckMedia(activeId, resolved.url, snapGen);
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);

        publishPlaybackTime(0);
        lastTimeTickRef.current = 0;
        audibleSecondsRef.current = 0;
        const activeEl = getDeckEl(activeId);
        if (activeEl) {
          try {
            activeEl.currentTime = 0;
          } catch {
            // Element metadata not ready yet; starts at 0 on reload
          }
        }

        const latestOff = useMusicStore.getState().offlineIndex[currentEntryRecId];
        const latestRec = useMusicStore.getState().recordings[currentEntryRecId];
        setPlaybackMeta({
          playbackSource: resolved.playbackSource,
          activeTelemetry: resolved.playbackSource === 'offline_blob' ? (latestOff?.telemetry ?? null) : null,
          durationSec: latestRec?.duration_ms ? latestRec.duration_ms / 1000 : (currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null),
        });

        if (wasPlaying && !safeModeEnabled && connectMode !== 'remote_controlling' && activeEl) {
          playInFlightGenRef.current = snapGen;
          activeEl.play()
            .then(() => {
              if (playInFlightGenRef.current === snapGen) playInFlightGenRef.current = null;
              const latest = useMusicPlayerStore.getState();
              if (latest.generation === snapGen) {
                if (latest.status === 'paused' || latest.status === 'idle' || latest.status === 'ended') {
                  activeEl.pause();
                } else {
                  setStatus('playing', null);
                }
              }
            })
            .catch((err) => {
              if (playInFlightGenRef.current === snapGen) playInFlightGenRef.current = null;
              const errName = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
              if (errName === 'AbortError') return;
              if (useMusicPlayerStore.getState().generation === snapGen) {
                setStatus('paused', null);
              }
              if (errName === 'NotAllowedError' && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('imagex:music-autoplay-blocked'));
              }
            });
        }
      })();

      return () => {
        cancelled = true;
      };
    }

    // Case B: Offline copy was removed while loaded — in offlineOnly, pause without auto-skip
    if (prevHadOffline && !hasCurrentOfflineCopy && (localOnlyRef.current || offlineModeManual)) {
      cancelCrossfade();
      clearStandby();
      const activeId = activeDeckRef.current;
      clearDeckMedia(activeId);
      const activeEl = getDeckEl(activeId);
      if (activeEl) {
        activeEl.pause();
      }
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
      setDeckSrc(activeId, null);
      setStatus('paused', 'offline_unavailable');
    }
  }, [
    currentEntry?.entry_id,
    currentEntryRecId,
    currentOfflineRev,
    hasCurrentOfflineCopy,
    localOnly,
    offlineModeManual,
    safeModeEnabled,
    connectMode,
    setPlaybackMeta,
    setStatus,
  ]);

  // 6c. Lightweight offline/online transition guard:
  // - Returning online: reload if current track is paused with offline_unavailable and no activeSrc
  // - Entering offline mode: only pause/skip when active track is a remote_stream
  useEffect(() => {
    if (safeModeEnabled) return;
    const ps = useMusicPlayerStore.getState();
    if (!localOnly && !offlineModeManual) {
      const activeId = activeDeckRef.current;
      const activeSrc = activeId === 'A' ? deckASrc : deckBSrc;
      if (ps.currentEntry && ps.errorCode === 'offline_unavailable' && !activeSrc) {
        setOnlineRecoveryNonce((n) => n + 1);
      }
      return;
    }
    if (!ps.currentEntry || ps.playbackSource !== 'remote_stream') return;

    cancelCrossfade();
    clearStandby();
    const activeId = activeDeckRef.current;
    clearDeckMedia(activeId);
    const activeEl = getDeckEl(activeId);
    if (activeEl) {
      activeEl.pause();
    }
    setDeckSrc(activeId, null);
    offlineSkipCountRef.current += 1;
    const maxSkips = Math.min(12, ps.userQueue.length + ps.contextQueue.length + 1);
    const next = offlineSkipCountRef.current <= maxSkips ? nextTrack(false) : null;
    if (!next || offlineSkipCountRef.current > maxSkips) {
      offlineSkipCountRef.current = 0;
      setStatus('paused', 'offline_unavailable');
    }
  }, [localOnly, offlineModeManual, safeModeEnabled, nextTrack, setStatus]);

  // 7. Sync volume, muted, playbackRate, and play/pause intent on active deck
  useEffect(() => {
    const activeId = activeDeckRef.current;
    const el = getDeckEl(activeId);
    const bound = deckMediaRef.current[activeId];
    const activeSrc = bound.gen === generation ? bound.src : (activeId === 'A' ? deckASrc : deckBSrc);
    const latest = useMusicPlayerStore.getState();
    if (!el || generation !== latest.generation || status !== latest.status) return;

    applyVolumeAndMaster();
    el.playbackRate = activePlaybackRate;
    if ('preservesPitch' in el) {
      (el as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
    }

    if (!activeSrc || safeModeEnabled || connectMode === 'remote_controlling') {
      cancelCrossfade();
      el.pause();
      const standbyEl = getDeckEl(getStandbyDeckId());
      if (standbyEl && !standbyEl.paused) standbyEl.pause();
      return;
    }

    if (el.getAttribute('src') !== activeSrc) {
      setDeckElementSrc(el, activeSrc);
    }

    if (status === 'playing' || status === 'resolving') {
      if (loadedDeckGen === generation && isDeckEventForActiveGeneration(activeId, el, generation)) {
        claimAudioFocusForMusic();
        const graph = ensureAudioGraphIfNeeded();
        if (graph) {
          void graph.resumeIfSuspended();
          const lufs =
            activeTelemetry?.saved_file?.integrated_lufs ?? activeTelemetry?.source?.integrated_lufs ?? null;
          const truePeak =
            activeTelemetry?.saved_file?.true_peak_db ?? activeTelemetry?.source?.true_peak_db ?? null;
          graph.syncPreferences(
            { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
            lufs,
            truePeak,
          );
          graph.setDeckGains(activeId === 'A' ? 1 : 0, activeId === 'B' ? 1 : 0, 0.01);
        }
        if (el.paused && playInFlightGenRef.current !== generation) {
          startDeckPlayback(el, generation);
        }
      }
    } else if (status === 'paused' || status === 'idle' || status === 'ended') {
      el.pause();
      const standbyEl = getDeckEl(getStandbyDeckId());
      if (standbyEl && !standbyEl.paused) standbyEl.pause();
    }
  }, [deckASrc, deckBSrc, loadedDeckGen, status, volume, muted, activePlaybackRate, safeModeEnabled, connectMode, generation, setStatus]);

  // 8. Apply explicit seek requests
  useEffect(() => {
    if (seekRequestSec === null) return;
    const el = getActiveEl();
    if (el) {
      try {
        el.currentTime = seekRequestSec;
        publishPlaybackTime(seekRequestSec);
        lastTimeTickRef.current = seekRequestSec;
      } catch {
        // Element not ready yet
      }
    }
    clearSeekRequest();
  }, [seekRequestSec, seekRequestNonce, clearSeekRequest]);

  // 9. Wire single MediaSession stack via video-player/engine/useMediaSession.ts (iOS spoken rule!)
  useMusicMediaSession({
    entry: currentEntry,
    active: Boolean(currentEntry && !safeModeEnabled && connectMode !== 'remote_controlling'),
    isPlaying: status === 'playing' || status === 'resolving' || status === 'buffering',
    artworkSrc: lockscreenArtSrc,
    artworkMime: lockscreenArtMime,
    currentTimeSec: latestTimeSec,
    durationSec,
    playbackRate: activePlaybackRate,
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onSeekTo: (sec) => requestSeek(sec),
    onPreviousTrack: () => {
      previousTrack(getActiveEl()?.currentTime || 0);
    },
    onNextTrack: () => {
      if (currentEntry && currentEntry.kind === 'song' && audibleSecondsRef.current <= 15 && audibleSecondsRef.current > 0.5) {
        enqueueOrRecordListeningEvent({
          entry: currentEntry,
          localEntityId: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
          artistNames: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
          kind: 'early_skip',
          playedMs: Math.round(audibleSecondsRef.current * 1000),
          durationMs: currentEntry.duration_ms,
        });
      }
      nextTrack(false);
    },
    onSeekOffset: (deltaSec) => {
      const cur = getActiveEl()?.currentTime || 0;
      const max = durationSec && durationSec > 0 ? durationSec : cur + Math.max(0, deltaSec);
      requestSeek(Math.max(0, Math.min(max, cur + deltaSec)));
    },
  });

  const clearWaitTimers = () => {
    if (bufferingTimerRef.current !== null) {
      window.clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    setStalledSince(null);
  };

  const preloadNextOnStandby = async (nextEntry: MusicQueueEntry) => {
    if (standbyStateRef.current?.entryId === nextEntry.entry_id) return;
    const snapGen = useMusicPlayerStore.getState().generation;
    const resolved = await resolveEntryAudioSource(nextEntry).catch(() => null);
    if (!resolved) return;
    const latestPlayer = useMusicPlayerStore.getState();
    const latestNext = latestPlayer.userQueue[0] || latestPlayer.contextQueue[0] || null;
    const locked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current);
    if (locked || latestPlayer.generation !== snapGen || latestNext?.entry_id !== nextEntry.entry_id) {
      if (resolved.isObjectUrl) URL.revokeObjectURL(resolved.url);
      return;
    }

    const standbyId = getStandbyDeckId();
    const prev = standbyStateRef.current;
    if (prev?.isObjectUrl) URL.revokeObjectURL(prev.url);

    standbyStateRef.current = {
      entryId: nextEntry.entry_id,
      url: resolved.url,
      isObjectUrl: resolved.isObjectUrl,
      ready: false,
      playbackSource: resolved.playbackSource,
    };
    setDeckSrc(standbyId, resolved.url);
    const standbyEl = getDeckEl(standbyId);
    if (standbyEl) {
      standbyEl.preload = 'auto';
      standbyEl.load();
    }
  };

  const promoteStandbyToActive = (nextEntry: MusicQueueEntry) => {
    const oldDeckId = activeDeckRef.current;
    const oldEl = getDeckEl(oldDeckId);
    const newDeckId = getStandbyDeckId();
    const standby = standbyStateRef.current;
    const promotedUrl = standby?.url ?? getDeckEl(newDeckId)?.getAttribute('src') ?? null;

    deckMediaRef.current[oldDeckId] = { gen: -1, src: null };
    if (oldEl) oldEl.pause();
    const oldObjUrl = activeObjectUrlRef.current;
    activeObjectUrlRef.current = standby?.isObjectUrl ? standby.url : null;
    standbyStateRef.current = null;
    setDeckSrc(oldDeckId, null);
    if (oldObjUrl) URL.revokeObjectURL(oldObjUrl);

    activeDeckRef.current = newDeckId;
    promotedEntryIdRef.current = nextEntry.entry_id;

    const graph = graphRef.current;
    if (graph?.isInitialized()) {
      graph.setDeckGains(newDeckId === 'A' ? 1 : 0, newDeckId === 'B' ? 1 : 0, 0);
    } else {
      applyVolumeAndMaster();
    }

    nextTrack(true);
    const expectedGen = useMusicPlayerStore.getState().generation;
    bindDeckMedia(newDeckId, promotedUrl, expectedGen);
  };

  const beginDualDeckCrossfade = (nextEntry: MusicQueueEntry, durationSeconds: number) => {
    const outDeckId = activeDeckRef.current;
    const inDeckId = getStandbyDeckId();
    const outEl = getDeckEl(outDeckId);
    const inEl = getDeckEl(inDeckId);
    if (!outEl || !inEl) return;

    const startGen = useMusicPlayerStore.getState().generation;
    cancelCrossfade();
    crossfadingEntryIdRef.current = nextEntry.entry_id;
    const graph = ensureAudioGraphIfNeeded();
    if (graph) {
      void graph.resumeIfSuspended();
    }

    inEl.currentTime = 0;
    inEl.playbackRate = musicPlaybackRate;
    if (!graph) {
      inEl.volume = 0;
    }

    inEl.play().catch(() => {
      cancelCrossfade();
    });

    const startedAt = performance.now();
    const fadeMs = Math.max(500, durationSeconds * 1000);

    const step = () => {
      if (
        crossfadingEntryIdRef.current !== nextEntry.entry_id ||
        useMusicPlayerStore.getState().generation !== startGen
      ) {
        cancelCrossfade();
        return;
      }
      const progress = Math.min(1, (performance.now() - startedAt) / fadeMs);
      const { outGain, inGain } = computeEqualPowerGains(progress);

      if (graph?.isInitialized()) {
        const gainA = outDeckId === 'A' ? outGain : inGain;
        const gainB = outDeckId === 'B' ? outGain : inGain;
        graph.setDeckGains(gainA, gainB, 0);
      } else {
        const base = (muted ? 0 : volume) * sleepFadeMultiplierRef.current;
        outEl.volume = base * outGain;
        inEl.volume = base * inGain;
      }

      if (progress >= 1) {
        cancelCrossfade();
        promoteStandbyToActive(nextEntry);
      }
    };

    step();
    if (crossfadingEntryIdRef.current === nextEntry.entry_id) {
      crossfadeTimerRef.current = window.setInterval(step, CROSSFADE_TICK_MS);
    }
  };

  const handleDeckError = async (deckId: DeckId) => {
    if (deckId !== activeDeckRef.current || safeModeEnabled) return;
    const el = getDeckEl(deckId);
    if (!el || !el.getAttribute('src')) return;

    const ps = useMusicPlayerStore.getState();
    if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
    isHandingOffRef.current = false;
    const entry = ps.currentEntry;
    if (!entry) return;
    const snapGen = ps.generation;
    const activeSource = ps.playbackSource;
    const savedTime = el.currentTime || 0;
    const isOfflineContext =
      localOnlyRef.current ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      activeSource === 'offline_blob';

    // Local offline_blob recovery: at most 1 attempt per generation to recreate blob: URL from IDB
    if (activeSource === 'offline_blob') {
      if (localBlobRecoveryGenRef.current !== snapGen) {
        localBlobRecoveryGenRef.current = snapGen;
        const recId = entry.recording_id;
        const state = useMusicStore.getState();
        const candidateOffline = recId ? state.offlineIndex[recId] : undefined;
        const offEntry = recordingMatchesQueueSource(entry, recId ? state.recordings[recId] : undefined) &&
          offlineAudioMatchesQueueSource(entry, candidateOffline) ? candidateOffline : undefined;
        const epRec =
          entry.kind === 'episode' && entry.ref?.id
            ? useMusicStore.getState().podcastEpisodes[entry.ref.id]
            : undefined;
        const blobKey = offEntry?.blob_key || epRec?.offline_blob_key || null;
        if (blobKey) {
          const stored = await getAudioBlob(blobKey).catch(() => undefined);
          if (stored?.blob && useMusicPlayerStore.getState().generation === snapGen &&
              recordingMatchesQueueSource(entry, recId ? useMusicStore.getState().recordings[recId] : undefined) &&
              offlineAudioMatchesQueueSource(entry, recId ? useMusicStore.getState().offlineIndex[recId] : undefined)) {
            const normalizedBlob = await patchFragmentedMp4BlobIfNeeded(stored.blob);
            if (useMusicPlayerStore.getState().generation !== snapGen) return;
            const newUrl = URL.createObjectURL(normalizedBlob);
            const prevObjUrl = activeObjectUrlRef.current;
            activeObjectUrlRef.current = newUrl;
            pendingRecoverySeekRef.current =
              savedTime > 1 ? { generation: snapGen, timeSec: savedTime } : null;
            deckMediaRef.current[deckId] = { gen: -1, src: null };
            setDeckSrc(deckId, newUrl);
            bindDeckMedia(deckId, newUrl, snapGen);
            if (prevObjUrl && prevObjUrl !== newUrl) {
              URL.revokeObjectURL(prevObjUrl);
            }
            const latestEl = getDeckEl(deckId);
            if (
              latestEl &&
              !safeModeEnabled &&
              useMusicPlayerStore.getState().connectMode !== 'remote_controlling'
            ) {
              playInFlightGenRef.current = snapGen;
              latestEl.play()
                .then(() => {
                  if (playInFlightGenRef.current === snapGen) {
                    playInFlightGenRef.current = null;
                  }
                  const latest = useMusicPlayerStore.getState();
                  if (latest.generation === snapGen) {
                    if (latest.status === 'paused' || latest.status === 'idle' || latest.status === 'ended') {
                      latestEl.pause();
                    } else {
                      setStatus('playing', null);
                    }
                  }
                })
                .catch((err) => {
                  if (playInFlightGenRef.current === snapGen) {
                    playInFlightGenRef.current = null;
                  }
                  const errName =
                    err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
                  if (errName === 'AbortError') return;
                  if (useMusicPlayerStore.getState().generation === snapGen) {
                    setStatus('paused', null);
                  }
                });
            }
            return;
          }
        }
      }
      if (useMusicPlayerStore.getState().generation === snapGen) {
        setStatus('error', 'stream_playback_error');
      }
      return;
    }

    // 1 silent refresh on expired remote URL (Plan 3 §4.2) — blocked offline / offline_blob
    if (
      !isOfflineContext &&
      refreshedForGenRef.current !== snapGen &&
      entry.ref &&
      entry.ref.provider !== 'device'
    ) {
      if (entry.catalogOccurrence && !matchesOccurrence(entry)) {
        setStatus('error', 'stream_playback_error');
        return;
      }
      refreshedForGenRef.current = snapGen;
      const failedSrc = el.getAttribute('src');
      const refreshed = entry.catalogOccurrence
        ? await verifiedStreamUrl(entry.catalogOccurrence, true).then(stream_path => ({ stream_path })).catch(() => null)
        : await silentRefreshRemoteStream(
        entry,
        snapGen,
        () => useMusicPlayerStore.getState().generation,
      );
      const latest = useMusicPlayerStore.getState();
      if (latest.generation !== snapGen || latest.connectMode === 'remote_controlling' ||
          latest.progressiveContext?.waiting || latest.playbackSource === 'offline_blob' ||
          localOnlyRef.current || useMusicPreferencesStore.getState().offlineModeManual ||
          selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current) ||
          el !== getDeckEl(deckId) || el.getAttribute('src') !== failedSrc ||
          !isDeckEventForActiveGeneration(deckId, el, snapGen)) return;
      if (refreshed?.stream_path) {
        clearWaitTimers();
        const refreshedUrl = `${refreshed.stream_path}${refreshed.stream_path.includes('?') ? '&' : '?'}r=${Date.now()}`;
        deckMediaRef.current[deckId] = { gen: -1, src: null };
        playInFlightGenRef.current = null;
        setDeckSrc(deckId, refreshedUrl);
        bindDeckMedia(deckId, refreshedUrl, snapGen);
        if (savedTime > 1) requestSeek(savedTime);
        // A new src resets native playback. Buffering only waits on the old src.
        if (latest.status === 'buffering') setStatus('resolving', null);
        return;
      }
    }
    if (useMusicPlayerStore.getState().generation === snapGen) {
      setStatus('error', 'stream_playback_error');
    }
  };

  const syncDeckDurationMeta = (
    el: HTMLAudioElement,
    ps: ReturnType<typeof useMusicPlayerStore.getState>,
  ): void => {
    const entry = ps.currentEntry;
    const recDurationMs =
      entry?.recording_id ? useMusicStore.getState().recordings[entry.recording_id]?.duration_ms : null;
    const expectedDurationMs = entry?.duration_ms ?? recDurationMs ?? null;
    const effective = resolveEffectiveDurationSec(el.duration, expectedDurationMs, isIosWebKit());
    if (effective.isDoubledAnomaly && effective.durationSec !== null) {
      clampedDurationRef.current = { gen: ps.generation, durationSec: effective.durationSec };
    } else if (clampedDurationRef.current?.gen === ps.generation) {
      clampedDurationRef.current = null;
    }
    if (effective.durationSec !== null && effective.durationSec > 0) {
      setPlaybackMeta({ durationSec: effective.durationSec, seekable: el.seekable.length > 0 });
    }
  };

  const handleDeckEnded = (deckId: DeckId) => {
    if (deckId !== activeDeckRef.current) return;
    const activeElForCheck = getDeckEl(deckId);
    const ps = useMusicPlayerStore.getState();
    if (!isDeckEventForActiveGeneration(deckId, activeElForCheck, ps.generation)) return;
    const nextEntry = userQueue[0] || contextQueue[0] || null;
    if (crossfadingEntryIdRef.current) {
      if (nextEntry && standbyStateRef.current?.entryId === crossfadingEntryIdRef.current) {
        cancelCrossfade();
        promoteStandbyToActive(nextEntry);
      }
      return;
    }
    clearWaitTimers();
    if (currentEntry && currentEntry.kind === 'song' && completedEntryRef.current !== currentEntry.entry_id) {
      completedEntryRef.current = currentEntry.entry_id;
      enqueueOrRecordListeningEvent({
        entry: currentEntry,
        localEntityId: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
        artistNames: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
        kind: 'complete_listen',
        playedMs: Math.round(audibleSecondsRef.current * 1000),
        durationMs: currentEntry.duration_ms,
      });
    }
    if (!isDocumentHidden()) {
      flushPendingListeningEvents();
    }

    // Synchronous single-deck offline blob: handoff on the already-unlocked active <audio> element
    if (
      repeat !== 'one' &&
      sleepTimerMode !== 'end_of_item' &&
      nextEntry &&
      recordingMatchesQueueSource(nextEntry, nextEntry.recording_id ? useMusicStore.getState().recordings[nextEntry.recording_id] : undefined) &&
      offlineAudioMatchesQueueSource(nextEntry, nextEntry.recording_id ? useMusicStore.getState().offlineIndex[nextEntry.recording_id] : undefined) &&
      preloadedNextOfflineRef.current?.entryId === nextEntry.entry_id
    ) {
      const preloaded = preloadedNextOfflineRef.current;
      preloadedNextOfflineRef.current = null;
      preloadingNextEntryIdRef.current = null;
      const activeId = activeDeckRef.current;
      const activeEl = getDeckEl(activeId);
      if (activeEl) {
        isHandingOffRef.current = true;
        clearStandby();
        publishPlaybackTime(0);
        audibleSecondsRef.current = 0;
        lastTimeTickRef.current = 0;
        completedEntryRef.current = null;
        refreshedForGenRef.current = -1;
        localBlobRecoveryGenRef.current = -1;
        clampedDurationRef.current = null;
        earlyEndedGenRef.current = -1;
        pendingRecoverySeekRef.current = null;
        preResolvedNextIdRef.current = null;

        const prevObjUrl = activeObjectUrlRef.current;
        setDeckElementSrc(activeEl, preloaded.url);
        activeEl.playbackRate =
          nextEntry.kind === 'episode' || nextEntry.kind === 'chapter'
            ? (spokenSpeedByEntity[nextEntry.ref?.id || nextEntry.entry_id] ?? 1)
            : musicPlaybackRate;
        if ('preservesPitch' in activeEl) {
          (activeEl as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
        }
        if (prevObjUrl && prevObjUrl !== preloaded.url) {
          URL.revokeObjectURL(prevObjUrl);
        }

        activeObjectUrlRef.current = preloaded.url;
        setDeckSrc(activeId, preloaded.url);
        const offEntry = nextEntry.recording_id
          ? useMusicStore.getState().offlineIndex[nextEntry.recording_id]
          : undefined;
        setPlaybackMeta({
          playbackSource: 'offline_blob',
          activeTelemetry: offEntry?.telemetry ?? null,
          durationSec: nextEntry.duration_ms ? nextEntry.duration_ms / 1000 : null,
        });
        handedOffEntryIdRef.current = nextEntry.entry_id;

        nextTrack(true);
        const expectedGen = useMusicPlayerStore.getState().generation;
        bindDeckMedia(activeId, preloaded.url, expectedGen);
        playInFlightGenRef.current = expectedGen;

        activeEl.play()
          .then(() => {
            if (playInFlightGenRef.current === expectedGen) {
              playInFlightGenRef.current = null;
            }
            isHandingOffRef.current = false;
            const latest = useMusicPlayerStore.getState();
            if (latest.generation === expectedGen) {
              if (latest.status === 'paused' || latest.status === 'idle' || latest.status === 'ended') {
                activeEl.pause();
              } else {
                setStatus('playing', null);
              }
            }
          })
          .catch((err) => {
            if (playInFlightGenRef.current === expectedGen) {
              playInFlightGenRef.current = null;
            }
            isHandingOffRef.current = false;
            const errName = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
            if (errName === 'AbortError') return;
            if (useMusicPlayerStore.getState().generation === expectedGen) {
              setStatus('paused', null);
            }
            if (errName === 'NotAllowedError' && typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('imagex:music-autoplay-blocked'));
            }
          });
        return;
      }
      URL.revokeObjectURL(preloaded.url);
    }

    // Gapless handoff when standby deck is already buffered & ready (skip if sleep end_of_item or repeat=one)
    if (
      !isIosWebKit() &&
      gaplessEnabled &&
      repeat !== 'one' &&
      sleepTimerMode !== 'end_of_item' &&
      nextEntry &&
      standbyStateRef.current?.entryId === nextEntry.entry_id &&
      standbyStateRef.current.ready
    ) {
      const standbyEl = getDeckEl(getStandbyDeckId());
      if (standbyEl) {
        standbyEl.currentTime = 0;
        standbyEl.playbackRate =
          nextEntry.kind === 'episode' || nextEntry.kind === 'chapter'
            ? (spokenSpeedByEntity[nextEntry.ref?.id || nextEntry.entry_id] ?? 1)
            : musicPlaybackRate;
        void standbyEl.play().catch(() => undefined);
        promoteStandbyToActive(nextEntry);
        return;
      }
    }

    nextTrack(true);
  };

  const renderDeck = (deckId: DeckId, src: string | null) => (
    <audio
      key={deckId}
      ref={deckId === 'A' ? deckARef : deckBRef}
      {...{ [MUSIC_AUDIO_ATTR]: 'true' }}
      data-music-deck={deckId}
      data-has-src={src ? 'true' : undefined}
      crossOrigin="anonymous"
      preload={deckId === activeDeckRef.current && playbackSource === 'offline_blob' ? 'auto' : 'metadata'}
      className="hidden"
      onCanPlay={(e) => {
        const el = e.currentTarget;
        if (deckId !== activeDeckRef.current) {
          if (standbyStateRef.current && el.getAttribute('src') === standbyStateRef.current.url) {
            standbyStateRef.current.ready = true;
          }
          return;
        }
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        if (
          (ps.status === 'resolving' || ps.status === 'playing') &&
          el.paused &&
          playInFlightGenRef.current !== ps.generation &&
          !safeModeEnabled &&
          ps.connectMode !== 'remote_controlling'
        ) {
          startDeckPlayback(el, ps.generation);
        }
      }}
      onLoadedMetadata={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        syncDeckDurationMeta(el, ps);
        const recoverySeek = pendingRecoverySeekRef.current;
        if (recoverySeek) {
          pendingRecoverySeekRef.current = null;
          if (recoverySeek.generation === ps.generation && recoverySeek.timeSec > 0) {
            try {
              el.currentTime = recoverySeek.timeSec;
              publishPlaybackTime(recoverySeek.timeSec);
              lastTimeTickRef.current = recoverySeek.timeSec;
            } catch {
              // Ignore seek error if media not seekable
            }
            return;
          }
        }
        const latestResumePos = ps.resumePositionSec;
        if (latestResumePos > 0 && el.currentTime < 1) {
          el.currentTime = latestResumePos;
          publishPlaybackTime(latestResumePos);
        }
      }}
      onDurationChange={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        syncDeckDurationMeta(el, ps);
      }}
      onPlaying={() => {
        if (deckId !== activeDeckRef.current) return;
        const el = getDeckEl(deckId);
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        if (ps.status === 'paused' || ps.status === 'idle' || ps.status === 'ended') {
          el?.pause();
          return;
        }
        isHandingOffRef.current = false;
        if (playInFlightGenRef.current === ps.generation) {
          playInFlightGenRef.current = null;
        }
        clearWaitTimers();
        setStatus('playing', null);
      }}
      onPause={(e) => {
        if (deckId !== activeDeckRef.current) return;
        if (crossfadingEntryIdRef.current) return;
        if (e.currentTarget.ended || isHandingOffRef.current) return;
        // WebKit can dispatch the previous resource's queued pause after
        // play() on the replacement has already cleared the paused flag.
        if (!e.currentTarget.paused || e.currentTarget.error) return;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, e.currentTarget, ps.generation)) return;
        if (earlyEndedGenRef.current === ps.generation) return;
        clearWaitTimers();
        const pos = e.currentTarget.currentTime || 0;
        const curStatus = ps.status;
        if (curStatus === 'playing' || curStatus === 'buffering') {
          setStatus('paused', null);
        }
        flushPendingListeningEvents();
        void persistSessionSnapshot(pos);
      }}
      onWaiting={() => {
        if (deckId !== activeDeckRef.current) return;
        const el = getDeckEl(deckId);
        const waitGen = useMusicPlayerStore.getState().generation;
        if (!isDeckEventForActiveGeneration(deckId, el, waitGen)) return;
        if (bufferingTimerRef.current === null) {
          bufferingTimerRef.current = window.setTimeout(() => {
            bufferingTimerRef.current = null;
            const latest = useMusicPlayerStore.getState();
            if (latest.generation === waitGen && loadedDeckGenRef.current === waitGen && latest.status === 'playing') {
              setStatus('buffering', null);
            }
          }, BUFFERING_DEBOUNCE_MS);
        }
        if (stallTimerRef.current === null) {
          stallTimerRef.current = window.setTimeout(() => {
            stallTimerRef.current = null;
            const latest = useMusicPlayerStore.getState();
            if (
              latest.generation === waitGen &&
              loadedDeckGenRef.current === waitGen &&
              (latest.status === 'resolving' || latest.status === 'playing' || latest.status === 'buffering')
            ) {
              setStalledSince(Date.now());
            }
          }, STALL_WATCHDOG_MS);
        }
      }}
      onTimeUpdate={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        const cur = el.currentTime || 0;
        const clamped = clampedDurationRef.current?.gen === ps.generation ? clampedDurationRef.current : null;
        if (clamped && earlyEndedGenRef.current === ps.generation && cur < clamped.durationSec - 1) {
          earlyEndedGenRef.current = -1;
        }
        const dur = clamped
          ? clamped.durationSec
          : (Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (durationSec || 0));
        publishPlaybackTime(clamped ? Math.min(cur, clamped.durationSec) : cur);

        // Safety net for iOS WebKit 2x duration bug: if real audio has ended while el.duration is still 2x,
        // advance cleanly right away instead of playing trailing silence.
        if (
          clamped &&
          !el.paused &&
          cur >= clamped.durationSec - 0.15 &&
          earlyEndedGenRef.current !== ps.generation
        ) {
          if (repeat === 'one' && sleepTimerMode !== 'end_of_item') {
            audibleSecondsRef.current = 0;
            lastTimeTickRef.current = 0;
            completedEntryRef.current = null;
            try {
              el.currentTime = 0;
              publishPlaybackTime(0);
            } catch {
              // Ignore seek error
            }
            return;
          }
          earlyEndedGenRef.current = ps.generation;
          el.pause();
          handleDeckEnded(deckId);
          return;
        }

        const dt = cur - lastTimeTickRef.current;
        if (dt > 0 && dt < 2.5 && !el.paused) {
          audibleSecondsRef.current += dt;
        }
        lastTimeTickRef.current = cur;

        if (!currentEntry) return;

        const nextEntry = userQueue[0] || contextQueue[0] || null;
        const remainingSec = dur > 0 ? Math.max(0, dur - cur) : Infinity;

        // Preload next offline track blob: URL in the final 15-20s (or immediately if dur <= 20s)
        // so onEnded can hand off synchronously on the already-unlocked active <audio> element.
        if (
          nextEntry &&
          repeat !== 'one' &&
          sleepTimerMode !== 'end_of_item' &&
          dur > 0 &&
          (dur <= PRELOAD_NEXT_OFFLINE_LEAD_SECONDS || remainingSec <= PRELOAD_NEXT_OFFLINE_LEAD_SECONDS) &&
          preloadedNextOfflineRef.current?.entryId !== nextEntry.entry_id &&
          preloadingNextEntryIdRef.current !== nextEntry.entry_id
        ) {
          void preloadNextOfflineBlob(nextEntry);
        }

        // T-15s Pre-Resolution of Next Track (§4.2) — skipped in offline localOnly mode
        if (
          !localOnlyRef.current && !offlineModeManual && !safeModeEnabled &&
          repeat !== 'one' && sleepTimerMode !== 'end_of_item' && connectMode !== 'remote_controlling' &&
          nextEntry &&
          (!nextEntry.catalogOccurrence || matchesOccurrence(nextEntry)) &&
          !(nextEntry.recording_id && offlineIndex[nextEntry.recording_id]) &&
          remainingSec <= PRE_RESOLVE_LEAD_SECONDS &&
          preResolvedNextIdRef.current !== nextEntry.entry_id
        ) {
          preResolvedNextIdRef.current = nextEntry.entry_id;
          if (nextEntry.catalogOccurrence) {
            // Prime the verified transport without an unlocked secondary element.
            const controller = new AbortController();
            warmup.current = controller;
            const { signal } = controller;
            void verifiedStreamUrl(nextEntry.catalogOccurrence, false, signal)
              .then(url => warmVerifiedStream(url, signal))
              .catch(() => undefined);
          } else {
            void preResolveQueueEntry(nextEntry);
          }
        }

        // Pre-buffer Standby Deck for Gapless / Dual-Deck Crossfade
        // Disabled on iOS WebKit: lock-screen play() on an untouched secondary <audio> throws NotAllowedError.
        if (
          !isIosWebKit() &&
          nextEntry &&
          (gaplessEnabled || crossfadeSeconds > 0) &&
          shouldStartPreloadDeckB(remainingSec, crossfadeSeconds) &&
          standbyStateRef.current?.entryId !== nextEntry.entry_id
        ) {
          void preloadNextOnStandby(nextEntry);
        }

        // Evaluate Dual-Deck Crossfade trigger (skipped on iOS WebKit for lock-screen continuity)
        if (
          !isIosWebKit() &&
          nextEntry &&
          crossfadingEntryIdRef.current !== nextEntry.entry_id &&
          standbyStateRef.current?.entryId === nextEntry.entry_id
        ) {
          const sameAlbumConsecutive = Boolean(
            currentEntry.release_id &&
              nextEntry.release_id &&
              currentEntry.release_id === nextEntry.release_id,
          );
          const elig = evaluateCrossfadeEligibility({
            crossfadeSeconds,
            gaplessEnabled,
            currentKind: currentEntry.kind,
            nextKind: nextEntry.kind,
            currentDurationSec: dur > 0 ? dur : null,
            nextDurationSec: nextEntry.duration_ms ? nextEntry.duration_ms / 1000 : null,
            repeat,
            connectMode,
            sameAlbumConsecutive,
            nextReady: standbyStateRef.current.ready,
          });
          if (elig.allowed && remainingSec <= elig.effectiveSeconds) {
            beginDualDeckCrossfade(nextEntry, elig.effectiveSeconds);
          }
        }

        // R1 Complete Listen event (>= 70% audible, once per entry_id)
        if (
          currentEntry.kind === 'song' &&
          completedEntryRef.current !== currentEntry.entry_id &&
          dur > 0 &&
          audibleSecondsRef.current / dur >= 0.7
        ) {
          completedEntryRef.current = currentEntry.entry_id;
          enqueueOrRecordListeningEvent({
            entry: currentEntry,
            localEntityId: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
            artistNames: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
            kind: 'complete_listen',
            playedMs: Math.round(audibleSecondsRef.current * 1000),
            durationMs: Math.round(dur * 1000),
          });
        }

        // 15s listening history & last_player_session checkpoint — skipped while hidden to avoid background IDB writes
        const now = Date.now();
        if (
          !isDocumentHidden() &&
          now - lastCheckpointAtRef.current >= 15_000 &&
          audibleSecondsRef.current >= 10
        ) {
          lastCheckpointAtRef.current = now;
          void persistSessionSnapshot(cur);
          void recordListeningCheckpoint({
            entity_key: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
            kind: currentEntry.kind,
            ref: currentEntry.ref,
            recording_id: currentEntry.recording_id,
            release_id: currentEntry.release_id,
            album_ref: currentEntry.album_ref,
            artOwner: currentEntry.artOwner,
            catalogOccurrence: currentEntry.catalogOccurrence,
            version_tag: currentEntry.version_tag,
            title: currentEntry.title,
            artist_display: currentEntry.artist_display,
            art: currentEntry.art,
            cover_blob_key: (selectedArtwork && extractIdbCoverKey(selectedArtwork)) ??
              (currentEntry.catalogOccurrence ? null : currentEntry.cover_blob_key ?? null),
            position_ms: Math.round(cur * 1000),
            duration_ms: dur > 0 ? Math.round(dur * 1000) : currentEntry.duration_ms,
            completed: dur > 0 ? cur / dur >= 0.9 : false,
            last_played_at: now,
          });
        }
      }}
      onEnded={() => {
        const ps = useMusicPlayerStore.getState();
        if (earlyEndedGenRef.current === ps.generation) return;
        handleDeckEnded(deckId);
      }}
      onError={() => void handleDeckError(deckId)}
    />
  );

  return (
    <>
      {renderDeck('A', deckASrc)}
      {renderDeck('B', deckBSrc)}
    </>
  );
};
