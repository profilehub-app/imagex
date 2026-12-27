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
import { getEffectiveMusicMarket } from '../../../hooks/useMusicRegionProfile';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import type { MusicQueueEntry } from '../../../types/musicHub';
import { getAudioBlob, getCoverBlob } from '../../../services/musicOfflineDb';
import { setOfflinePhotoAudioPriority } from '../../../services/photoOfflineDb';
import {
  extractIdbCoverKey,
  getQueueCoverEdition,
  normalizeMusicCoverUrl,
  selectTrackArtCandidates,
} from '../../../services/musicCoverArt';
import {
  getCachedRemoteCoverBlob,
  getCoverBlobRevision,
  resolveSessionCoverUrl,
  subscribeCoverBlobCache,
} from '../../../services/musicCoverBlobCache';
import {
  getLockscreenArtEpoch,
  getLockscreenArtSync,
  normalizeCoverForLockscreen,
  setLockscreenArt,
} from '../../../services/musicLockscreenArtCache';
import {
  getPersistentCoverBlob,
  hasPersistentCoverHitSync,
} from '../../../services/musicPersistentCoverCache';
import { canAttemptNetwork } from '../../../services/musicServerHealth';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { getStreamAudioUrl } from '../../../services/musicApi';
import {
  hasMatchingOfflineCopy,
  matchesOccurrence,
  offlineAudioMatchesQueueSource,
  recordingMatchesQueueSource,
  resolveMatchingOfflineBlobKey,
} from '../../../services/musicPlaybackIdentity';

import {
  NON_RETRYABLE_STREAM_ERRORS,
  isMusicApiUrl,
  isStrictBotCheckProbe,
  probeStreamStatus,
} from '../../../services/musicStreamProbe';

function isBrowserNetworkOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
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
  RESOLVING_WATCHDOG_MS,
  STALL_WATCHDOG_MS,
  appendCacheBustParam,
  createBoundedReconnectController,
  evaluateRecoveryOnResume,
  getCachedPreResolvedAccess,
  isNearTrackEnd,
  preResolveQueueEntry,
  silentRefreshRemoteStream,
  type BoundedReconnectController,
  type ReconnectReason,
} from '../../../services/musicPlaybackResilience';
import {
  getPlaybackCacheKey,
  getUpcomingQueueEntry,
  isAudioElementReadyForPrefetch,
  musicPlaybackCache,
  musicPrefetchCoordinator,
} from '../../../services/musicPlaybackCache';
import {
  AUTOPLAY_FAILURE_COOLDOWN_MS,
  fetchAutoplayCandidates,
  pickAutoplaySeedEntry,
  shouldPopulateAutoplayQueue,
} from '../../../services/musicAutoplay';
import { enforceMusicLockscreenHandlers, useMusicMediaSession } from '../../../services/musicPlaybackSession';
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
const bufferedListeners = new Set<TimeListener>();
let latestTimeSec = 0;
let latestBufferedSec = 0;
let activeGraphSingleton: MusicAudioGraph | null = null;

export function getPlaybackTimeSec(): number {
  return latestTimeSec;
}

export function getPlaybackBufferedSec(): number {
  return latestBufferedSec;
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

export function subscribePlaybackBuffered(listener: TimeListener): () => void {
  bufferedListeners.add(listener);
  listener(latestBufferedSec);
  return () => {
    bufferedListeners.delete(listener);
  };
}

export function publishPlaybackTime(sec: number): void {
  latestTimeSec = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  for (const fn of timeListeners) {
    try {
      fn(latestTimeSec);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function publishPlaybackBuffered(sec: number): void {
  const next = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  if (next !== 0 && Math.abs(next - latestBufferedSec) < 0.25) return;
  latestBufferedSec = next;
  for (const fn of bufferedListeners) {
    try {
      fn(latestBufferedSec);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function readBufferedAheadSec(el: HTMLAudioElement): number {
  const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
  try {
    for (let i = 0; i < el.buffered.length; i += 1) {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (Number.isFinite(start) && Number.isFinite(end) && start <= cur + 0.5 && end >= cur) {
        return Math.max(0, end - cur);
      }
    }
  } catch {
    // Ignore detached/out-of-range TimeRanges errors
  }
  return 0;
}

function canSeekElementTo(el: HTMLAudioElement, targetSec: number, isIos: boolean): boolean {
  if (!Number.isFinite(targetSec) || targetSec <= 0) return false;
  if (!isIos) return el.readyState >= 1;
  try {
    for (let i = 0; i < el.seekable.length; i += 1) {
      const start = el.seekable.start(i);
      const end = el.seekable.end(i);
      if (Number.isFinite(start) && Number.isFinite(end) && targetSec >= start - 0.1 && targetSec <= end + 0.5) {
        return true;
      }
    }
  } catch {
    // Ignore detached/out-of-range TimeRanges errors
  }
  return false;
}

function readBufferedEndSec(el: HTMLAudioElement): number {
  if (!el.buffered || el.buffered.length === 0) return 0;
  const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
  let maxEnd = 0;
  for (let i = 0; i < el.buffered.length; i += 1) {
    try {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (!Number.isFinite(end)) continue;
      if (cur >= start - 0.5 && cur <= end + 0.5) return end;
      if (end > maxEnd) maxEnd = end;
    } catch {
      // Ignore transient TimeRanges errors
    }
  }
  return maxEnd;
}

function readMaxBufferedEndSec(el: HTMLAudioElement): number {
  if (!el.buffered || el.buffered.length === 0) return 0;
  let maxEnd = 0;
  for (let i = 0; i < el.buffered.length; i += 1) {
    try {
      const end = el.buffered.end(i);
      if (Number.isFinite(end) && end > maxEnd) maxEnd = end;
    } catch {
      // Ignore transient TimeRanges errors
    }
  }
  return maxEnd;
}

const COVER_URL_ID_RE = /^\/api\/music\/metadata\/covers\/([a-f0-9]{64})\.(?:jpg|png)(?:\?.*)?$/i;

function extractCoverIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = COVER_URL_ID_RE.exec(url.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

function buildPersistentCoverLookupUrls(url: string): string[] {
  const normalized = normalizeMusicCoverUrl(url) ?? url;
  const cleaned = normalized.trim();
  if (!cleaned) return [];
  const withoutLocalOnly = cleaned.replace(/\?local_only=1$/i, '');
  if (withoutLocalOnly !== cleaned) return [cleaned, withoutLocalOnly];
  if (/^\/api\/music\/metadata\/covers\/[a-f0-9]{64}\.(?:jpg|png)$/i.test(cleaned)) {
    return [cleaned, `${cleaned}?local_only=1`];
  }
  return [cleaned];
}

async function lookupPersistentCoverBlob(url: string): Promise<{ blob: Blob; stale: boolean } | null> {
  const normalized = normalizeMusicCoverUrl(url) ?? url;
  for (const candidate of buildPersistentCoverLookupUrls(normalized)) {
    const hit = await getPersistentCoverBlob(candidate).catch(() => null);
    if (hit?.blob) return hit;
  }
  return null;
}

function hasPersistentCoverHitAnySync(url: string): boolean {
  const normalized = normalizeMusicCoverUrl(url) ?? url;
  return buildPersistentCoverLookupUrls(normalized).some((candidate) => hasPersistentCoverHitSync(candidate));
}

function getCachedRemoteCoverBlobAny(url: string): Blob | null {
  const normalized = normalizeMusicCoverUrl(url) ?? url;
  for (const candidate of buildPersistentCoverLookupUrls(normalized)) {
    const hit = getCachedRemoteCoverBlob(candidate);
    if (hit) return hit;
  }
  return null;
}

function buildLockscreenLocalKeys(
  entry: MusicQueueEntry,
  selectedIdbKey: string | null,
  offlineIndex: Record<string, { cover_blob_key?: string | null; release_id?: string | null } | undefined>,
  releases: Record<string, { cover_art?: { cover_id?: string | null } | null } | undefined>,
  selectedArtwork?: string | null,
): string[] {
  const recordingId = entry.recording_id ?? null;
  const offlineRec = recordingId ? offlineIndex[recordingId] : undefined;
  const offlineCoverKey = offlineRec?.cover_blob_key ?? null;
  const rawReleaseId = (entry.release_id ?? offlineRec?.release_id ?? entry.album_ref?.id ?? null)?.trim() || null;
  const ytCatalogReleaseKey = rawReleaseId
    ? (rawReleaseId.startsWith('catalog:')
      ? `catalog-cover:${rawReleaseId}`
      : `catalog-cover:catalog:youtube_music:${rawReleaseId}`)
    : null;
  const strippedYtReleaseKey =
    rawReleaseId && rawReleaseId.startsWith('catalog:youtube_music:')
      ? `catalog-cover:${rawReleaseId.slice('catalog:youtube_music:'.length)}`
      : null;
  const albumRefCatalogKey =
    entry.album_ref && entry.album_ref.id
      ? (entry.album_ref.provider === 'device'
        ? `catalog-cover:${entry.album_ref.id}`
        : `catalog-cover:catalog:${entry.album_ref.provider}:${entry.album_ref.id}`)
      : null;
  const coverId =
    (rawReleaseId ? releases[rawReleaseId]?.cover_art?.cover_id : null) ??
    (rawReleaseId && !rawReleaseId.startsWith('catalog:')
      ? releases[`catalog:youtube_music:${rawReleaseId}`]?.cover_art?.cover_id
      : null) ??
    (entry.album_ref && entry.album_ref.provider !== 'device'
      ? releases[`catalog:${entry.album_ref.provider}:${entry.album_ref.id}`]?.cover_art?.cover_id
      : null) ??
    (entry.album_ref?.id ? releases[entry.album_ref.id]?.cover_art?.cover_id : null) ??
    extractCoverIdFromUrl(selectedArtwork) ??
    extractCoverIdFromUrl(entry.art?.path) ??
    extractCoverIdFromUrl(entry.album_art?.path) ??
    null;

  return Array.from(
    new Set(
      [
        selectedIdbKey,
        offlineCoverKey,
        recordingId ? `track-cover:${recordingId}` : null,
        rawReleaseId ? `catalog-cover:${rawReleaseId}` : null,
        ytCatalogReleaseKey,
        coverId ? `cover:${coverId}` : null,
        strippedYtReleaseKey,
        albumRefCatalogKey,
      ].filter((k): k is string => Boolean(k)),
    ),
  );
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
  isPlaybackCacheUrl: boolean;
  ready: boolean;
  playbackSource: 'offline_blob' | 'remote_stream';
}

interface PreloadedOfflineTrack {
  entryId: string;
  recordingId: string | null;
  url: string;
  offlineRev: number;
}

function setIosAudioSessionType(mode: 'playback' | 'auto'): void {
  if (typeof navigator === 'undefined' || !isIosWebKit()) return;
  try {
    const audioSession = (navigator as Navigator & {
      audioSession?: { type?: string };
    }).audioSession;
    if (audioSession && audioSession.type !== mode) {
      audioSession.type = mode;
    }
  } catch {
    // Ignore unsupported or read-only audioSession implementations.
  }
}

function ensureIosPlaybackAudioSession(): void {
  setIosAudioSessionType('playback');
}

export const MusicAudioEngine: React.FC<{ localOnly?: boolean }> = ({ localOnly = false }) => {
  const safeModeEnabled = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, localOnly));

  const generation = useMusicPlayerStore((s) => s.generation);
  const status = useMusicPlayerStore((s) => s.status);
  const stalledSince = useMusicPlayerStore((s) => s.stalledSince);
  const playbackSource = useMusicPlayerStore((s) => s.playbackSource);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const autoplayQueue = useMusicPlayerStore((s) => s.autoplayQueue);
  const progressiveContext = useMusicPlayerStore((s) => s.progressiveContext);
  const sessionHistory = useMusicPlayerStore((s) => s.sessionHistory);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const retryRequestNonce = useMusicPlayerStore((s) => s.retryRequestNonce);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const youtubeEmbedFallback = useMusicPlayerStore((s) => s.youtubeEmbedFallback);
  const language = useAppStore((s) => s.settings.language);
  const rawSelectedArtwork = useMusicPlayerCover(connectMode === 'remote_controlling' ? null : currentEntry, language, localOnly);
  const selectedArtwork = rawSelectedArtwork
    ? (normalizeMusicCoverUrl(rawSelectedArtwork) ?? rawSelectedArtwork)
    : null;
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
  const setReconnectState = useMusicPlayerStore((s) => s.setReconnectState);
  const setAutoplayQueue = useMusicPlayerStore((s) => s.setAutoplayQueue);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const previousTrack = useMusicPlayerStore((s) => s.previousTrack);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const clearSeekRequest = useMusicPlayerStore((s) => s.clearSeekRequest);
  const persistSessionSnapshot = useMusicPlayerStore((s) => s.persistSessionSnapshot);
  const rehydrateLastSession = useMusicPlayerStore((s) => s.rehydrateLastSession);

  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const currentLockscreenReleaseId = (
    currentEntry?.release_id ??
    (currentEntry?.recording_id ? offlineIndex[currentEntry.recording_id]?.release_id : null) ??
    currentEntry?.album_ref?.id ??
    null
  )?.trim() || null;
  const currentReleaseCoverId = useMusicStore((s) => {
    if (!currentLockscreenReleaseId) return null;
    const albumRef = currentEntry?.album_ref;
    return (
      s.releases[currentLockscreenReleaseId]?.cover_art?.cover_id ??
      (!currentLockscreenReleaseId.startsWith('catalog:')
        ? s.releases[`catalog:youtube_music:${currentLockscreenReleaseId}`]?.cover_art?.cover_id
        : null) ??
      (albumRef && albumRef.provider !== 'device'
        ? s.releases[`catalog:${albumRef.provider}:${albumRef.id}`]?.cover_art?.cover_id
        : null) ??
      (albumRef?.id ? s.releases[albumRef.id]?.cover_art?.cover_id : null) ??
      null
    );
  });
  const offlineAudioRevisionByRecording = useMusicStore((s) => s.offlineAudioRevisionByRecording);
  const recordListeningCheckpoint = useMusicStore((s) => s.recordListeningCheckpoint);
  const hydrateOfflineLibrary = useMusicStore((s) => s.hydrateOfflineLibrary);

  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const autoplayEnabled = useMusicPreferencesStore((s) => s.autoplayEnabled);
  const explicitFilter = useMusicPreferencesStore((s) => s.explicitFilter);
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
  const deckASrcRef = useRef<string | null>(null);
  const deckBSrcRef = useRef<string | null>(null);
  deckASrcRef.current = deckASrc;
  deckBSrcRef.current = deckBSrc;
  const [loadedDeckGen, setLoadedDeckGen] = useState<number>(-1);
  const loadedDeckGenRef = useRef<number>(-1);
  const deckMediaRef = useRef<Record<DeckId, { gen: number; src: string | null }>>({
    A: { gen: -1, src: null },
    B: { gen: -1, src: null },
  });
  const [lockscreenArtSrc, setLockscreenArtSrc] = useState<string | null>(null);
  const [lockscreenArtMime, setLockscreenArtMime] = useState<string>('image/jpeg');
  const artworkRequestIdRef = useRef<number>(0);
  const artworkGraceTimerRef = useRef<number | null>(null);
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
  const activeCacheUrlRef = useRef<string | null>(null);
  const handedOffPlaybackSourceRef = useRef<'offline_blob' | 'remote_stream'>('offline_blob');
  const standbyStateRef = useRef<StandbyDeckState | null>(null);
  const reconnectControllerRef = useRef<BoundedReconnectController | null>(null);
  const lastProbedStreamErrorRef = useRef<string | null>(null);
  const executeRemoteReconnectRef = useRef<
    (ctx: { generation: number; attempt: number; maxAttempts: number; reason: ReconnectReason }) => Promise<boolean>
  >(async () => false);
  const completeTrackAtEofRef = useRef<(deckId: DeckId, expectedGen: number) => void>(() => undefined);
  const continuousPlaySecRef = useRef<{ gen: number; sec: number }>({ gen: -1, sec: 0 });
  const lastRepeatOneResetAtRef = useRef<number>(0);
  const promotedEntryIdRef = useRef<string | null>(null);
  const crossfadeTimerRef = useRef<number | null>(null);
  const crossfadingEntryIdRef = useRef<string | null>(null);
  const sleepFadeMultiplierRef = useRef<number>(1);

  const preloadedNextOfflineRef = useRef<PreloadedOfflineTrack | null>(null);
  const preloadingNextEntryIdRef = useRef<string | null>(null);
  const isHandingOffRef = useRef<boolean>(false);
  const isReconnectingReloadRef = useRef<boolean>(false);
  const eofGraceTimerRef = useRef<number | null>(null);
  const handedOffEntryIdRef = useRef<string | null>(null);
  const playInFlightGenRef = useRef<number | null>(null);
  const pendingRecoverySeekRef = useRef<{ generation: number; timeSec: number } | null>(null);
  const localBlobRecoveryGenRef = useRef<number>(-1);
  const clampedDurationRef = useRef<{ gen: number; durationSec: number } | null>(null);
  const earlyEndedGenRef = useRef<number>(-1);
  const pendingListeningEventsRef = useRef<RecordMusicEventInput[]>([]);
  const autoplayCooldownRef = useRef<{ key: string; until: number }>({ key: '', until: 0 });

  const refreshedForGenRef = useRef<number>(-1);
  const preResolvedNextIdRef = useRef<string | null>(null);
  const warmup = useRef<AbortController | null>(null);
  const safeModeEnabledRef = useRef<boolean>(safeModeEnabled);
  safeModeEnabledRef.current = safeModeEnabled;
  const lockscreenTimerRef = useRef<number | null>(null);
  const lastHiddenAtRef = useRef<number>(0);
  const mediaSessionPausedAtRef = useRef<number>(0);
  const minimizeResumeGenRef = useRef<number>(-1);
  const upcomingEntryForPrefetch = getUpcomingQueueEntry({
    currentEntry,
    userQueue,
    contextQueue,
    autoplayQueue,
    sessionHistory,
    repeat,
    sleepTimerMode,
    autoplayEnabled,
  });
  const upcomingId = upcomingEntryForPrefetch?.entry_id;
  const upcomingCacheKey = getPlaybackCacheKey(upcomingEntryForPrefetch);
  const currentCacheKey = getPlaybackCacheKey(currentEntry);
  useEffect(() => {
    if (
      safeModeEnabled ||
      localOnly ||
      offlineModeManual ||
      isBrowserNetworkOffline() ||
      connectMode === 'remote_controlling'
    ) {
      musicPrefetchCoordinator.cancel();
    } else {
      if (
        musicPrefetchCoordinator.activeKey &&
        musicPrefetchCoordinator.activeKey !== upcomingCacheKey &&
        musicPrefetchCoordinator.activeKey !== currentCacheKey
      ) {
        musicPrefetchCoordinator.cancel();
      }
      // If an upcoming track just appeared (e.g. Autoplay populated after current track finished loading),
      // immediately kick off proactive prefetch so track-end handoff is instant on Desktop, iOS & Android.
      if (upcomingCacheKey) {
        maybeTriggerProactivePrefetch(getActiveEl());
      }
    }
    return () => {
      warmup.current?.abort();
      warmup.current = null;
      preResolvedNextIdRef.current = null;
    };
  }, [
    generation,
    upcomingId,
    upcomingCacheKey,
    currentCacheKey,
    localOnly,
    offlineModeManual,
    safeModeEnabled,
    repeat,
    sleepTimerMode,
    connectMode,
  ]);

  // Layer 3 Autoplay Engine: populate/top-up `autoplayQueue` automatically when enabled and L1+L2 <= 2
  const progressiveContextPending = Boolean(
    progressiveContext && progressiveContext.state !== 'complete',
  );
  const autoplaySeedEntry = pickAutoplaySeedEntry({
    currentEntry,
    userQueue,
    contextQueue,
    autoplayQueue,
  });
  const autoplaySeedKey = autoplaySeedEntry
    ? `${autoplaySeedEntry.entry_id}:${autoplaySeedEntry.recording_id ?? ''}:${autoplaySeedEntry.ref?.id ?? ''}`
    : '';
  useEffect(() => {
    if (
      !shouldPopulateAutoplayQueue({
        autoplayEnabled,
        safeModeEnabled,
        connectMode,
        currentEntry,
        userQueue,
        contextQueue,
        autoplayQueue,
        progressiveContextPending,
      }) ||
      !currentEntry
    ) {
      return;
    }

    const offlineOnly = localOnly || offlineModeManual;
    const attemptKey = `${autoplaySeedKey}|${offlineOnly ? 'off' : 'on'}|${autoplayQueue.length}`;
    if (
      autoplayCooldownRef.current.key === attemptKey &&
      Date.now() < autoplayCooldownRef.current.until
    ) {
      return;
    }

    const ctrl = new AbortController();
    const snapEntryId = currentEntry.entry_id;
    const musicState = useMusicStore.getState();
    const resolvedLocale: 'pt-BR' | 'en-US' = language === 'en-US' ? 'en-US' : 'pt-BR';
    const resolvedMarket = getEffectiveMusicMarket(resolvedLocale);

    void fetchAutoplayCandidates({
      currentEntry,
      userQueue,
      contextQueue,
      autoplayQueue,
      sessionHistory,
      recordings: musicState.recordings,
      offlineIndex: musicState.offlineIndex,
      likedTracks: musicState.likedTracks,
      explicitFilter,
      offlineOnly,
      locale: resolvedLocale,
      market: resolvedMarket,
      signal: ctrl.signal,
    })
      .then((newEntries) => {
        if (ctrl.signal.aborted) return;
        const latestPlayer = useMusicPlayerStore.getState();
        const latestPrefs = useMusicPreferencesStore.getState();
        if (
          !latestPrefs.autoplayEnabled ||
          selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current) ||
          latestPlayer.connectMode === 'remote_controlling' ||
          latestPlayer.currentEntry?.entry_id !== snapEntryId
        ) {
          return;
        }
        if (newEntries.length === 0) {
          autoplayCooldownRef.current = {
            key: attemptKey,
            until: Date.now() + AUTOPLAY_FAILURE_COOLDOWN_MS,
          };
          return;
        }
        autoplayCooldownRef.current = { key: '', until: 0 };
        const existingIds = new Set(latestPlayer.autoplayQueue.map((e) => e.recording_id || e.entry_id));
        const dedupedNew = newEntries.filter((e) => !existingIds.has(e.recording_id || e.entry_id));
        if (dedupedNew.length > 0) {
          setAutoplayQueue([...latestPlayer.autoplayQueue, ...dedupedNew]);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          autoplayCooldownRef.current = {
            key: attemptKey,
            until: Date.now() + AUTOPLAY_FAILURE_COOLDOWN_MS,
          };
        }
      });

    return () => {
      ctrl.abort();
    };
  }, [
    autoplayEnabled,
    safeModeEnabled,
    connectMode,
    currentEntry?.entry_id,
    userQueue.length,
    contextQueue.length,
    autoplayQueue.length,
    progressiveContextPending,
    autoplaySeedKey,
    localOnly,
    offlineModeManual,
    explicitFilter,
    language,
    setAutoplayQueue,
  ]);
  const lastCheckpointAtRef = useRef<number>(0);
  const audibleSecondsRef = useRef<number>(0);
  const lastTimeTickRef = useRef<number>(0);
  const completedEntryRef = useRef<string | null>(null);
  const bufferingTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const watchdogSnapshotRef = useRef<{ gen: number; currentTime: number; bufferedEnd: number } | null>(null);
  const lastNetworkProgressAtRef = useRef<{ gen: number; at: number }>({ gen: -1, at: 0 });
  const watchdogArmedAtRef = useRef<number>(0);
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
      if (deckARef.current) {
        deckARef.current.volume = 1;
        deckARef.current.muted = false;
      }
      if (deckBRef.current) {
        deckBRef.current.volume = 1;
        deckBRef.current.muted = false;
      }
    } else {
      // Sync `.muted` explicitly so iOS Safari/PWA (where `.volume` is read-only) actually mutes.
      const shouldMute = Boolean(muted) || effective <= 0;
      const activeEl = getActiveEl();
      if (activeEl) {
        activeEl.volume = effective;
        activeEl.muted = shouldMute;
      }
      const standbyEl = getDeckEl(getStandbyDeckId());
      if (standbyEl) {
        standbyEl.muted = shouldMute;
      }
    }
  };

  const cancelCrossfade = () => {
    if (crossfadeTimerRef.current !== null) {
      window.clearInterval(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    crossfadingEntryIdRef.current = null;
  };

  const getReconnectController = (): BoundedReconnectController => {
    if (!reconnectControllerRef.current) {
      reconnectControllerRef.current = createBoundedReconnectController({
        onStateChange: ({ attempt, maxAttempts, exhausted }) => {
          setReconnectState({ attempt, maxAttempts, exhausted });
        },
        onExecuteAttempt: (ctx) => executeRemoteReconnectRef.current(ctx),
        onExhausted: ({ generation: snapGen }) => {
          const latest = useMusicPlayerStore.getState();
          if (latest.generation !== snapGen) return;
          clearWaitTimers(true);
          if (!latest.stalledSince) {
            setStalledSince(Date.now());
          }
          setStatus(
            'error',
            isBrowserNetworkOffline() ? 'stream_network_offline' : 'stream_playback_error',
          );
        },
      });
    }
    return reconnectControllerRef.current;
  };

  const releaseActiveCacheUrl = (urlToRelease = activeCacheUrlRef.current) => {
    if (!urlToRelease) return;
    if (activeCacheUrlRef.current === urlToRelease) {
      activeCacheUrlRef.current = null;
    }
    musicPlaybackCache.releaseUrl(urlToRelease);
  };

  const clearStandby = () => {
    const prev = standbyStateRef.current;
    standbyStateRef.current = null;
    const standbyId = getStandbyDeckId();
    deckMediaRef.current[standbyId] = { gen: -1, src: null };
    const standbyEl = getDeckEl(standbyId);
    if (standbyEl) {
      standbyEl.pause();
      standbyEl.preload = 'metadata';
    }
    setDeckSrc(standbyId, null);
    if (prev?.isPlaybackCacheUrl) {
      musicPlaybackCache.releaseUrl(prev.url);
    } else if (prev?.isObjectUrl) {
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

  const isEntryStoredOffline = (entry: MusicQueueEntry): boolean => {
    return hasMatchingOfflineCopy(entry, useMusicStore.getState());
  };

  const resolveRemoteUrlForPrefetch = async (
    entry: MusicQueueEntry,
    signal: AbortSignal,
  ): Promise<string | null> => {
    if (entry.catalogOccurrence) {
      if (!matchesOccurrence(entry)) return null;
      return readyStreamUrl(entry.catalogOccurrence) ??
        (await verifiedStreamUrl(entry.catalogOccurrence, false, signal).catch(() => null));
    }
    return readyRemoteSource(entry);
  };

  const currentTrackCacheProgressRef = useRef<{ key: string; ratio: number }>({ key: '', ratio: 0 });

  const publishEffectiveBuffered = (el: HTMLAudioElement | null, entry: MusicQueueEntry | null, durSec?: number | null) => {
    const elBuf = el ? readBufferedEndSec(el) : 0;
    const ps = useMusicPlayerStore.getState();
    const effDur =
      typeof durSec === 'number' && Number.isFinite(durSec) && durSec > 0
        ? durSec
        : (el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (ps.durationSec || 0));
    if (!entry || effDur <= 0) {
      publishPlaybackBuffered(elBuf);
      return;
    }
    const curKey = getPlaybackCacheKey(entry);
    if (ps.playbackSource === 'offline_blob' || (curKey && musicPlaybackCache.has(curKey))) {
      publishPlaybackBuffered(Math.max(elBuf, effDur));
      return;
    }
    if (curKey && currentTrackCacheProgressRef.current.key === curKey && currentTrackCacheProgressRef.current.ratio > 0) {
      publishPlaybackBuffered(Math.max(elBuf, currentTrackCacheProgressRef.current.ratio * effDur));
      return;
    }
    publishPlaybackBuffered(elBuf);
  };

  const maybeTriggerProactivePrefetch = (el: HTMLAudioElement | null, forceLoaded = false) => {
    if (
      safeModeEnabled ||
      localOnlyRef.current ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      isBrowserNetworkOffline()
    ) {
      return;
    }
    const ps = useMusicPlayerStore.getState();
    if (!ps.currentEntry || ps.connectMode === 'remote_controlling') return;
    if (ps.status !== 'playing' && ps.status !== 'resolving' && ps.status !== 'buffering') return;

    const isLocalOrCached =
      forceLoaded ||
      ps.playbackSource === 'offline_blob' ||
      Boolean(activeCacheUrlRef.current);

    if (!isAudioElementReadyForPrefetch(el, { isLocalOrCached, fallbackDurationSec: ps.durationSec, aheadLeadSec: 5 })) {
      return;
    }

    const activeEntry = ps.currentEntry;
    const curKey = getPlaybackCacheKey(activeEntry);
    const upcoming = getUpcomingQueueEntry({
      currentEntry: activeEntry,
      userQueue: ps.userQueue,
      contextQueue: ps.contextQueue,
      autoplayQueue: ps.autoplayQueue,
      sessionHistory: ps.sessionHistory,
      repeat: ps.repeat,
      sleepTimerMode: ps.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });

    const prefetchUpcomingTrack = () => {
      const latest = useMusicPlayerStore.getState();
      if (
        !latest.currentEntry ||
        latest.currentEntry.entry_id !== activeEntry.entry_id ||
        localOnlyRef.current ||
        useMusicPreferencesStore.getState().offlineModeManual ||
        selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current)
      ) {
        return;
      }
      if (!upcoming || isEntryStoredOffline(upcoming)) return;
      const nextKey = getPlaybackCacheKey(upcoming);
      if (!nextKey || musicPlaybackCache.has(nextKey)) return;
      if (musicPrefetchCoordinator.activeKey === nextKey) return;
      void musicPrefetchCoordinator.prefetch(upcoming, (sig) =>
        resolveRemoteUrlForPrefetch(upcoming, sig),
      );
    };

    // Priority 1: Load 100% of the CURRENT track first (reporting live progress to the scrubber bar),
    // then immediately prefetch 100% of the NEXT track in queue.
    if (
      !isLocalOrCached &&
      !isEntryStoredOffline(activeEntry) &&
      curKey &&
      !musicPlaybackCache.has(curKey) &&
      !musicPrefetchCoordinator.isOversized(curKey)
    ) {
      if (musicPrefetchCoordinator.activeKey !== curKey) {
        currentTrackCacheProgressRef.current = { key: curKey, ratio: 0 };
        void musicPrefetchCoordinator
          .prefetch(
            activeEntry,
            (sig) => resolveRemoteUrlForPrefetch(activeEntry, sig),
            (ratio) => {
              const latest = useMusicPlayerStore.getState();
              if (!latest.currentEntry || latest.currentEntry.entry_id !== activeEntry.entry_id) return;
              currentTrackCacheProgressRef.current = { key: curKey, ratio };
              publishEffectiveBuffered(getActiveEl(), activeEntry, latest.durationSec);
            },
          )
          .then(() => {
            const latest = useMusicPlayerStore.getState();
            if (latest.currentEntry?.entry_id === activeEntry.entry_id) {
              publishEffectiveBuffered(getActiveEl(), activeEntry, latest.durationSec);
            }
            prefetchUpcomingTrack();
          });
      }
      return;
    }

    // Priority 2: Current track is already 100% cached/offline (or oversized) -> prefetch next track.
    prefetchUpcomingTrack();
  };

  const resolveEntryAudioSource = async (
    entry: MusicQueueEntry,
    signal?: AbortSignal,
  ): Promise<{
    url: string;
    isObjectUrl: boolean;
    isPlaybackCacheUrl: boolean;
    playbackSource: 'offline_blob' | 'remote_stream';
  } | null> => {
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

    const blobKey = resolveMatchingOfflineBlobKey(entry, musicState);
    if (blobKey) {
      const stored = await getAudioBlob(blobKey).catch((err) => {
        console.warn('[IMAGEX Music] Failed to read offline audio blob', { blobKey, err });
        return undefined;
      });
      if (stored?.blob) {
        const normalizedBlob = await patchFragmentedMp4BlobIfNeeded(stored.blob);
        return {
          url: URL.createObjectURL(normalizedBlob),
          isObjectUrl: true,
          isPlaybackCacheUrl: false,
          playbackSource: 'offline_blob',
        };
      }
    }

    if (entry.catalogOccurrence && !matchesOccurrence(entry)) throw new Error('catalog_recording_changed');

    // Playback Cache hit (instant Previous / prefetched Next with zero network re-fetch)
    const cacheKey = getPlaybackCacheKey(entry);
    if (cacheKey) {
      const hit = musicPlaybackCache.acquireUrl(cacheKey);
      if (hit) {
        return {
          url: hit.url,
          isObjectUrl: false,
          isPlaybackCacheUrl: true,
          playbackSource: 'remote_stream',
        };
      }
    }

    if (
      localOnlyRef.current ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      isBrowserNetworkOffline()
    ) {
      return null;
    }

    const url = readyRemoteSource(entry) ?? (entry.catalogOccurrence
      ? await verifiedStreamUrl(entry.catalogOccurrence, false, signal) : null);
    return url ? { url, isObjectUrl: false, isPlaybackCacheUrl: false, playbackSource: 'remote_stream' } : null;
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
    const latestNext = getUpcomingQueueEntry({
      currentEntry: latestPlayer.currentEntry,
      userQueue: latestPlayer.userQueue,
      contextQueue: latestPlayer.contextQueue,
      autoplayQueue: latestPlayer.autoplayQueue,
      sessionHistory: latestPlayer.sessionHistory,
      repeat: latestPlayer.repeat,
      sleepTimerMode: latestPlayer.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });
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
    const postPlayer = useMusicPlayerStore.getState();
    const postNext = getUpcomingQueueEntry({
      currentEntry: postPlayer.currentEntry,
      userQueue: postPlayer.userQueue,
      contextQueue: postPlayer.contextQueue,
      autoplayQueue: postPlayer.autoplayQueue,
      sessionHistory: postPlayer.sessionHistory,
      repeat: postPlayer.repeat,
      sleepTimerMode: postPlayer.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });
    const postLocked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current);
    const postRev = recId
      ? (useMusicStore.getState().offlineAudioRevisionByRecording[recId] ?? 0)
      : 0;
    if (
      postLocked ||
      preloadingNextEntryIdRef.current !== expectedEntryId ||
      postNext?.entry_id !== expectedEntryId ||
      postRev !== expectedRev
    ) {
      if (preloadingNextEntryIdRef.current === expectedEntryId) {
        preloadingNextEntryIdRef.current = null;
      }
      return;
    }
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

  // 1. Hydrate offline library + rehydrate last_player_session ONCE on boot (ALWAYS paused, never under Safe Mode)
  useEffect(() => {
    if (!safeModeEnabled) {
      void hydrateOfflineLibrary()
        .catch(() => undefined)
        .finally(() => {
          void rehydrateLastSession(false);
        });
    }
  }, [safeModeEnabled, hydrateOfflineLibrary, rehydrateLastSession]);

  // 1b. Flush deferred listening events and auto-recover stalled remote playback on visibility/online
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const triggerResumeRecovery = (trigger: 'visibility' | 'online') => {
      const ps = useMusicPlayerStore.getState();
      const activeEl = getActiveEl();
      const locked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current);
      if (
        activeEl &&
        ps.currentEntry &&
        !locked &&
        ps.connectMode !== 'remote_controlling' &&
        (ps.status === 'playing' || ps.status === 'buffering' || ps.status === 'resolving' || ps.status === 'error')
      ) {
        const dur = getEffectiveTrackDurationSec(activeEl, ps);
        if (activeEl.ended || isNearTrackEnd(activeEl.currentTime, dur, 1.0)) {
          completeTrackAtEofRef.current(activeDeckRef.current, ps.generation);
          return;
        }
      }
      const action = evaluateRecoveryOnResume({
        hasEntry: Boolean(ps.currentEntry),
        isRemoteStream: ps.playbackSource !== 'offline_blob' && !activeCacheUrlRef.current,
        isOfflineOrLocked:
          localOnlyRef.current ||
          useMusicPreferencesStore.getState().offlineModeManual ||
          isBrowserNetworkOffline() ||
          locked,
        isRemoteControlling: ps.connectMode === 'remote_controlling',
        status: ps.status,
        stalledSince: ps.stalledSince,
        reconnectExhausted: ps.reconnectExhausted,
        audioPaused: activeEl ? activeEl.paused : true,
        audioEnded: activeEl ? activeEl.ended : false,
        trigger,
      });
      if (action === 'noop') return;
      if (!ps.stalledSince) {
        setStalledSince(Date.now());
      }
      getReconnectController().scheduleRetry(ps.generation, trigger, {
        immediate: true,
        resetAttempts: action === 'retry_immediate_reset',
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        flushPendingListeningEvents();
        triggerResumeRecovery('visibility');
      } else {
        const nowMs = Date.now();
        lastHiddenAtRef.current = nowMs;
        const ps = useMusicPlayerStore.getState();
        if (ps.status !== 'paused') {
          minimizeResumeGenRef.current = -1;
        }
        if (safeModeEnabledRef.current || ps.connectMode === 'remote_controlling') return;
        if (
          ps.currentEntry &&
          ps.currentEntry.kind !== 'episode' &&
          ps.currentEntry.kind !== 'chapter' &&
          (ps.status === 'playing' || ps.status === 'buffering')
        ) {
          enforceMusicLockscreenHandlers({
            onPreviousTrack: () => useMusicPlayerStore.getState().previousTrack(getActiveEl()?.currentTime || 0),
            onNextTrack: () => useMusicPlayerStore.getState().nextTrack(false),
            isPlaying: true,
          });
        }
        // Handle iOS case where spurious pause fired right before visibilitychange -> hidden
        const activeEl = getActiveEl();
        if (
          isIosWebKit() &&
          activeEl &&
          activeEl.paused &&
          !activeEl.ended &&
          !activeEl.error &&
          activeEl.readyState >= 2 &&
          (ps.status === 'playing' || ps.status === 'buffering') &&
          nowMs - mediaSessionPausedAtRef.current > 1500 &&
          minimizeResumeGenRef.current !== ps.generation
        ) {
          minimizeResumeGenRef.current = ps.generation;
          const snapGen = ps.generation;
          activeEl
            .play()
            .then(() => {
              if (
                useMusicPlayerStore.getState().generation === snapGen &&
                !safeModeEnabledRef.current &&
                Date.now() - mediaSessionPausedAtRef.current > 1500
              ) {
                setStatus('playing', null);
              }
            })
            .catch(() => {
              if (
                useMusicPlayerStore.getState().generation === snapGen &&
                !safeModeEnabledRef.current &&
                activeEl.paused
              ) {
                setStatus('paused', null);
              }
            });
        }
      }
    };
    const handleOnline = () => {
      const ps = useMusicPlayerStore.getState();
      const activeEl = getActiveEl();
      if (ps.currentEntry && ps.errorCode === 'offline_unavailable' && !activeEl?.getAttribute('src')) {
        setOnlineRecoveryNonce((n) => n + 1);
        return;
      }
      triggerResumeRecovery('online');
    };
    const handleOffline = () => {
      musicPrefetchCoordinator.cancel();
      const ps = useMusicPlayerStore.getState();
      if (ps.playbackSource === 'offline_blob' || activeCacheUrlRef.current) return;
      clearWaitTimers(false);
      reconnectControllerRef.current?.cancel(true);
      if (ps.currentEntry && (ps.status === 'resolving' || ps.status === 'buffering' || ps.status === 'error')) {
        setStatus('paused', 'offline_unavailable');
      }
    };
    const handleReloadOffline = () => {
      const ps = useMusicPlayerStore.getState();
      if (!ps.currentEntry || safeModeEnabledRef.current) return;
      clearWaitTimers(false);
      reconnectControllerRef.current?.cancel(true);
      localBlobRecoveryGenRef.current = -1;
      setOnlineRecoveryNonce((n) => n + 1);
    };
    const handlePageHide = () => {
      flushPendingListeningEvents();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('imagex:music-reload-offline', handleReloadOffline);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('imagex:music-reload-offline', handleReloadOffline);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  // 1b2. Manual retry trigger from stalled/error banner ("Tentar novamente")
  useEffect(() => {
    if (retryRequestNonce === 0) return;
    const ps = useMusicPlayerStore.getState();
    if (!ps.currentEntry || safeModeEnabled || ps.connectMode === 'remote_controlling' || ps.youtubeEmbedFallback) return;
    if (ps.playbackSource === 'offline_blob' || activeCacheUrlRef.current) {
      const el = getActiveEl();
      if (ps.playbackSource === 'offline_blob' && el?.error) {
        clearWaitTimers(false);
        localBlobRecoveryGenRef.current = -1;
        setOnlineRecoveryNonce((n) => n + 1);
        return;
      }
      if (el) startDeckPlayback(el, ps.generation);
      return;
    }
    getReconnectController().scheduleRetry(ps.generation, 'manual', {
      immediate: true,
      resetAttempts: true,
    });
  }, [retryRequestNonce, safeModeEnabled]);

  // 1c. Coordinate HTTP/1.1 connection headroom with background offline photo album downloads.
  useEffect(() => {
    const isRemoteStream =
      !safeModeEnabled &&
      !localOnly &&
      !offlineModeManual &&
      connectMode !== 'remote_controlling' &&
      playbackSource === 'remote_stream' &&
      !activeCacheUrlRef.current;
    const remoteActive =
      isRemoteStream && (status === 'playing' || status === 'resolving' || status === 'buffering');
    const remoteCritical =
      isRemoteStream && (status === 'resolving' || status === 'buffering' || stalledSince !== null);
    setOfflinePhotoAudioPriority({ remoteActive, remoteCritical });
  }, [status, playbackSource, stalledSince, connectMode, offlineModeManual, localOnly, safeModeEnabled]);

  useEffect(() => {
    return () => {
      setOfflinePhotoAudioPriority({ remoteActive: false, remoteCritical: false });
    };
  }, []);

  // 1d. Cleanup crossfade timer, prefetch, reconnect timers, and preloaded offline blob on unmount
  useEffect(() => {
    return () => {
      cancelCrossfade();
      clearPreloadedNextOffline();
      musicPrefetchCoordinator.cancel();
      reconnectControllerRef.current?.cancel();
      releaseActiveCacheUrl();
      if (bufferingTimerRef.current !== null) window.clearTimeout(bufferingTimerRef.current);
      if (stallTimerRef.current !== null) window.clearTimeout(stallTimerRef.current);
      if (eofGraceTimerRef.current !== null) window.clearTimeout(eofGraceTimerRef.current);
      if (lockscreenTimerRef.current !== null) window.clearTimeout(lockscreenTimerRef.current);
    };
  }, []);

  // 1d. Revoke preloaded next offline blob when next queue entry, offline revision, or Safe Mode changes
  const nextQueueEntry = upcomingEntryForPrefetch;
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
      musicPrefetchCoordinator.reset();
      reconnectControllerRef.current?.cancel();
      isHandingOffRef.current = false;
      isReconnectingReloadRef.current = false;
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
      if (eofGraceTimerRef.current !== null) {
        window.clearTimeout(eofGraceTimerRef.current);
        eofGraceTimerRef.current = null;
      }
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
      releaseActiveCacheUrl();
      if (standbyStateRef.current?.isPlaybackCacheUrl) {
        musicPlaybackCache.releaseUrl(standbyStateRef.current.url);
      } else if (standbyStateRef.current?.isObjectUrl) {
        URL.revokeObjectURL(standbyStateRef.current.url);
      }
      standbyStateRef.current = null;
      musicPlaybackCache.clear();
      promotedEntryIdRef.current = null;
      graphRef.current?.suspend();
      setIosAudioSessionType('auto');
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

  // MediaSession artwork: Synchronous-First RAM LRU + 150ms Grace Window (anti-WebKit Bug 223731)
  // + local IDB/RAM Blob fallback + online single-flight fetch for /api/music/... & https:// imported covers.
  // NEVER sends raw /api/music/... URLs to iOS MediaMetadata.
  useEffect(() => {
    let active = true;
    const clearGraceTimer = () => {
      if (artworkGraceTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(artworkGraceTimerRef.current);
        artworkGraceTimerRef.current = null;
      }
    };

    if (safeModeEnabled || !currentEntry) {
      clearGraceTimer();
      artworkRequestIdRef.current += 1;
      setLockscreenArtMime('image/jpeg');
      setLockscreenArtSrc(null);
      return () => { active = false; };
    }

    const selectedIdbKey = selectedArtwork ? extractIdbCoverKey(selectedArtwork) : null;
    const releasesSnapshot = useMusicStore.getState().releases;
    const localKeys = buildLockscreenLocalKeys(
      currentEntry,
      selectedIdbKey,
      offlineIndex,
      releasesSnapshot,
      selectedArtwork,
    );
    const normalizedEntryArtPath = currentEntry.art?.path
      ? (normalizeMusicCoverUrl(currentEntry.art.path) ?? currentEntry.art.path)
      : null;
    const apiArtworkCandidate =
      selectedArtwork && selectedArtwork.startsWith('/api/music/')
        ? selectedArtwork
        : (!selectedArtwork &&
            !currentEntry.artOwner &&
            !currentEntry.catalogOccurrence &&
            normalizedEntryArtPath &&
            normalizedEntryArtPath.startsWith('/api/music/')
          ? normalizedEntryArtPath
          : null);
    const candidateKeys = Array.from(
      new Set(
        [
          ...localKeys,
          selectedArtwork,
          rawSelectedArtwork,
          ...(apiArtworkCandidate ? buildPersistentCoverLookupUrls(apiArtworkCandidate) : []),
        ].filter((k): k is string => Boolean(k)),
      ),
    );

    if (candidateKeys.length === 0) {
      clearGraceTimer();
      artworkRequestIdRef.current += 1;
      setLockscreenArtMime('image/jpeg');
      setLockscreenArtSrc(null);
      return () => { active = false; };
    }

    // 1. Synchronous RAM LRU hit (0ms -> zero artwork:[] flash on lockscreen)
    const syncHit = getLockscreenArtSync(candidateKeys);
    if (syncHit) {
      clearGraceTimer();
      setLockscreenArtMime(syncHit.mimeType);
      setLockscreenArtSrc(syncHit.dataUrl);
      return () => { active = false; };
    }

    // 2. Miss: open 150ms grace window so fast local IDB reads publish with artwork on first paint.
    const requestId = ++artworkRequestIdRef.current;
    const epoch = getLockscreenArtEpoch();
    const allowOnlineCover = !localOnly && !offlineModeManual && !safeModeEnabled && canAttemptNetwork();
    clearGraceTimer();
    if (typeof window !== 'undefined') {
      artworkGraceTimerRef.current = window.setTimeout(() => {
        artworkGraceTimerRef.current = null;
        if (active && requestId === artworkRequestIdRef.current) {
          setLockscreenArtMime('image/jpeg');
          setLockscreenArtSrc(null);
        }
      }, 150);
    }

    const isStillValid = () => active && requestId === artworkRequestIdRef.current && epoch === getLockscreenArtEpoch();

    const resolveArtwork = async (): Promise<{ result: { dataUrl: string; mimeType: string; normalized: boolean }; primaryKey: string; cacheable: boolean } | null> => {
      // (a) Local IDB keys in priority order (zero network)
      for (const localKey of localKeys) {
        try {
          const stored = await getCoverBlob(localKey);
          if (!isStillValid()) return null;
          if (stored?.blob) {
            const normalized = await normalizeCoverForLockscreen(
              stored.blob,
              stored.mime_type,
              blobToDataUrl,
              { width: stored.width, height: stored.height },
            );
            if (!isStillValid()) return null;
            if (!normalized.dataUrl) continue;
            return { result: normalized, primaryKey: localKey, cacheable: true };
          }
        } catch {
          // Try next local candidate key
        }
      }

      // (b) RAM-cached Blob -> Layer 2 persistent LRU cache -> online single-flight fetch for /api/music/...
      // ALWAYS convert to compact data: URL (never send raw /api/music/... to MediaMetadata).
      if (apiArtworkCandidate) {
        let cachedBlob = getCachedRemoteCoverBlobAny(apiArtworkCandidate);
        if (!cachedBlob) {
          const persistentHit = await lookupPersistentCoverBlob(apiArtworkCandidate);
          if (!isStillValid()) return null;
          if (persistentHit?.blob) {
            cachedBlob = persistentHit.blob;
          }
        }
        if (!cachedBlob && selectedArtwork === apiArtworkCandidate && allowOnlineCover) {
          await resolveSessionCoverUrl(apiArtworkCandidate).catch(() => null);
          if (!isStillValid()) return null;
          cachedBlob = getCachedRemoteCoverBlobAny(apiArtworkCandidate);
          if (!cachedBlob) {
            const persistentAfterFetch = await lookupPersistentCoverBlob(apiArtworkCandidate);
            if (!isStillValid()) return null;
            if (persistentAfterFetch?.blob) {
              cachedBlob = persistentAfterFetch.blob;
            }
          }
        }
        if (cachedBlob) {
          const normalized = await normalizeCoverForLockscreen(
            cachedBlob,
            cachedBlob.type || undefined,
            blobToDataUrl,
          );
          if (!isStillValid() || !normalized.dataUrl) return null;
          return { result: normalized, primaryKey: apiArtworkCandidate, cacheable: true };
        }
      }

      // (c) Direct data: URL already embedded
      if (selectedArtwork && selectedArtwork.startsWith('data:')) {
        const mimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[a-zA-Z0-9=.-]+)*,/i.exec(selectedArtwork);
        const rawMime = (mimeMatch?.[1] || 'image/jpeg').toLowerCase();
        return {
          result: {
            dataUrl: selectedArtwork,
            mimeType: rawMime === 'image/jpg' ? 'image/jpeg' : rawMime,
            normalized: true,
          },
          primaryKey: candidateKeys[0] || selectedArtwork,
          cacheable: true,
        };
      }

      // (d) Imported external HTTPS artwork (e.g. Spotify/Apple CDN) when online
      if (selectedArtwork && selectedArtwork.startsWith('https://') && allowOnlineCover) {
        return {
          result: {
            dataUrl: selectedArtwork,
            mimeType: 'image/jpeg',
            normalized: true,
          },
          primaryKey: selectedArtwork,
          cacheable: false,
        };
      }

      return null;
    };

    void resolveArtwork()
      .then((resolved) => {
        if (!isStillValid()) return;
        clearGraceTimer();
        if (!resolved) {
          setLockscreenArtMime('image/jpeg');
          setLockscreenArtSrc(null);
          return;
        }
        if (resolved.cacheable) {
          setLockscreenArt(resolved.primaryKey, resolved.result, candidateKeys, epoch);
        }
        setLockscreenArtMime(resolved.result.mimeType);
        setLockscreenArtSrc(resolved.result.dataUrl);
      })
      .catch(() => {
        if (active && requestId === artworkRequestIdRef.current) {
          clearGraceTimer();
          setLockscreenArtMime('image/jpeg');
          setLockscreenArtSrc(null);
        }
      });

    return () => {
      active = false;
      clearGraceTimer();
    };
  }, [currentEntry?.entry_id, currentEntry?.recording_id, currentEntry?.release_id, currentReleaseCoverId, selectedArtwork, artworkRevision, offlineIndex, safeModeEnabled, localOnly, offlineModeManual]);

  // Foreground pre-warm of lockscreen artwork for current -> next -> prev tracks
  // so background/lockscreen track switches hit RAM synchronously (0ms).
  useEffect(() => {
    if (typeof window === 'undefined' || connectMode === 'remote_controlling' || safeModeEnabled) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const nextEntry = repeat === 'one' ? currentEntry : (userQueue[0] ?? contextQueue[0] ?? autoplayQueue[0] ?? null);
    const prevEntry = sessionHistory.length > 0 ? sessionHistory[sessionHistory.length - 1] : null;
    const targets = [currentEntry, nextEntry, prevEntry].filter((e): e is MusicQueueEntry => Boolean(e));
    if (targets.length === 0) return;

    let cancelled = false;
    const epoch = getLockscreenArtEpoch();

    const warmEntry = async (entry: MusicQueueEntry): Promise<void> => {
      if (cancelled || epoch !== getLockscreenArtEpoch()) return;
      const releasesSnapshot = useMusicStore.getState().releases;
      const rawEntryArtPath = entry.art?.path ?? entry.album_art?.path ?? null;
      const entryArtPath = rawEntryArtPath
        ? (normalizeMusicCoverUrl(rawEntryArtPath) ?? rawEntryArtPath)
        : null;
      const entrySelectedIdbKey = entry.cover_blob_key
        ? (extractIdbCoverKey(entry.cover_blob_key) ?? entry.cover_blob_key)
        : (entryArtPath ? extractIdbCoverKey(entryArtPath) : null);
      const keys = buildLockscreenLocalKeys(
        entry,
        entrySelectedIdbKey,
        offlineIndex,
        releasesSnapshot,
        entryArtPath,
      );
      const entryOffline = entry.recording_id ? offlineIndex[entry.recording_id] : undefined;
      const entryEdition = entry.kind === 'song'
        ? getQueueCoverEdition(entry, releasesSnapshot, entryOffline)
        : null;
      const rawOwnedArtCandidates = entry.artOwner || entry.catalogOccurrence
        ? selectTrackArtCandidates({ ref: entry.ref, edition: entryEdition }, [{ path: entry.art?.path, owner: entry.artOwner }])
        : (entry.art?.path ? [entry.art.path] : []);
      const ownedArtCandidates = rawOwnedArtCandidates
        .map((p) => normalizeMusicCoverUrl(p) ?? p)
        .filter((p): p is string => Boolean(p));
      const normalizedAlbumArtPath = entry.album_art?.path
        ? (normalizeMusicCoverUrl(entry.album_art.path) ?? entry.album_art.path)
        : null;
      const apiArtworkUrl =
        ownedArtCandidates.find((p) => p.startsWith('/api/music/')) ??
        (normalizedAlbumArtPath && normalizedAlbumArtPath.startsWith('/api/music/')
          ? normalizedAlbumArtPath
          : null);
      const rawApiArtworkUrl = apiArtworkUrl
        ? (rawOwnedArtCandidates.find((p) => (normalizeMusicCoverUrl(p) ?? p) === apiArtworkUrl) ??
          (normalizedAlbumArtPath === apiArtworkUrl ? (entry.album_art?.path ?? null) : null))
        : null;
      const lookupKeys = apiArtworkUrl
        ? Array.from(new Set([...keys, rawApiArtworkUrl, ...buildPersistentCoverLookupUrls(apiArtworkUrl)].filter((k): k is string => Boolean(k))))
        : keys;
      if (lookupKeys.length === 0) return;
      const existing = getLockscreenArtSync(lookupKeys);
      if (existing && existing.normalized) return;
      for (const k of keys) {
        if (cancelled || epoch !== getLockscreenArtEpoch()) return;
        try {
          const stored = await getCoverBlob(k);
          if (stored?.blob) {
            const normalized = await normalizeCoverForLockscreen(
              stored.blob,
              stored.mime_type,
              blobToDataUrl,
              { width: stored.width, height: stored.height },
            );
            if (!normalized.dataUrl) continue;
            if (!cancelled && epoch === getLockscreenArtEpoch()) {
              setLockscreenArt(k, normalized, lookupKeys, epoch);
            }
            return;
          }
        } catch {
          // Try next key
        }
      }

      if (apiArtworkUrl && !cancelled && epoch === getLockscreenArtEpoch()) {
        let cachedBlob = getCachedRemoteCoverBlobAny(apiArtworkUrl);
        if (!cachedBlob && hasPersistentCoverHitAnySync(apiArtworkUrl)) {
          const persistentHit = await lookupPersistentCoverBlob(apiArtworkUrl);
          if (persistentHit?.blob) {
            cachedBlob = persistentHit.blob;
          }
        }
        if (cachedBlob && !cancelled && epoch === getLockscreenArtEpoch()) {
          const normalized = await normalizeCoverForLockscreen(
            cachedBlob,
            cachedBlob.type || undefined,
            blobToDataUrl,
          );
          if (normalized.dataUrl && !cancelled && epoch === getLockscreenArtEpoch()) {
            setLockscreenArt(apiArtworkUrl, normalized, lookupKeys, epoch);
          }
        }
      }
    };

    const runPrewarm = () => {
      const queue = [...targets];
      const workers = Math.min(2, queue.length);
      for (let i = 0; i < workers; i += 1) {
        void (async () => {
          while (queue.length > 0 && !cancelled && epoch === getLockscreenArtEpoch()) {
            const next = queue.shift();
            if (next) await warmEntry(next);
          }
        })();
      }
    };

    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => number; cancelIdleCallback?: (id: number) => void });
    if (typeof ric.requestIdleCallback === 'function') {
      const idleId = ric.requestIdleCallback(runPrewarm);
      return () => {
        cancelled = true;
        ric.cancelIdleCallback?.(idleId);
      };
    }
    const timerId = window.setTimeout(runPrewarm, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [currentEntry?.entry_id, userQueue[0]?.entry_id, contextQueue[0]?.entry_id, autoplayQueue[0]?.entry_id, sessionHistory.length, repeat, connectMode, safeModeEnabled, offlineIndex]);

  function startDeckPlayback(el: HTMLAudioElement, generation: number, retryAbort = true) {
    if (useMusicPlayerStore.getState().youtubeEmbedFallback) return;
    const src = el.getAttribute('src');
    const isCurrent = () => useMusicPlayerStore.getState().generation === generation &&
      el === getActiveEl() && el.getAttribute('src') === src;
    playInFlightGenRef.current = generation;
    el.play()
      .then(() => {
        if (!isCurrent()) return;
        isReconnectingReloadRef.current = false;
        if (playInFlightGenRef.current === generation) {
          playInFlightGenRef.current = null;
        }
        const latest = useMusicPlayerStore.getState();
        if (latest.youtubeEmbedFallback) {
          el.pause();
          return;
        }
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
        isReconnectingReloadRef.current = false;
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
          if (!el.error && el.paused) {
            const offlineErr =
              latest.playbackSource === 'offline_blob'
                ? 'offline_blob_error'
                : (typeof navigator !== 'undefined' && navigator.onLine === false)
                  ? 'stream_network_offline'
                  : 'stream_playback_error';
            setStatus('error', offlineErr);
          }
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
          Boolean(next.youtubeEmbedFallback) ||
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
            (typeof navigator !== 'undefined' && navigator.onLine === false) ||
            hasMatchingOfflineCopy(entry, library)) return;
        if (entry.catalogOccurrence && !matchesOccurrence(entry)) return;
        const cacheKey = getPlaybackCacheKey(entry);
        const cacheHit = cacheKey ? musicPlaybackCache.acquireUrl(cacheKey) : null;
        const url = cacheHit?.url ?? readyRemoteSource(entry);
        if (!url) return;
        const prevCacheUrl = activeCacheUrlRef.current;
        activeCacheUrlRef.current = cacheHit ? cacheHit.url : null;
        if (el.getAttribute('src') === url) {
          try {
            el.currentTime = 0;
          } catch {
            // Ignore InvalidStateError before metadata is ready
          }
        }
        setDeckSrc(deck, url);
        bindDeckMedia(deck, url, next.generation);
        if (prevCacheUrl) {
          musicPlaybackCache.releaseUrl(prevCacheUrl);
        }
      }
      claimAudioFocusForMusic();
      ensureIosPlaybackAudioSession();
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
    getReconnectController().reset(generation);
    isReconnectingReloadRef.current = false;
    refreshedForGenRef.current = -1;
    localBlobRecoveryGenRef.current = -1;
    clampedDurationRef.current = null;
    earlyEndedGenRef.current = -1;
    pendingRecoverySeekRef.current = null;
    preResolvedNextIdRef.current = null;
    audibleSecondsRef.current = 0;
    lastTimeTickRef.current = 0;
    completedEntryRef.current = null;
    lastNetworkProgressAtRef.current = { gen: -1, at: 0 };
    watchdogArmedAtRef.current = 0;

    async function load() {
      if (!currentEntry || safeModeEnabled) {
        cancelCrossfade();
        clearStandby();
        clearPreloadedNextOffline();
        clearAllDeckMedia();
        isHandingOffRef.current = false;
        isReconnectingReloadRef.current = false;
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
        releaseActiveCacheUrl();
        setDeckASrc(null);
        setDeckBSrc(null);
        publishPlaybackTime(0);
        return;
      }

      if (useMusicPlayerStore.getState().youtubeEmbedFallback?.entryId === currentEntry.entry_id) {
        return;
      }

      // If this entry was JUST handed off synchronously in onEnded on the active deck, sync metadata/artwork only!
      if (handedOffEntryIdRef.current === currentEntry.entry_id) {
        handedOffEntryIdRef.current = null;
        const handedOffSource = handedOffPlaybackSourceRef.current;
        const activeId = activeDeckRef.current;
        const activeUrl =
          deckMediaRef.current[activeId].src ??
          getDeckEl(activeId)?.getAttribute('src') ??
          (activeId === 'A' ? deckASrc : deckBSrc);
        bindDeckMedia(activeId, activeUrl, generation);
        const offEntry = currentEntry.recording_id &&
          offlineAudioMatchesQueueSource(currentEntry, useMusicStore.getState().offlineIndex[currentEntry.recording_id])
          ? useMusicStore.getState().offlineIndex[currentEntry.recording_id]
          : undefined;
        setPlaybackMeta({
          playbackSource: handedOffSource,
          activeTelemetry: handedOffSource === 'offline_blob' ? (offEntry?.telemetry ?? null) : null,
          durationSec: currentEntry.duration_ms ? currentEntry.duration_ms / 1000 : null,
        });
        maybeTriggerProactivePrefetch(getDeckEl(activeId), true);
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
      const prevCacheUrl = activeCacheUrlRef.current;
      activeObjectUrlRef.current = null;
      activeCacheUrlRef.current = null;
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
          setStatus('error', isBrowserNetworkOffline() ? 'stream_network_offline' : 'stream_playback_error');
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);
        return;
      }
      if (cancelled || useMusicPlayerStore.getState().generation !== generation) {
        if (resolved?.isPlaybackCacheUrl) musicPlaybackCache.releaseUrl(resolved.url);
        else if (resolved?.isObjectUrl) URL.revokeObjectURL(resolved.url);
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);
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
        if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);
        return;
      }

      offlineSkipCountRef.current = 0;

      if (resolved.isPlaybackCacheUrl) {
        activeCacheUrlRef.current = resolved.url;
      } else if (resolved.isObjectUrl) {
        activeObjectUrlRef.current = resolved.url;
      }

      const activeId = activeDeckRef.current;
      deckMediaRef.current[activeId] = { gen: -1, src: null };
      setDeckSrc(activeId, resolved.url);
      if (playInFlightGenRef.current !== null && playInFlightGenRef.current !== generation) {
        playInFlightGenRef.current = null;
      }
      bindDeckMedia(activeId, resolved.url, generation);
      lastProbedStreamErrorRef.current = null;
      if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
      if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);
      const curState = useMusicPlayerStore.getState();
      if (curState.errorCode !== null) {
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

      if (resolved.isObjectUrl || resolved.isPlaybackCacheUrl) {
        maybeTriggerProactivePrefetch(getDeckEl(activeId), true);
      } else if (
        curState.status === 'resolving' ||
        curState.status === 'playing' ||
        curState.status === 'buffering'
      ) {
        // Arm watchdog even before onWaiting fires (protects iOS background track transitions)
        armStallWatchdog(generation, RESOLVING_WATCHDOG_MS);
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
          if (resolved?.isPlaybackCacheUrl) musicPlaybackCache.releaseUrl(resolved.url);
          else if (resolved?.isObjectUrl) URL.revokeObjectURL(resolved.url);
          return;
        }
        const prevObjUrl = activeObjectUrlRef.current;
        const prevCacheUrl = activeCacheUrlRef.current;
        if (!resolved) {
          activeObjectUrlRef.current = null;
          activeCacheUrlRef.current = null;
          clearDeckMedia(activeDeckRef.current);
          setDeckSrc(activeDeckRef.current, null);
          if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
          if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);
          if (localOnlyRef.current || offlineModeManual) {
            setStatus('paused', 'offline_unavailable');
          }
          return;
        }

        activeObjectUrlRef.current = resolved.isObjectUrl ? resolved.url : null;
        activeCacheUrlRef.current = resolved.isPlaybackCacheUrl ? resolved.url : null;
        const activeId = activeDeckRef.current;
        deckMediaRef.current[activeId] = { gen: -1, src: null };
        setDeckSrc(activeId, resolved.url);
        if (useMusicPlayerStore.getState().generation === snapGen) {
          bindDeckMedia(activeId, resolved.url, snapGen);
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);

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
      const activeSrc = activeId === 'A' ? deckASrcRef.current : deckBSrcRef.current;
      if (ps.currentEntry && ps.errorCode === 'offline_unavailable' && !activeSrc) {
        setOnlineRecoveryNonce((n) => n + 1);
      }
      return;
    }
    clearWaitTimers(false);
    reconnectControllerRef.current?.cancel(true);
    if (!ps.currentEntry || ps.playbackSource !== 'remote_stream') return;
    if (activeCacheUrlRef.current) return;

    cancelCrossfade();
    clearStandby();
    const activeId = activeDeckRef.current;
    clearDeckMedia(activeId);
    releaseActiveCacheUrl();
    const activeEl = getDeckEl(activeId);
    if (activeEl) {
      activeEl.pause();
    }
    setDeckSrc(activeId, null);
    if (hasMatchingOfflineCopy(ps.currentEntry, useMusicStore.getState())) {
      setOnlineRecoveryNonce((n) => n + 1);
      return;
    }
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

    if (!activeSrc || safeModeEnabled || connectMode === 'remote_controlling' || Boolean(youtubeEmbedFallback)) {
      cancelCrossfade();
      if (youtubeEmbedFallback) {
        clearWaitTimers(false);
        reconnectControllerRef.current?.cancel(true);
      }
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
  }, [deckASrc, deckBSrc, loadedDeckGen, status, volume, muted, activePlaybackRate, safeModeEnabled, connectMode, youtubeEmbedFallback, generation, setStatus]);

  // 8. Apply explicit seek requests
  useEffect(() => {
    if (seekRequestSec === null) return;
    if (useMusicPlayerStore.getState().youtubeEmbedFallback) return;
    pendingRecoverySeekRef.current = null;
    if (useMusicPlayerStore.getState().resumePositionSec > 0) {
      useMusicPlayerStore.setState({ resumePositionSec: 0 });
    }
    const el = getActiveEl();
    if (el) {
      try {
        el.currentTime = seekRequestSec;
        publishPlaybackTime(seekRequestSec);
        lastTimeTickRef.current = seekRequestSec;
        if (watchdogSnapshotRef.current) {
          watchdogSnapshotRef.current = {
            gen: watchdogSnapshotRef.current.gen,
            currentTime: seekRequestSec,
            bufferedEnd: watchdogSnapshotRef.current.bufferedEnd,
          };
        }
        continuousPlaySecRef.current = {
          gen: useMusicPlayerStore.getState().generation,
          sec: 0,
        };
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
    onPause: () => {
      mediaSessionPausedAtRef.current = Date.now();
      setPlaying(false);
    },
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

  const getEffectiveTrackDurationSec = (
    el: HTMLAudioElement | null,
    ps: ReturnType<typeof useMusicPlayerStore.getState>,
  ): number => {
    const clamped = clampedDurationRef.current?.gen === ps.generation ? clampedDurationRef.current : null;
    if (clamped && clamped.durationSec > 0) return clamped.durationSec;
    if (el && Number.isFinite(el.duration) && el.duration > 0) return el.duration;
    if (ps.durationSec && ps.durationSec > 0) return ps.durationSec;
    if (ps.currentEntry?.duration_ms && ps.currentEntry.duration_ms > 0) {
      return ps.currentEntry.duration_ms / 1000;
    }
    return 0;
  };

  const markNetworkProgress = (gen: number) => {
    lastNetworkProgressAtRef.current = { gen, at: Date.now() };
  };

  const clearWaitTimers = (preserveStalledBanner = false) => {
    if (bufferingTimerRef.current !== null) {
      window.clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    watchdogSnapshotRef.current = null;
    watchdogArmedAtRef.current = 0;
    if (eofGraceTimerRef.current !== null) {
      window.clearTimeout(eofGraceTimerRef.current);
      eofGraceTimerRef.current = null;
    }
    if (!preserveStalledBanner) {
      setStalledSince(null);
    }
  };

  const completeTrackAtEof = (deckId: DeckId, expectedGen: number) => {
    const ps = useMusicPlayerStore.getState();
    const el = getDeckEl(deckId);
    if (!el || ps.generation !== expectedGen || earlyEndedGenRef.current === expectedGen) return;
    if (ps.status === 'paused' || ps.status === 'idle' || ps.status === 'ended') return;
    clearWaitTimers();
    reconnectControllerRef.current?.cancel();
    if (ps.repeat === 'one' && ps.sleepTimerMode !== 'end_of_item') {
      const now = Date.now();
      if (now - lastRepeatOneResetAtRef.current < 400) return;
      lastRepeatOneResetAtRef.current = now;
      audibleSecondsRef.current = 0;
      lastTimeTickRef.current = 0;
      completedEntryRef.current = null;
      try {
        el.currentTime = 0;
        publishPlaybackTime(0);
      } catch {
        // Ignore seek error
      }
      startDeckPlayback(el, expectedGen);
      return;
    }
    earlyEndedGenRef.current = expectedGen;
    if (!el.paused) {
      el.pause();
    }
    handleDeckEnded(deckId);
  };
  completeTrackAtEofRef.current = completeTrackAtEof;

  const scheduleEofCompletion = (deckId: DeckId, expectedGen: number, delayMs = 350) => {
    if (eofGraceTimerRef.current !== null || earlyEndedGenRef.current === expectedGen) return;
    eofGraceTimerRef.current = window.setTimeout(() => {
      eofGraceTimerRef.current = null;
      const latest = useMusicPlayerStore.getState();
      const el = getDeckEl(deckId);
      if (
        !el ||
        latest.generation !== expectedGen ||
        earlyEndedGenRef.current === expectedGen ||
        latest.status === 'paused' ||
        latest.status === 'idle' ||
        latest.status === 'ended'
      ) {
        return;
      }
      const dur = getEffectiveTrackDurationSec(el, latest);
      if (el.ended || isNearTrackEnd(el.currentTime, dur, 1.0)) {
        completeTrackAtEof(deckId, expectedGen);
      }
    }, delayMs);
  };

  const armStallWatchdog = (waitGen: number, timeoutMs = STALL_WATCHDOG_MS, preserveArmedAt = false) => {
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (!preserveArmedAt || watchdogArmedAtRef.current === 0) {
      watchdogArmedAtRef.current = Date.now();
    }
    const snapEl = getDeckEl(activeDeckRef.current);
    watchdogSnapshotRef.current = {
      gen: waitGen,
      currentTime: snapEl && Number.isFinite(snapEl.currentTime) ? snapEl.currentTime : 0,
      bufferedEnd: snapEl ? readMaxBufferedEndSec(snapEl) : 0,
    };
    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = null;
      const snap = watchdogSnapshotRef.current;
      watchdogSnapshotRef.current = null;
      const latest = useMusicPlayerStore.getState();
      if (
        latest.generation !== waitGen ||
        loadedDeckGenRef.current !== waitGen ||
        (latest.status !== 'resolving' && latest.status !== 'playing' && latest.status !== 'buffering')
      ) {
        return;
      }
      const activeId = activeDeckRef.current;
      const activeEl = getDeckEl(activeId);
      const dur = getEffectiveTrackDurationSec(activeEl, latest);
      // If the playhead is already at EOF (both remote streams and cached/offline blobs),
      // advance cleanly instead of hanging in 'buffering' or reconnecting to EOF.
      if (activeEl && (activeEl.ended || isNearTrackEnd(activeEl.currentTime, dur, 1.25))) {
        completeTrackAtEof(activeId, waitGen);
        return;
      }
      // iOS CoreMedia fires `stalled` when its sliding-window buffer pauses downloads even
      // while audio is playing cleanly. Never tear down a healthy advancing stream.
      if (
        activeEl &&
        !activeEl.paused &&
        activeEl.readyState >= 3 &&
        ((snap && snap.gen === waitGen && activeEl.currentTime > snap.currentTime + 0.25) ||
          readBufferedAheadSec(activeEl) >= 3)
      ) {
        if (latest.status === 'buffering') {
          setStatus('playing', null);
        }
        setStalledSince(null);
        return;
      }
      if (
        latest.playbackSource === 'offline_blob' ||
        activeCacheUrlRef.current ||
        localOnlyRef.current ||
        useMusicPreferencesStore.getState().offlineModeManual ||
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current) ||
        latest.connectMode === 'remote_controlling'
      ) {
        return;
      }
      // Never abort a slow but healthy initial load or Range fetch (e.g. iOS CoreMedia over
      // Tailscale/4G) while bytes are still arriving. Cap total grace extension at 30s.
      const nowMs = Date.now();
      const armedElapsedMs = watchdogArmedAtRef.current > 0 ? nowMs - watchdogArmedAtRef.current : 0;
      const recentProgressMs =
        lastNetworkProgressAtRef.current.gen === waitGen && lastNetworkProgressAtRef.current.at > 0
          ? nowMs - lastNetworkProgressAtRef.current.at
          : Infinity;
      const currentBufferedEnd = activeEl ? readMaxBufferedEndSec(activeEl) : 0;
      const bufferAdvanced = Boolean(
        snap && snap.gen === waitGen && currentBufferedEnd > snap.bufferedEnd + 0.05,
      );
      if (armedElapsedMs < 30_000 && (bufferAdvanced || recentProgressMs < 8_000)) {
        armStallWatchdog(waitGen, 8_000, true);
        return;
      }
      if (!latest.stalledSince) {
        setStalledSince(Date.now());
      }
      const rc = getReconnectController();
      rc.scheduleRetry(waitGen, 'stall', { immediate: rc.attempt === 0 });
    }, timeoutMs);
  };

  executeRemoteReconnectRef.current = async ({ generation: snapGen, attempt, reason }) => {
    const ps = useMusicPlayerStore.getState();
    const entry = ps.currentEntry;
    const activeId = activeDeckRef.current;
    const el = getDeckEl(activeId);
    if (
      !entry ||
      !el ||
      ps.generation !== snapGen ||
      ps.status === 'paused' ||
      ps.status === 'idle' ||
      ps.status === 'ended' ||
      ps.connectMode === 'remote_controlling' ||
      ps.progressiveContext?.waiting ||
      ps.playbackSource === 'offline_blob' ||
      activeCacheUrlRef.current ||
      localOnlyRef.current ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      isBrowserNetworkOffline() ||
      selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current)
    ) {
      return true;
    }

    const effectiveDur = getEffectiveTrackDurationSec(el, ps);
    if (el.ended || isNearTrackEnd(el.currentTime, effectiveDur, 1.25)) {
      completeTrackAtEof(activeId, snapGen);
      return true;
    }

    const rawSavedTime = Number.isFinite(el.currentTime) && el.currentTime > 1 ? el.currentTime : 0;
    const savedTime =
      effectiveDur > 2 ? Math.min(rawSavedTime, Math.max(0, effectiveDur - 1.5)) : rawSavedTime;

    const abortCtrl = new AbortController();
    const abortTimeout = window.setTimeout(() => abortCtrl.abort(), 10_000);
    let freshPath: string | null = null;
    try {
      if (entry.catalogOccurrence) {
        if (!matchesOccurrence(entry)) return false;
        freshPath = await verifiedStreamUrl(entry.catalogOccurrence, true, abortCtrl.signal).catch(() => null);
      } else if (entry.ref && entry.ref.provider !== 'device') {
        const refreshed = await silentRefreshRemoteStream(
          entry,
          snapGen,
          () => useMusicPlayerStore.getState().generation,
          0,
        );
        if (refreshed?.stream_path) {
          freshPath = refreshed.stream_path;
        } else {
          const fallbackCandidate = readyRemoteSource(entry);
          if (fallbackCandidate) {
            const probe = await probeStreamStatus(fallbackCandidate, abortCtrl.signal);
            if (useMusicPlayerStore.getState().generation !== snapGen) return true;
            if (isStrictBotCheckProbe(probe)) {
              const activated = useMusicPlayerStore.getState().activateYouTubeEmbedFallback({
                entryId: entry.entry_id,
                httpStatus: probe!.httpStatus,
                streamError: probe!.streamError,
              });
              if (activated) {
                clearWaitTimers(false);
                reconnectControllerRef.current?.cancel(true);
                return true;
              }
            }
            const probedErr = probe?.errorCode ?? null;
            if (probedErr) {
              lastProbedStreamErrorRef.current = probedErr;
            }
            if (probedErr && NON_RETRYABLE_STREAM_ERRORS.has(probedErr)) {
              clearWaitTimers(false);
              reconnectControllerRef.current?.cancel(true);
              setStatus('error', probedErr);
              return true;
            }
            freshPath = fallbackCandidate;
          }
        }
      } else {
        freshPath = readyRemoteSource(entry);
      }
    } finally {
      window.clearTimeout(abortTimeout);
    }

    if (!freshPath) return false;

    const latest = useMusicPlayerStore.getState();
    if (
      latest.generation !== snapGen ||
      latest.status === 'paused' ||
      latest.status === 'idle' ||
      latest.status === 'ended' ||
      latest.connectMode === 'remote_controlling' ||
      latest.progressiveContext?.waiting ||
      latest.playbackSource === 'offline_blob' ||
      activeCacheUrlRef.current ||
      localOnlyRef.current ||
      useMusicPreferencesStore.getState().offlineModeManual ||
      isBrowserNetworkOffline() ||
      selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current)
    ) {
      return true;
    }

    const activeEl = getDeckEl(activeDeckRef.current);
    if (!activeEl) return false;

    // Reuse the server's 30-min cached stream URL on the first automatic reconnect attempt
    // (stream_proxy already refreshes 403/410 in memory); only force yt-dlp re-extraction on
    // subsequent attempts or explicit manual retries to avoid worsening YouTube 429 rate limits.
    const forceRefresh = reason === 'manual' || attempt >= 2;
    const refreshedUrl = appendCacheBustParam(freshPath, attempt, Date.now(), forceRefresh, reason === 'manual');
    clearWaitTimers(reason !== 'manual');
    releaseActiveCacheUrl();
    if (savedTime > 1) {
      pendingRecoverySeekRef.current = { generation: snapGen, timeSec: savedTime };
    }
    // Guard synthetic `pause` emitted by `el.src = ...` / `el.load()` so `onPause` cannot
    // cancel reconnect or flip store status to `paused` mid-recovery.
    isReconnectingReloadRef.current = true;
    deckMediaRef.current[activeDeckRef.current] = { gen: -1, src: null };
    playInFlightGenRef.current = null;
    lastNetworkProgressAtRef.current = { gen: -1, at: 0 };
    if (latest.status === 'playing' || latest.status === 'buffering' || latest.status === 'error') {
      setStatus('resolving', null);
    }
    setDeckSrc(activeDeckRef.current, refreshedUrl);
    activeEl.load();
    bindDeckMedia(activeDeckRef.current, refreshedUrl, snapGen);
    claimAudioFocusForMusic();
    ensureIosPlaybackAudioSession();
    void ensureAudioGraphIfNeeded()?.resumeIfSuspended();
    applyVolumeAndMaster();
    startDeckPlayback(activeEl, snapGen);
    armStallWatchdog(snapGen, RESOLVING_WATCHDOG_MS);
    return true;
  };

  const preloadNextOnStandby = async (nextEntry: MusicQueueEntry) => {
    if (standbyStateRef.current?.entryId === nextEntry.entry_id) return;
    const snapGen = useMusicPlayerStore.getState().generation;
    const resolved = await resolveEntryAudioSource(nextEntry).catch(() => null);
    if (!resolved) return;
    const latestPlayer = useMusicPlayerStore.getState();
    const latestNext = getUpcomingQueueEntry({
      currentEntry: latestPlayer.currentEntry,
      userQueue: latestPlayer.userQueue,
      contextQueue: latestPlayer.contextQueue,
      autoplayQueue: latestPlayer.autoplayQueue,
      sessionHistory: latestPlayer.sessionHistory,
      repeat: latestPlayer.repeat,
      sleepTimerMode: latestPlayer.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });
    const locked = selectIsMusicLockedForAudio(useContentSafetyStore.getState(), localOnlyRef.current);
    if (locked || latestPlayer.generation !== snapGen || latestNext?.entry_id !== nextEntry.entry_id) {
      if (resolved.isPlaybackCacheUrl) musicPlaybackCache.releaseUrl(resolved.url);
      else if (resolved.isObjectUrl) URL.revokeObjectURL(resolved.url);
      return;
    }

    const standbyId = getStandbyDeckId();
    const prev = standbyStateRef.current;
    if (prev?.isPlaybackCacheUrl) musicPlaybackCache.releaseUrl(prev.url);
    else if (prev?.isObjectUrl) URL.revokeObjectURL(prev.url);

    standbyStateRef.current = {
      entryId: nextEntry.entry_id,
      url: resolved.url,
      isObjectUrl: resolved.isObjectUrl,
      isPlaybackCacheUrl: resolved.isPlaybackCacheUrl,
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
    const oldCacheUrl = activeCacheUrlRef.current;
    activeObjectUrlRef.current = standby?.isObjectUrl ? standby.url : null;
    activeCacheUrlRef.current = standby?.isPlaybackCacheUrl ? standby.url : null;
    standbyStateRef.current = null;
    setDeckSrc(oldDeckId, null);
    if (oldObjUrl) URL.revokeObjectURL(oldObjUrl);
    if (oldCacheUrl) musicPlaybackCache.releaseUrl(oldCacheUrl);

    activeDeckRef.current = newDeckId;
    clearWaitTimers();
    const promotedEl = getDeckEl(newDeckId);
    publishPlaybackBuffered(promotedEl ? readBufferedEndSec(promotedEl) : 0);

    const promotedSource = standby?.playbackSource ?? (standby?.isObjectUrl ? 'offline_blob' : 'remote_stream');
    const promotedOffEntry = nextEntry.recording_id &&
      offlineAudioMatchesQueueSource(nextEntry, useMusicStore.getState().offlineIndex[nextEntry.recording_id])
      ? useMusicStore.getState().offlineIndex[nextEntry.recording_id]
      : undefined;
    setPlaybackMeta({
      playbackSource: promotedSource,
      activeTelemetry: promotedSource === 'offline_blob' ? (promotedOffEntry?.telemetry ?? null) : null,
    });

    const graph = graphRef.current;
    if (graph?.isInitialized()) {
      graph.setDeckGains(newDeckId === 'A' ? 1 : 0, newDeckId === 'B' ? 1 : 0, 0);
    } else {
      applyVolumeAndMaster();
    }

    const advanced = nextTrack(true);
    promotedEntryIdRef.current = advanced?.entry_id ?? nextEntry.entry_id;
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
        const shouldMute = Boolean(muted) || sleepFadeMultiplierRef.current <= 0;
        const base = (muted ? 0 : volume) * sleepFadeMultiplierRef.current;
        outEl.muted = shouldMute;
        inEl.muted = shouldMute;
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
      isBrowserNetworkOffline() ||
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
            isReconnectingReloadRef.current = true;
            playInFlightGenRef.current = snapGen;
            deckMediaRef.current[deckId] = { gen: -1, src: null };
            setDeckSrc(deckId, newUrl);
            bindDeckMedia(deckId, newUrl, snapGen);
            if (prevObjUrl && prevObjUrl !== newUrl) {
              URL.revokeObjectURL(prevObjUrl);
            }
            const latestEl = getDeckEl(deckId);
            if (
              latestEl &&
              !safeModeEnabledRef.current &&
              useMusicPlayerStore.getState().connectMode !== 'remote_controlling'
            ) {
              latestEl.play()
                .then(() => {
                  isReconnectingReloadRef.current = false;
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
                  isReconnectingReloadRef.current = false;
                  if (playInFlightGenRef.current === snapGen) {
                    playInFlightGenRef.current = null;
                  }
                  const errName =
                    err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
                  if (errName === 'AbortError') return;
                  if (useMusicPlayerStore.getState().generation === snapGen) {
                    setStatus('error', 'offline_blob_error');
                  }
                });
            }
            return;
          }
        }
      }
      if (useMusicPlayerStore.getState().generation === snapGen) {
        setStatus('error', 'offline_blob_error');
      }
      return;
    }

    // Bounded auto-reconnect with exponential backoff on remote stream error (Plan 3 §4.2)
    if (!isOfflineContext && activeCacheUrlRef.current) {
      const cacheKey = getPlaybackCacheKey(entry);
      if (cacheKey) musicPlaybackCache.delete(cacheKey);
      releaseActiveCacheUrl();
    }
    if (!isOfflineContext && !activeCacheUrlRef.current) {
      if (entry.catalogOccurrence && !matchesOccurrence(entry)) {
        setStatus('error', 'stream_playback_error');
        return;
      }
      const probedSrc = el.getAttribute('src') || '';
      if (isMusicApiUrl(probedSrc)) {
        const probe = await probeStreamStatus(probedSrc);
        if (useMusicPlayerStore.getState().generation !== snapGen) return;
        if (isStrictBotCheckProbe(probe)) {
          const activated = useMusicPlayerStore.getState().activateYouTubeEmbedFallback({
            entryId: entry.entry_id,
            httpStatus: probe!.httpStatus,
            streamError: probe!.streamError,
          });
          if (activated) {
            clearWaitTimers(false);
            reconnectControllerRef.current?.cancel(true);
            return;
          }
        }
        const probedErr = probe?.errorCode ?? null;
        if (probedErr) {
          lastProbedStreamErrorRef.current = probedErr;
        }
        if (probedErr && NON_RETRYABLE_STREAM_ERRORS.has(probedErr)) {
          clearWaitTimers(false);
          reconnectControllerRef.current?.cancel(true);
          setStatus('error', probedErr);
          return;
        }
      }
      if (!ps.stalledSince) {
        setStalledSince(Date.now());
      }
      const rc = getReconnectController();
      const scheduled = rc.scheduleRetry(snapGen, 'error');
      if (scheduled || rc.pendingOrInFlight) {
        return;
      }
    }
    if (useMusicPlayerStore.getState().generation === snapGen) {
      setStatus(
        'error',
        isOfflineContext
          ? 'stream_network_offline'
          : (lastProbedStreamErrorRef.current || 'stream_playback_error'),
      );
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
    const nextEntry = getUpcomingQueueEntry({
      currentEntry: ps.currentEntry,
      userQueue: ps.userQueue,
      contextQueue: ps.contextQueue,
      autoplayQueue: ps.autoplayQueue,
      sessionHistory: ps.sessionHistory,
      repeat: ps.repeat,
      sleepTimerMode: ps.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });
    if (crossfadingEntryIdRef.current) {
      const crossfadeId = crossfadingEntryIdRef.current;
      cancelCrossfade();
      if (nextEntry && standbyStateRef.current?.entryId === crossfadeId) {
        promoteStandbyToActive(nextEntry);
        return;
      }
    }
    clearWaitTimers();
    const curEntry = ps.currentEntry;
    if (curEntry && curEntry.kind === 'song' && completedEntryRef.current !== curEntry.entry_id) {
      completedEntryRef.current = curEntry.entry_id;
      enqueueOrRecordListeningEvent({
        entry: curEntry,
        localEntityId: curEntry.recording_id || curEntry.ref?.id || curEntry.entry_id,
        artistNames: curEntry.artist_display ? curEntry.artist_display.split(/,\s*/) : [],
        kind: 'complete_listen',
        playedMs: Math.round(audibleSecondsRef.current * 1000),
        durationMs: curEntry.duration_ms,
      });
    }
    if (!isDocumentHidden()) {
      flushPendingListeningEvents();
    }

    const prefsNow = useMusicPreferencesStore.getState();
    // Synchronous single-deck offline blob: handoff on the already-unlocked active <audio> element
    if (
      ps.repeat !== 'one' &&
      ps.sleepTimerMode !== 'end_of_item' &&
      nextEntry &&
      recordingMatchesQueueSource(nextEntry, nextEntry.recording_id ? useMusicStore.getState().recordings[nextEntry.recording_id] : undefined) &&
      offlineAudioMatchesQueueSource(nextEntry, nextEntry.recording_id ? useMusicStore.getState().offlineIndex[nextEntry.recording_id] : undefined) &&
      preloadedNextOfflineRef.current?.entryId === nextEntry.entry_id &&
      preloadedNextOfflineRef.current?.offlineRev ===
        (nextEntry.recording_id
          ? (useMusicStore.getState().offlineAudioRevisionByRecording[nextEntry.recording_id] ?? 0)
          : 0)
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
        const prevCacheUrl = activeCacheUrlRef.current;
        activeCacheUrlRef.current = null;
        setDeckElementSrc(activeEl, preloaded.url);
        activeEl.playbackRate =
          nextEntry.kind === 'episode' || nextEntry.kind === 'chapter'
            ? (prefsNow.spokenSpeedByEntity[nextEntry.ref?.id || nextEntry.entry_id] ?? 1)
            : prefsNow.musicPlaybackRate;
        if ('preservesPitch' in activeEl) {
          (activeEl as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
        }
        if (prevObjUrl && prevObjUrl !== preloaded.url) {
          URL.revokeObjectURL(prevObjUrl);
        }
        if (prevCacheUrl) {
          musicPlaybackCache.releaseUrl(prevCacheUrl);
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
        handedOffPlaybackSourceRef.current = 'offline_blob';
        const advanced = nextTrack(true);
        handedOffEntryIdRef.current = advanced?.entry_id ?? nextEntry.entry_id;
        const expectedGen = useMusicPlayerStore.getState().generation;
        bindDeckMedia(activeId, preloaded.url, expectedGen);
        playInFlightGenRef.current = expectedGen;
        ensureIosPlaybackAudioSession();

        activeEl.play()
          .then(() => {
            if (playInFlightGenRef.current === expectedGen) {
              playInFlightGenRef.current = null;
              isHandingOffRef.current = false;
            }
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
              isHandingOffRef.current = false;
            }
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

    // Synchronous single-deck playback-cache handoff (seamless iOS background & desktop transition)
    const upcomingForCacheHandoff = getUpcomingQueueEntry({
      currentEntry: ps.currentEntry,
      userQueue: ps.userQueue,
      contextQueue: ps.contextQueue,
      autoplayQueue: ps.autoplayQueue,
      sessionHistory: ps.sessionHistory,
      repeat: ps.repeat,
      sleepTimerMode: ps.sleepTimerMode,
      autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
    });
    const upcomingCacheKeyForHandoff = getPlaybackCacheKey(upcomingForCacheHandoff);
    if (
      upcomingForCacheHandoff &&
      upcomingCacheKeyForHandoff &&
      !safeModeEnabled &&
      musicPlaybackCache.has(upcomingCacheKeyForHandoff)
    ) {
      const hit = musicPlaybackCache.acquireUrl(upcomingCacheKeyForHandoff);
      const activeId = activeDeckRef.current;
      const activeEl = getDeckEl(activeId);
      if (hit && activeEl) {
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
        const prevCacheUrl = activeCacheUrlRef.current;
        activeObjectUrlRef.current = null;
        activeCacheUrlRef.current = hit.url;

        setDeckElementSrc(activeEl, hit.url);
        activeEl.playbackRate =
          upcomingForCacheHandoff.kind === 'episode' || upcomingForCacheHandoff.kind === 'chapter'
            ? (spokenSpeedByEntity[upcomingForCacheHandoff.ref?.id || upcomingForCacheHandoff.entry_id] ?? 1)
            : musicPlaybackRate;
        if ('preservesPitch' in activeEl) {
          (activeEl as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
        }
        if (prevObjUrl) URL.revokeObjectURL(prevObjUrl);
        if (prevCacheUrl) musicPlaybackCache.releaseUrl(prevCacheUrl);

        setDeckSrc(activeId, hit.url);
        setPlaybackMeta({
          playbackSource: 'remote_stream',
          activeTelemetry: null,
          durationSec: upcomingForCacheHandoff.duration_ms ? upcomingForCacheHandoff.duration_ms / 1000 : null,
        });
        handedOffPlaybackSourceRef.current = 'remote_stream';
        const advanced = nextTrack(true);
        handedOffEntryIdRef.current = advanced?.entry_id ?? upcomingForCacheHandoff.entry_id;
        const expectedGen = useMusicPlayerStore.getState().generation;
        bindDeckMedia(activeId, hit.url, expectedGen);
        playInFlightGenRef.current = expectedGen;
        ensureIosPlaybackAudioSession();

        activeEl.play()
          .then(() => {
            if (playInFlightGenRef.current === expectedGen) {
              playInFlightGenRef.current = null;
              isHandingOffRef.current = false;
            }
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
              isHandingOffRef.current = false;
            }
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
      if (hit) musicPlaybackCache.releaseUrl(hit.url);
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

  const tryApplyPendingSeek = (el: HTMLAudioElement, gen: number): boolean => {
    const recoverySeek = pendingRecoverySeekRef.current;
    if (!recoverySeek) return false;
    if (recoverySeek.generation !== gen || recoverySeek.timeSec <= 0) {
      pendingRecoverySeekRef.current = null;
      return false;
    }
    if (!canSeekElementTo(el, recoverySeek.timeSec, isIosWebKit())) {
      // Wait for iOS CoreMedia to expose `seekable` ranges (onLoadedData/onCanPlay/onDurationChange).
      return false;
    }
    try {
      el.currentTime = recoverySeek.timeSec;
      pendingRecoverySeekRef.current = null;
      publishPlaybackTime(recoverySeek.timeSec);
      lastTimeTickRef.current = recoverySeek.timeSec;
      return true;
    } catch {
      return false;
    }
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
      onLoadedData={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        markNetworkProgress(ps.generation);
        tryApplyPendingSeek(el, ps.generation);
      }}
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
        markNetworkProgress(ps.generation);
        tryApplyPendingSeek(el, ps.generation);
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
        markNetworkProgress(ps.generation);
        syncDeckDurationMeta(el, ps);
        if (pendingRecoverySeekRef.current) {
          tryApplyPendingSeek(el, ps.generation);
          return;
        }
        const latestResumePos = ps.resumePositionSec;
        if (latestResumePos > 0 && el.currentTime < 1) {
          // Promote once to pendingRecoverySeekRef and clear store resumePositionSec so future
          // reloads or seeks to 0:00 never snap back, while iOS retries until `seekable` is ready.
          pendingRecoverySeekRef.current = { generation: ps.generation, timeSec: latestResumePos };
          useMusicPlayerStore.setState({ resumePositionSec: 0 });
          tryApplyPendingSeek(el, ps.generation);
        }
      }}
      onDurationChange={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        markNetworkProgress(ps.generation);
        syncDeckDurationMeta(el, ps);
        tryApplyPendingSeek(el, ps.generation);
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
        isReconnectingReloadRef.current = false;
        if (playInFlightGenRef.current === ps.generation) {
          playInFlightGenRef.current = null;
        }
        clearWaitTimers();
        setStatus('playing', null);
        ensureIosPlaybackAudioSession();
        if (lockscreenTimerRef.current !== null) {
          window.clearTimeout(lockscreenTimerRef.current);
          lockscreenTimerRef.current = null;
        }
        const playingGen = ps.generation;
        if (
          ps.currentEntry &&
          ps.currentEntry.kind !== 'episode' &&
          ps.currentEntry.kind !== 'chapter' &&
          !safeModeEnabledRef.current &&
          ps.connectMode !== 'remote_controlling'
        ) {
          const applyLockscreen = () => {
            const latest = useMusicPlayerStore.getState();
            if (
              latest.generation !== playingGen ||
              safeModeEnabledRef.current ||
              latest.connectMode === 'remote_controlling' ||
              !latest.currentEntry ||
              latest.currentEntry.kind === 'episode' ||
              latest.currentEntry.kind === 'chapter' ||
              (latest.status !== 'playing' && latest.status !== 'buffering')
            ) {
              return;
            }
            enforceMusicLockscreenHandlers({
              onPreviousTrack: () => useMusicPlayerStore.getState().previousTrack(getActiveEl()?.currentTime || 0),
              onNextTrack: () => useMusicPlayerStore.getState().nextTrack(false),
              isPlaying: true,
            });
          };
          applyLockscreen();
          if (isIosWebKit()) {
            lockscreenTimerRef.current = window.setTimeout(() => {
              lockscreenTimerRef.current = null;
              applyLockscreen();
            }, 150);
          }
        }
        maybeTriggerProactivePrefetch(el);
      }}
      onCanPlayThrough={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        maybeTriggerProactivePrefetch(el);
      }}
      onProgress={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        markNetworkProgress(ps.generation);
        publishEffectiveBuffered(el, ps.currentEntry, ps.durationSec);
        maybeTriggerProactivePrefetch(el);
      }}
      onStalled={(e) => {
        if (deckId !== activeDeckRef.current) return;
        const el = e.currentTarget;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, el, ps.generation)) return;
        if (ps.status !== 'resolving' && ps.status !== 'playing' && ps.status !== 'buffering') return;
        const dur = getEffectiveTrackDurationSec(el, ps);
        if (el.ended || isNearTrackEnd(el.currentTime, dur, 1.0)) {
          scheduleEofCompletion(deckId, ps.generation, 350);
          return;
        }
        if (ps.playbackSource === 'offline_blob' || activeCacheUrlRef.current) return;
        // CoreMedia fires `stalled` when its sliding-window buffer pauses network reads even
        // while audio plays smoothly; ignore when actively playing with >= 3s buffered ahead.
        if (!el.paused && el.readyState >= 3 && readBufferedAheadSec(el) >= 3) {
          return;
        }
        if (stallTimerRef.current === null) {
          armStallWatchdog(ps.generation, el.readyState < 2 ? RESOLVING_WATCHDOG_MS : STALL_WATCHDOG_MS);
        }
      }}
      onPause={(e) => {
        if (deckId !== activeDeckRef.current) return;
        if (lockscreenTimerRef.current !== null) {
          window.clearTimeout(lockscreenTimerRef.current);
          lockscreenTimerRef.current = null;
        }
        if (crossfadingEntryIdRef.current) return;
        if (e.currentTarget.ended || isHandingOffRef.current || isReconnectingReloadRef.current) return;
        // WebKit can dispatch the previous resource's queued pause after
        // play() on the replacement has already cleared the paused flag.
        if (!e.currentTarget.paused || e.currentTarget.error) return;
        const ps = useMusicPlayerStore.getState();
        if (!isDeckEventForActiveGeneration(deckId, e.currentTarget, ps.generation)) return;
        if (earlyEndedGenRef.current === ps.generation) return;
        // Ignore synthetic pause events fired by el.src/el.load() while a track is still resolving
        // or while play() is already in flight for this generation.
        if (ps.status === 'resolving' || playInFlightGenRef.current === ps.generation) return;
        // iOS Safari can emit a spurious pause during the app-minimize transition animation.
        // Attempt one bounded resume if it happens within 1500ms of minimizing and was NOT an explicit Lock Screen pause.
        const nowMs = Date.now();
        if (
          isIosWebKit() &&
          document.visibilityState === 'hidden' &&
          nowMs - lastHiddenAtRef.current <= 1500 &&
          nowMs - mediaSessionPausedAtRef.current > 1500 &&
          (ps.status === 'playing' || ps.status === 'buffering') &&
          e.currentTarget.readyState >= 2 &&
          minimizeResumeGenRef.current !== ps.generation &&
          !safeModeEnabledRef.current &&
          ps.connectMode !== 'remote_controlling'
        ) {
          minimizeResumeGenRef.current = ps.generation;
          const resumeEl = e.currentTarget;
          const snapGen = ps.generation;
          resumeEl
            .play()
            .then(() => {
              if (
                useMusicPlayerStore.getState().generation === snapGen &&
                !safeModeEnabledRef.current &&
                Date.now() - mediaSessionPausedAtRef.current > 1500
              ) {
                setStatus('playing', null);
              }
            })
            .catch(() => {
              if (
                useMusicPlayerStore.getState().generation === snapGen &&
                !safeModeEnabledRef.current &&
                resumeEl.paused
              ) {
                setStatus('paused', null);
              }
            });
          return;
        }
        clearWaitTimers();
        reconnectControllerRef.current?.cancel();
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
        const ps = useMusicPlayerStore.getState();
        const waitGen = ps.generation;
        if (!isDeckEventForActiveGeneration(deckId, el, waitGen)) return;
        const dur = getEffectiveTrackDurationSec(el, ps);
        if (el && (el.ended || isNearTrackEnd(el.currentTime, dur, 1.0))) {
          scheduleEofCompletion(deckId, waitGen, 350);
          return;
        }
        if (bufferingTimerRef.current === null) {
          bufferingTimerRef.current = window.setTimeout(() => {
            bufferingTimerRef.current = null;
            const latest = useMusicPlayerStore.getState();
            const latestEl = getDeckEl(deckId);
            const latestDur = getEffectiveTrackDurationSec(latestEl, latest);
            if (latestEl && (latestEl.ended || isNearTrackEnd(latestEl.currentTime, latestDur, 1.0))) {
              completeTrackAtEof(deckId, waitGen);
              return;
            }
            if (latest.generation === waitGen && loadedDeckGenRef.current === waitGen && latest.status === 'playing') {
              setStatus('buffering', null);
            }
          }, BUFFERING_DEBOUNCE_MS);
        }
        if (stallTimerRef.current === null) {
          armStallWatchdog(waitGen, el && el.readyState < 2 ? RESOLVING_WATCHDOG_MS : STALL_WATCHDOG_MS);
        }
      }}
      onEmptied={() => {
        if (deckId !== activeDeckRef.current) return;
        currentTrackCacheProgressRef.current = { key: '', ratio: 0 };
        publishPlaybackBuffered(0);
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
        publishEffectiveBuffered(el, ps.currentEntry, dur);

        if (el.ended && earlyEndedGenRef.current !== ps.generation) {
          completeTrackAtEof(deckId, ps.generation);
          return;
        }

        // Safety net for iOS WebKit 2x duration bug: if real audio has ended while el.duration is still 2x,
        // advance cleanly right away instead of playing trailing silence.
        if (
          clamped &&
          !el.paused &&
          cur >= clamped.durationSec - 0.15 &&
          earlyEndedGenRef.current !== ps.generation
        ) {
          completeTrackAtEof(deckId, ps.generation);
          return;
        }

        // General iOS Safari / AVFoundation EOF stall guard: if playhead reaches -0:00 without
        // WebKit firing `ended`, give native `ended` 500ms then advance cleanly.
        if (
          !clamped &&
          !el.paused &&
          dur > 5 &&
          cur >= dur - 0.15 &&
          earlyEndedGenRef.current !== ps.generation
        ) {
          scheduleEofCompletion(deckId, ps.generation, 500);
        }

        const dt = cur - lastTimeTickRef.current;
        if (dt > 0 && dt < 2.5 && !el.paused) {
          markNetworkProgress(ps.generation);
          audibleSecondsRef.current += dt;
          if (continuousPlaySecRef.current.gen !== ps.generation) {
            continuousPlaySecRef.current = { gen: ps.generation, sec: 0 };
          }
          continuousPlaySecRef.current.sec += dt;
          if (
            el.readyState >= 3 &&
            (bufferingTimerRef.current !== null || stallTimerRef.current !== null || ps.status === 'buffering' || ps.stalledSince)
          ) {
            clearWaitTimers();
            if (ps.status === 'buffering') {
              setStatus('playing', null);
            }
          }
          if (continuousPlaySecRef.current.sec >= 2.5 && getReconnectController().attempt > 0) {
            getReconnectController().markRecovered(ps.generation);
          }
        }
        lastTimeTickRef.current = cur;

        if (!currentEntry) return;

        maybeTriggerProactivePrefetch(el);

        const nextEntry = getUpcomingQueueEntry({
          currentEntry: ps.currentEntry,
          userQueue: ps.userQueue,
          contextQueue: ps.contextQueue,
          autoplayQueue: ps.autoplayQueue,
          sessionHistory: ps.sessionHistory,
          repeat: ps.repeat,
          sleepTimerMode: ps.sleepTimerMode,
          autoplayEnabled: useMusicPreferencesStore.getState().autoplayEnabled,
        });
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
          !localOnlyRef.current && !offlineModeManual && !isBrowserNetworkOffline() && !safeModeEnabled &&
          repeat !== 'one' && sleepTimerMode !== 'end_of_item' && connectMode !== 'remote_controlling' &&
          nextEntry &&
          (!nextEntry.catalogOccurrence || matchesOccurrence(nextEntry)) &&
          !hasMatchingOfflineCopy(nextEntry, useMusicStore.getState()) &&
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
