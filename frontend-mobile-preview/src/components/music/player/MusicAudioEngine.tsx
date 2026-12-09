/**
 * Headless Persistent Dual-Deck Music Audio Engine (Phases 8–10 / U4–U6 — Plan 3 §4.1–§4.3).
 *
 * Mounted globally in App.tsx (never unmounts when leaving `music-lab`).
 * Responsibilities:
 * - Dual-Deck `<audio>` (Deck A / Deck B) driven by `useMusicPlayerStore` (3-layer queue)
 * - Web Audio DSP Graph (`MusicAudioGraph`): 5-band EQ, mono collapse, L/R balance,
 *   ITU-R BS.1770 LUFS loudness normalization, `-1 dB` safety limiter, and FFT `AnalyserNode` tap
 * - Native iOS Safari fallback: bypasses Web Audio when DSP is off to protect lockscreen playback
 * - Equal-power Dual-Deck Crossfade (0–8s) with automatic inhibition on podcasts, audiobooks,
 *   `<30s` tracks, `repeat=one`, consecutive Gapless album tracks, and remote Connect
 * - Gapless Standby Deck pre-buffering at `T - max(8, crossfade + 4)s`
 * - Sleep Timer 3-second smooth cosine fade-out before pause
 * - Offline-first IDB Blob resolution + iOS lockscreen `data:` artwork + single MediaSession stack
 * - Single audible focus with `<video>` + synchronous Safe Mode teardown of both decks
 */

import React, { useEffect, useRef, useState } from 'react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import type { MusicQueueEntry } from '../../../types/musicHub';
import { getAudioBlob, getCoverBlob } from '../../../services/musicOfflineDb';
import { getStreamAudioUrl } from '../../../services/musicApi';
import { getEpisodeStreamUrl } from '../../../services/musicCatalogApi';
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
import { recordMusicListeningEvent } from '../../../services/musicListeningEvents';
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

type DeckId = 'A' | 'B';

interface StandbyDeckState {
  entryId: string;
  url: string;
  isObjectUrl: boolean;
  ready: boolean;
  playbackSource: 'offline_blob' | 'remote_stream';
}

export const MusicAudioEngine: React.FC<{ localOnly?: boolean }> = ({ localOnly = false }) => {
  const safeModeEnabled = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, localOnly));

  const generation = useMusicPlayerStore((s) => s.generation);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const activeTelemetry = useMusicPlayerStore((s) => s.activeTelemetry);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const resumePositionSec = useMusicPlayerStore((s) => s.resumePositionSec);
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
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const recordings = useMusicStore((s) => s.recordings);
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

  const deckARef = useRef<HTMLAudioElement | null>(null);
  const deckBRef = useRef<HTMLAudioElement | null>(null);
  const activeDeckRef = useRef<DeckId>('A');
  const graphRef = useRef<MusicAudioGraph | null>(null);

  const [deckASrc, setDeckASrc] = useState<string | null>(null);
  const [deckBSrc, setDeckBSrc] = useState<string | null>(null);
  const [lockscreenArtSrc, setLockscreenArtSrc] = useState<string | null>(null);
  const [lockscreenArtMime, setLockscreenArtMime] = useState<string>('image/jpeg');

  const activeObjectUrlRef = useRef<string | null>(null);
  const standbyStateRef = useRef<StandbyDeckState | null>(null);
  const promotedEntryIdRef = useRef<string | null>(null);
  const crossfadeRafRef = useRef<number | null>(null);
  const crossfadingEntryIdRef = useRef<string | null>(null);
  const sleepFadeMultiplierRef = useRef<number>(1);

  const refreshedForGenRef = useRef<number>(-1);
  const preResolvedNextIdRef = useRef<string | null>(null);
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
  const setDeckSrc = (id: DeckId, src: string | null) => {
    if (id === 'A') setDeckASrc(src);
    else setDeckBSrc(src);
  };

  const activePlaybackRate =
    currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter')
      ? (spokenSpeedByEntity[currentEntry.ref?.id || currentEntry.entry_id] ?? 1)
      : musicPlaybackRate;

  const ensureAudioGraphIfNeeded = () => {
    const dspRequired = needsWebAudioDsp(
      { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
      crossfadeSeconds,
      immersiveSpectrum,
    );
    // Protect native iOS Safari background playback when DSP is not actively engaged
    if (isIosWebKit() && !dspRequired) {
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
    if (crossfadeRafRef.current !== null) {
      window.cancelAnimationFrame(crossfadeRafRef.current);
      crossfadeRafRef.current = null;
    }
    crossfadingEntryIdRef.current = null;
  };

  const clearStandby = () => {
    const prev = standbyStateRef.current;
    standbyStateRef.current = null;
    const standbyId = getStandbyDeckId();
    const standbyEl = getDeckEl(standbyId);
    if (standbyEl) {
      standbyEl.pause();
    }
    setDeckSrc(standbyId, null);
    if (prev?.isObjectUrl) {
      URL.revokeObjectURL(prev.url);
    }
  };

  const resolveEntryAudioSource = async (
    entry: MusicQueueEntry,
  ): Promise<{ url: string; isObjectUrl: boolean; playbackSource: 'offline_blob' | 'remote_stream' } | null> => {
    const recId = entry.recording_id;
    const offEntry = recId ? useMusicStore.getState().offlineIndex[recId] : undefined;
    const epRec =
      entry.kind === 'episode' && entry.ref?.id
        ? useMusicStore.getState().podcastEpisodes[entry.ref.id]
        : undefined;

    const blobKey = offEntry?.blob_key || epRec?.offline_blob_key || null;
    if (blobKey) {
      const stored = await getAudioBlob(blobKey).catch(() => undefined);
      if (stored?.blob) {
        return {
          url: URL.createObjectURL(stored.blob),
          isObjectUrl: true,
          playbackSource: 'offline_blob',
        };
      }
    }

    if (localOnly || useMusicPreferencesStore.getState().offlineModeManual) {
      return null;
    }

    if (entry.kind === 'episode' && entry.ref) {
      return {
        url: getEpisodeStreamUrl(entry.ref.provider, entry.ref.id),
        isObjectUrl: false,
        playbackSource: 'remote_stream',
      };
    }

    const rec = recId ? useMusicStore.getState().recordings[recId] : undefined;
    const cachedAccess = getCachedPreResolvedAccess(entry, rec?.source_ref?.external_id ?? null);
    const rawStreamKey =
      rec?.track_id ||
      rec?.source_ref?.external_id ||
      (entry.ref && entry.ref.provider !== 'device' ? entry.ref.id : recId) ||
      entry.entry_id;
    const streamKey = rawStreamKey.startsWith('rec:youtube_music:')
      ? rawStreamKey.slice('rec:youtube_music:'.length)
      : rawStreamKey;
    return {
      url: cachedAccess?.stream_path || getStreamAudioUrl(streamKey),
      isObjectUrl: false,
      playbackSource: 'remote_stream',
    };
  };

  // 1. Rehydrate last_player_session ONCE on boot (ALWAYS paused, never under Safe Mode)
  useEffect(() => {
    if (!safeModeEnabled) {
      void rehydrateLastSession(false);
    }
  }, [safeModeEnabled, rehydrateLastSession]);

  // 2. Register synchronous Safe Mode teardown cleanup for BOTH decks & Web Audio graph
  useEffect(() => {
    return registerMusicSafetyCleanup(() => {
      cancelCrossfade();
      for (const el of [deckARef.current, deckBRef.current]) {
        if (el) {
          el.pause();
          el.removeAttribute('src');
          el.load();
        }
      }
      if (bufferingTimerRef.current !== null) window.clearTimeout(bufferingTimerRef.current);
      if (stallTimerRef.current !== null) window.clearTimeout(stallTimerRef.current);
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

  // 6. Resolve audio source & iOS lockscreen artwork when currentEntry/generation changes
  useEffect(() => {
    let cancelled = false;
    cancelCrossfade();
    refreshedForGenRef.current = -1;
    preResolvedNextIdRef.current = null;
    audibleSecondsRef.current = 0;
    lastTimeTickRef.current = 0;
    completedEntryRef.current = null;

    async function resolveArtwork(entry: MusicQueueEntry) {
      const recId = entry.recording_id;
      const offEntry = recId ? offlineIndex[recId] : undefined;
      const coverKey = offEntry?.cover_blob_key || entry.cover_blob_key || null;
      if (coverKey) {
        const storedCover = await getCoverBlob(coverKey).catch(() => undefined);
        if (!cancelled && storedCover?.blob) {
          setLockscreenArtMime(storedCover.mime_type || 'image/jpeg');
          blobToDataUrl(storedCover.blob)
            .then((dataUrl) => {
              if (!cancelled) setLockscreenArtSrc(dataUrl);
            })
            .catch(() => undefined);
          return;
        }
      }
      if (!cancelled) {
        setLockscreenArtSrc(localOnly ? null : entry.art?.path || null);
        setLockscreenArtMime('image/jpeg');
      }
    }

    async function load() {
      if (!currentEntry || safeModeEnabled) {
        cancelCrossfade();
        clearStandby();
        for (const el of [deckARef.current, deckBRef.current]) {
          if (el) {
            el.pause();
            el.removeAttribute('src');
            el.load();
          }
        }
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
          activeObjectUrlRef.current = null;
        }
        setDeckASrc(null);
        setDeckBSrc(null);
        setLockscreenArtSrc(null);
        publishPlaybackTime(0);
        return;
      }

      // If this entry was JUST promoted seamlessly from standby deck (Crossfade or Gapless), keep playing!
      if (promotedEntryIdRef.current === currentEntry.entry_id) {
        promotedEntryIdRef.current = null;
        const offEntry = currentEntry.recording_id ? offlineIndex[currentEntry.recording_id] : undefined;
        setPlaybackMeta({
          activeTelemetry: offEntry?.telemetry ?? null,
        });
        await resolveArtwork(currentEntry);
        return;
      }

      clearStandby();
      const prevObjUrl = activeObjectUrlRef.current;
      activeObjectUrlRef.current = null;
      publishPlaybackTime(0);
      setPlaybackMeta({
        durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
      });

      const resolved = await resolveEntryAudioSource(currentEntry);
      if (cancelled) {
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
      setDeckSrc(activeId, resolved.url);
      if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);

      const offEntry = currentEntry.recording_id ? offlineIndex[currentEntry.recording_id] : undefined;
      setPlaybackMeta({
        playbackSource: resolved.playbackSource,
        activeTelemetry: resolved.playbackSource === 'offline_blob' ? (offEntry?.telemetry ?? null) : null,
        durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
      });

      const graph = graphRef.current;
      if (graph?.isInitialized()) {
        graph.setDeckGains(activeId === 'A' ? 1 : 0, activeId === 'B' ? 1 : 0, 0);
      }

      await resolveArtwork(currentEntry);
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, [currentEntry?.entry_id, generation, safeModeEnabled, offlineModeManual, localOnly]);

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
      let cancelled = false;
      const wasPlaying = useMusicPlayerStore.getState().status === 'playing';
      const snapGen = useMusicPlayerStore.getState().generation;

      cancelCrossfade();
      clearStandby();

      void (async () => {
        const resolved = await resolveEntryAudioSource(currentEntry);
        if (cancelled) {
          if (resolved?.isObjectUrl) URL.revokeObjectURL(resolved.url);
          return;
        }
        const prevObjUrl = activeObjectUrlRef.current;
        if (!resolved) {
          activeObjectUrlRef.current = null;
          setDeckSrc(activeDeckRef.current, null);
          if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
          if (localOnly || offlineModeManual) {
            setStatus('paused', 'offline_unavailable');
          }
          return;
        }

        activeObjectUrlRef.current = resolved.isObjectUrl ? resolved.url : null;
        const activeId = activeDeckRef.current;
        setDeckSrc(activeId, resolved.url);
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
          activeEl.play()
            .then(() => {
              if (useMusicPlayerStore.getState().generation === snapGen) {
                setStatus('playing', null);
              }
            })
            .catch((err) => {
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
    if (prevHadOffline && !hasCurrentOfflineCopy && (localOnly || offlineModeManual)) {
      cancelCrossfade();
      clearStandby();
      const activeId = activeDeckRef.current;
      const activeEl = getDeckEl(activeId);
      if (activeEl) {
        activeEl.pause();
        activeEl.removeAttribute('src');
        activeEl.load();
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

  // 7. Sync volume, muted, playbackRate, and play/pause intent on active deck
  useEffect(() => {
    const activeId = activeDeckRef.current;
    const el = getDeckEl(activeId);
    const activeSrc = activeId === 'A' ? deckASrc : deckBSrc;
    if (!el) return;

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

    if (status === 'playing' || status === 'resolving') {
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
      if (el.paused) {
        el.play()
          .then(() => {
            if (useMusicPlayerStore.getState().generation === generation) {
              setStatus('playing', null);
            }
          })
          .catch((err) => {
            const errName = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
            // Ignore AbortError caused by rapid track switch / src reload; onCanPlay will start playback
            if (errName === 'AbortError') {
              return;
            }
            if (useMusicPlayerStore.getState().generation === generation) {
              setStatus('paused', null);
            }
            if (errName === 'NotAllowedError' && typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('imagex:music-autoplay-blocked'));
            }
          });
      }
    } else if (status === 'paused' || status === 'idle' || status === 'ended') {
      el.pause();
      const standbyEl = getDeckEl(getStandbyDeckId());
      if (standbyEl && !standbyEl.paused) standbyEl.pause();
    }
  }, [deckASrc, deckBSrc, status, volume, muted, activePlaybackRate, safeModeEnabled, connectMode, generation, setStatus]);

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
    isPlaying: status === 'playing',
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
        void recordMusicListeningEvent({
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
    const resolved = await resolveEntryAudioSource(nextEntry);
    if (!resolved) return;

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
    requestAnimationFrame(() => {
      const standbyEl = getDeckEl(standbyId);
      if (standbyEl) {
        standbyEl.preload = 'auto';
        standbyEl.load();
      }
    });
  };

  const promoteStandbyToActive = (nextEntry: MusicQueueEntry) => {
    const oldDeckId = activeDeckRef.current;
    const oldEl = getDeckEl(oldDeckId);
    const newDeckId = getStandbyDeckId();
    const standby = standbyStateRef.current;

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
  };

  const beginDualDeckCrossfade = (nextEntry: MusicQueueEntry, durationSeconds: number) => {
    const outDeckId = activeDeckRef.current;
    const inDeckId = getStandbyDeckId();
    const outEl = getDeckEl(outDeckId);
    const inEl = getDeckEl(inDeckId);
    if (!outEl || !inEl) return;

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
      crossfadingEntryIdRef.current = null;
    });

    const startedAt = performance.now();
    const fadeMs = Math.max(500, durationSeconds * 1000);

    const step = (now: number) => {
      if (crossfadingEntryIdRef.current !== nextEntry.entry_id) return;
      const progress = Math.min(1, (now - startedAt) / fadeMs);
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
        crossfadeRafRef.current = null;
        crossfadingEntryIdRef.current = null;
        promoteStandbyToActive(nextEntry);
        return;
      }
      crossfadeRafRef.current = window.requestAnimationFrame(step);
    };

    crossfadeRafRef.current = window.requestAnimationFrame(step);
  };

  const handleDeckError = async (deckId: DeckId) => {
    if (deckId !== activeDeckRef.current || !currentEntry || safeModeEnabled) return;
    const snapGen = generation;
    const savedTime = getDeckEl(deckId)?.currentTime || 0;

    // 1 silent refresh on expired remote URL (Plan 3 §4.2)
    if (refreshedForGenRef.current !== snapGen && currentEntry.ref && currentEntry.ref.provider !== 'device') {
      refreshedForGenRef.current = snapGen;
      const refreshed = await silentRefreshRemoteStream(
        currentEntry,
        snapGen,
        () => useMusicPlayerStore.getState().generation,
      );
      if (refreshed?.stream_path && useMusicPlayerStore.getState().generation === snapGen) {
        setDeckSrc(
          deckId,
          `${refreshed.stream_path}${refreshed.stream_path.includes('?') ? '&' : '?'}r=${Date.now()}`,
        );
        if (savedTime > 1) requestSeek(savedTime);
        return;
      }
    }
    setStatus('error', 'stream_playback_error');
  };

  const renderDeck = (deckId: DeckId, src: string | null) => (
    <audio
      key={deckId}
      ref={deckId === 'A' ? deckARef : deckBRef}
      {...{ [MUSIC_AUDIO_ATTR]: 'true' }}
      data-music-deck={deckId}
      crossOrigin="anonymous"
      src={src || undefined}
      preload="metadata"
      className="hidden"
      onCanPlay={(e) => {
        if (deckId !== activeDeckRef.current) {
          if (standbyStateRef.current) standbyStateRef.current.ready = true;
          return;
        }
        const ps = useMusicPlayerStore.getState();
        const el = e.currentTarget;
        if ((ps.status === 'resolving' || ps.status === 'playing') && el.paused && !safeModeEnabled && ps.connectMode !== 'remote_controlling') {
          el.play()
            .then(() => {
              if (useMusicPlayerStore.getState().generation === ps.generation) {
                setStatus('playing', null);
              }
            })
            .catch((err) => {
              const errName = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
              if (errName === 'NotAllowedError') {
                if (useMusicPlayerStore.getState().generation === ps.generation) {
                  setStatus('paused', null);
                }
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('imagex:music-autoplay-blocked'));
                }
              }
            });
        }
      }}
      onLoadedMetadata={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        if (Number.isFinite(el.duration) && el.duration > 0) {
          setPlaybackMeta({ durationSec: el.duration, seekable: el.seekable.length > 0 });
        }
        if (resumePositionSec > 0 && el.currentTime < 1) {
          el.currentTime = resumePositionSec;
          publishPlaybackTime(resumePositionSec);
        }
      }}
      onPlaying={() => {
        if (deckId !== activeDeckRef.current) return;
        clearWaitTimers();
        setStatus('playing', null);
      }}
      onPause={(e) => {
        if (deckId !== activeDeckRef.current) return;
        if (crossfadingEntryIdRef.current) return;
        clearWaitTimers();
        const pos = e.currentTarget.currentTime || 0;
        if (useMusicPlayerStore.getState().status === 'playing') {
          setStatus('paused', null);
        }
        void persistSessionSnapshot(pos);
      }}
      onWaiting={() => {
        if (deckId !== activeDeckRef.current) return;
        if (bufferingTimerRef.current === null) {
          bufferingTimerRef.current = window.setTimeout(() => {
            if (useMusicPlayerStore.getState().status === 'playing') {
              setStatus('buffering', null);
            }
          }, BUFFERING_DEBOUNCE_MS);
        }
        if (stallTimerRef.current === null) {
          stallTimerRef.current = window.setTimeout(() => {
            setStalledSince(Date.now());
          }, STALL_WATCHDOG_MS);
        }
      }}
      onTimeUpdate={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const cur = el.currentTime || 0;
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (durationSec || 0);
        publishPlaybackTime(cur);

        const dt = cur - lastTimeTickRef.current;
        if (dt > 0 && dt < 2.5 && !el.paused) {
          audibleSecondsRef.current += dt;
        }
        lastTimeTickRef.current = cur;

        if (!currentEntry) return;

        const nextEntry = userQueue[0] || contextQueue[0] || null;
        const remainingSec = dur > 0 ? Math.max(0, dur - cur) : Infinity;

        // T-15s Pre-Resolution of Next Track (§4.2) — skipped in offline localOnly mode
        if (
          !localOnly &&
          nextEntry &&
          remainingSec <= PRE_RESOLVE_LEAD_SECONDS &&
          preResolvedNextIdRef.current !== nextEntry.entry_id
        ) {
          preResolvedNextIdRef.current = nextEntry.entry_id;
          void preResolveQueueEntry(nextEntry);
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
          void recordMusicListeningEvent({
            entry: currentEntry,
            localEntityId: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
            artistNames: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
            kind: 'complete_listen',
            playedMs: Math.round(audibleSecondsRef.current * 1000),
            durationMs: Math.round(dur * 1000),
          });
        }

        // 15s listening history & last_player_session checkpoint
        const now = Date.now();
        if (now - lastCheckpointAtRef.current >= 15_000 && audibleSecondsRef.current >= 10) {
          lastCheckpointAtRef.current = now;
          void persistSessionSnapshot(cur);
          void recordListeningCheckpoint({
            entity_key: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
            kind: currentEntry.kind,
            ref: currentEntry.ref,
            recording_id: currentEntry.recording_id,
            release_id: currentEntry.release_id,
            title: currentEntry.title,
            artist_display: currentEntry.artist_display,
            art: currentEntry.art,
            cover_blob_key: currentEntry.cover_blob_key ?? null,
            position_ms: Math.round(cur * 1000),
            duration_ms: dur > 0 ? Math.round(dur * 1000) : currentEntry.duration_ms,
            completed: dur > 0 ? cur / dur >= 0.9 : false,
            last_played_at: now,
          });
        }
      }}
      onEnded={() => {
        if (deckId !== activeDeckRef.current) return;
        if (crossfadingEntryIdRef.current) return;
        clearWaitTimers();
        if (currentEntry && currentEntry.kind === 'song' && completedEntryRef.current !== currentEntry.entry_id) {
          completedEntryRef.current = currentEntry.entry_id;
          void recordMusicListeningEvent({
            entry: currentEntry,
            localEntityId: currentEntry.recording_id || currentEntry.ref?.id || currentEntry.entry_id,
            artistNames: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
            kind: 'complete_listen',
            playedMs: Math.round(audibleSecondsRef.current * 1000),
            durationMs: currentEntry.duration_ms,
          });
        }

        // Gapless handoff when standby deck is already buffered & ready (skip if sleep end_of_item or repeat=one)
        const nextEntry = userQueue[0] || contextQueue[0] || null;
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
