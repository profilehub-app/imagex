/**
 * Headless Persistent Music Audio Engine (Phase 8 / U4 — Plan 3 §4.1–§4.3).
 *
 * Mounted globally in App.tsx (never unmounts when leaving `music-lab`).
 * Responsibilities:
 * - Drives `<audio>` from `useMusicPlayerStore` (3-layer queue)
 * - Offline-first IDB ArrayBuffer/Blob resolution (with iOS lockscreen `data:` artwork)
 * - Automatic skip of offline-unavailable tracks when `offlineModeManual` is enabled
 * - T-15s pre-resolution of next track + 1 silent refresh on expired remote URL (500ms backoff)
 * - 300ms buffering debounce + 10s stall watchdog (`stalledSince`)
 * - Single audible focus with `<video>` via `musicPlaybackFocus.ts`
 * - Single MediaSession stack via `musicPlaybackSession.ts` (iOS spoken `-15s/+30s` rule)
 * - R1 listening events (`complete_listen` >=70%, `early_skip` <=15s) & 15s `last_player_session` checkpoints
 * - Synchronous Safe Mode teardown via `registerMusicSafetyCleanup`
 */

import React, { useEffect, useRef, useState } from 'react';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useContentSafetyStore } from '../../../store/useContentSafetyStore';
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

// ── High-Frequency Playback Time Pub/Sub (Zero Global Zustand Re-renders) ────

type TimeListener = (sec: number) => void;
const timeListeners = new Set<TimeListener>();
let latestTimeSec = 0;

export function getPlaybackTimeSec(): number {
  return latestTimeSec;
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

export const MusicAudioEngine: React.FC = () => {
  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);

  const generation = useMusicPlayerStore((s) => s.generation);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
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
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const recordings = useMusicStore((s) => s.recordings);
  const recordListeningCheckpoint = useMusicStore((s) => s.recordListeningCheckpoint);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const musicPlaybackRate = useMusicPreferencesStore((s) => s.musicPlaybackRate);
  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioSrc, setAudioSrc] = useState<string | null>(null);
  const [lockscreenArtSrc, setLockscreenArtSrc] = useState<string | null>(null);
  const [lockscreenArtMime, setLockscreenArtMime] = useState<string>('image/jpeg');

  const refreshedForGenRef = useRef<number>(-1);
  const preResolvedNextIdRef = useRef<string | null>(null);
  const lastCheckpointAtRef = useRef<number>(0);
  const audibleSecondsRef = useRef<number>(0);
  const lastTimeTickRef = useRef<number>(0);
  const completedEntryRef = useRef<string | null>(null);
  const bufferingTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);

  const activePlaybackRate =
    currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter')
      ? (spokenSpeedByEntity[currentEntry.ref?.id || currentEntry.entry_id] ?? 1)
      : musicPlaybackRate;

  // 1. Rehydrate last_player_session ONCE on boot (ALWAYS paused, never under Safe Mode)
  useEffect(() => {
    if (!safeModeEnabled) {
      void rehydrateLastSession(false);
    }
  }, [safeModeEnabled, rehydrateLastSession]);

  // 2. Register synchronous Safe Mode teardown cleanup
  useEffect(() => {
    return registerMusicSafetyCleanup(() => {
      const el = audioRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      if (bufferingTimerRef.current !== null) window.clearTimeout(bufferingTimerRef.current);
      if (stallTimerRef.current !== null) window.clearTimeout(stallTimerRef.current);
      setAudioSrc(null);
      setLockscreenArtSrc(null);
      publishPlaybackTime(0);
    });
  }, []);

  // 3. Enforce audio focus exclusivity with `<video>` (without touching video-player/*)
  useEffect(() => {
    return attachMusicPlaybackFocusCoordinator({
      onExternalAudibleMedia: () => {
        const el = audioRef.current;
        if (el && !el.paused) {
          el.pause();
        }
        if (useMusicPlayerStore.getState().status === 'playing') {
          setPlaying(false);
        }
      },
    });
  }, [setPlaying]);

  // 4. Sleep Timer duration watchdog
  useEffect(() => {
    if (sleepTimerMode !== 'duration' || !sleepTimerEndsAt) return;
    const msLeft = sleepTimerEndsAt - Date.now();
    if (msLeft <= 0) {
      setPlaying(false);
      useMusicPlayerStore.getState().setSleepTimer('off');
      return;
    }
    const timer = window.setTimeout(() => {
      setPlaying(false);
      useMusicPlayerStore.getState().setSleepTimer('off');
    }, msLeft);
    return () => window.clearTimeout(timer);
  }, [sleepTimerMode, sleepTimerEndsAt, setPlaying]);

  // 5. Resolve audio source & iOS lockscreen artwork when currentEntry/generation changes
  useEffect(() => {
    let cancelled = false;
    let createdAudioUrl: string | null = null;
    refreshedForGenRef.current = -1;
    preResolvedNextIdRef.current = null;
    audibleSecondsRef.current = 0;
    lastTimeTickRef.current = 0;
    completedEntryRef.current = null;

    async function load() {
      if (!currentEntry || safeModeEnabled) {
        setAudioSrc(null);
        setLockscreenArtSrc(null);
        publishPlaybackTime(0);
        return;
      }

      const recId = currentEntry.recording_id;
      const offEntry = recId ? offlineIndex[recId] : undefined;
      const epRec =
        currentEntry.kind === 'episode' && currentEntry.ref?.id
          ? podcastEpisodes[currentEntry.ref.id]
          : undefined;

      // Offline blob priority (songs & podcast episodes)
      const blobKey = offEntry?.blob_key || epRec?.offline_blob_key || null;
      if (blobKey) {
        const stored = await getAudioBlob(blobKey).catch(() => undefined);
        if (!cancelled && stored?.blob) {
          createdAudioUrl = URL.createObjectURL(stored.blob);
          setAudioSrc(createdAudioUrl);
          setPlaybackMeta({
            playbackSource: 'offline_blob',
            activeTelemetry: offEntry?.telemetry ?? null,
          });
        }
      } else if (offlineModeManual) {
        // Offline manual mode: skip unavailable tracks automatically (§7.2)
        if (!cancelled) {
          const next = nextTrack(false);
          if (!next) setStatus('paused', 'offline_unavailable');
        }
        return;
      } else if (currentEntry.kind === 'episode' && currentEntry.ref) {
        if (!cancelled) {
          setAudioSrc(getEpisodeStreamUrl(currentEntry.ref.provider, currentEntry.ref.id));
          setPlaybackMeta({ playbackSource: 'remote_stream' });
        }
      } else {
        const cachedAccess = getCachedPreResolvedAccess(currentEntry);
        const rec = recId ? recordings[recId] : undefined;
        const streamKey =
          rec?.track_id ||
          rec?.source_ref?.external_id ||
          (currentEntry.ref && currentEntry.ref.provider !== 'device' ? currentEntry.ref.id : recId) ||
          currentEntry.entry_id;
        const resolvedUrl = cachedAccess?.stream_path || getStreamAudioUrl(streamKey);
        if (!cancelled) {
          setAudioSrc(resolvedUrl);
          setPlaybackMeta({ playbackSource: 'remote_stream' });
        }
      }

      // Resolve iOS-safe lockscreen artwork (data: URL for offline blobs)
      const coverKey = offEntry?.cover_blob_key || currentEntry.cover_blob_key || null;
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
        setLockscreenArtSrc(currentEntry.art?.path || null);
        setLockscreenArtMime('image/jpeg');
      }
    }

    void load();

    return () => {
      cancelled = true;
      if (createdAudioUrl) URL.revokeObjectURL(createdAudioUrl);
    };
  }, [currentEntry?.entry_id, generation, safeModeEnabled, offlineModeManual]);

  // 6. Sync volume, muted, playbackRate, and play/pause intent
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = muted ? 0 : volume;
    el.playbackRate = activePlaybackRate;
    if ('preservesPitch' in el) {
      (el as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
    }
    if (!audioSrc || safeModeEnabled) {
      el.pause();
      return;
    }
    if (status === 'playing' || status === 'resolving') {
      claimAudioFocusForMusic();
      el.play()
        .then(() => {
          if (useMusicPlayerStore.getState().generation === generation) {
            setStatus('playing', null);
          }
        })
        .catch(() => {
          if (useMusicPlayerStore.getState().generation === generation) {
            setStatus('paused', null);
          }
        });
    } else if (status === 'paused' || status === 'idle' || status === 'ended') {
      el.pause();
    }
  }, [audioSrc, status, volume, muted, activePlaybackRate, safeModeEnabled, generation, setStatus]);

  // 7. Apply explicit seek requests
  useEffect(() => {
    if (seekRequestSec === null) return;
    const el = audioRef.current;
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

  // 8. Wire single MediaSession stack via video-player/engine/useMediaSession.ts (iOS spoken rule!)
  useMusicMediaSession({
    entry: currentEntry,
    active: Boolean(currentEntry && !safeModeEnabled),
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
      previousTrack(audioRef.current?.currentTime || 0);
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
      const cur = audioRef.current?.currentTime || 0;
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

  const handleAudioError = async () => {
    if (!currentEntry || safeModeEnabled) return;
    const snapGen = generation;
    const savedTime = audioRef.current?.currentTime || 0;

    // 1 silent refresh on expired remote URL (Plan 3 §4.2)
    if (refreshedForGenRef.current !== snapGen && currentEntry.ref && currentEntry.ref.provider !== 'device') {
      refreshedForGenRef.current = snapGen;
      const refreshed = await silentRefreshRemoteStream(
        currentEntry,
        snapGen,
        () => useMusicPlayerStore.getState().generation,
      );
      if (refreshed?.stream_path && useMusicPlayerStore.getState().generation === snapGen) {
        setAudioSrc(`${refreshed.stream_path}${refreshed.stream_path.includes('?') ? '&' : '?'}r=${Date.now()}`);
        if (savedTime > 1) requestSeek(savedTime);
        return;
      }
    }
    setStatus('error', 'stream_playback_error');
  };

  return (
    <audio
      ref={audioRef}
      {...{ [MUSIC_AUDIO_ATTR]: 'true' }}
      src={audioSrc || undefined}
      preload="metadata"
      className="hidden"
      onLoadedMetadata={(e) => {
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
        clearWaitTimers();
        setStatus('playing', null);
      }}
      onPause={(e) => {
        clearWaitTimers();
        const pos = e.currentTarget.currentTime || 0;
        if (useMusicPlayerStore.getState().status === 'playing') {
          setStatus('paused', null);
        }
        void persistSessionSnapshot(pos);
      }}
      onWaiting={() => {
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
        const el = e.currentTarget;
        const cur = el.currentTime || 0;
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (durationSec || 0);
        publishPlaybackTime(cur);

        // Accumulate true audible delta (ignore seeks > 2.5s jumps)
        const dt = cur - lastTimeTickRef.current;
        if (dt > 0 && dt < 2.5 && !el.paused) {
          audibleSecondsRef.current += dt;
        }
        lastTimeTickRef.current = cur;

        if (!currentEntry) return;

        // T-15s Pre-Resolution of Next Track (§4.2)
        const nextEntry = userQueue[0] || contextQueue[0] || null;
        if (
          nextEntry &&
          dur > 0 &&
          dur - cur <= PRE_RESOLVE_LEAD_SECONDS &&
          preResolvedNextIdRef.current !== nextEntry.entry_id
        ) {
          preResolvedNextIdRef.current = nextEntry.entry_id;
          void preResolveQueueEntry(nextEntry);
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
        nextTrack(true);
      }}
      onError={() => void handleAudioError()}
    />
  );
};
