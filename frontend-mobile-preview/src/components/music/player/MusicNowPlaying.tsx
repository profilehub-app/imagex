/**
 * Expanded Now Playing View (Phase 8 / U4 — Plan 3 §3.4 & §6).
 *
 * - Desktop: centered dialog (`min(1040px, 100%-48px)`) with live cover (scale 1.0 <-> 0.94)
 *   on the left + 3 tabs (`A SEGUIR · LETRA · RELACIONADOS`) on the right.
 * - Mobile: `100dvh` 2-state sheet:
 *   - State 1: expanded cover + title + `[♡ 44px]` + scrubber + thumb transport (`64px`) +
 *     quick actions bar (swaps EQ slot for `Velocidade (1×)` on spoken episodes/chapters!) +
 *     fixed 3-tab bottom bar (`A SEGUIR · LETRA · RELACIONADOS`).
 *   - State 2: collapsed 64px mini-header liberating 85% height for Queue / Lyrics / Related.
 * - Remote Control safe: routes transport via `musicTransport` and renders remote device metadata
 *   without leaking stale local track state or triggering local audio.
 */

import { MusicActionMenu, MusicActionMenuItem } from '../hub/parts/MusicActionMenu';
import { MusicPlayButton, MusicLikeButton } from '../hub/parts/MusicActionButton';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import { MusicArtistPickerSheet } from '../hub/parts/MusicArtistPickerSheet';
import {
  navigateToMusicArtist,
  parseArtistDisplayFallback,
  resolveEntryArtistCredits,
  type ArtistCreditItem,
} from '../../../services/musicArtistLinks';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  isEdgeBackZone,
  rubberBand,
  shouldYieldToNestedGesture,
} from '../../../services/motionGestures';
import { triggerHaptic } from '../../../services/haptics';
import { registerOverlayBack } from '../../../services/overlayBackStack';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import {
  Car,
  ChevronDown,
  ChevronRight,
  Disc3,
  Film,
  Gauge,
  Laptop2,
  ListPlus,
  Loader2,
  Maximize2,
  PictureInPicture2,
  SlidersHorizontal,
  Smartphone,
  Tablet,
  Timer,
  X,
} from 'lucide-react';
import type { MusicRouteState } from '../../../types/musicHub';
import type { Song } from '../../../types/musicCatalog';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore, withFreshEntryId } from '../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useEffectiveMusicMarket } from '../../../hooks/useMusicRegionProfile';
import { useBrowserOnline } from '../../../hooks/useBrowserOnline';
import { translations } from '../../../i18n/translations';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { getCatalogRadio } from '../../../services/musicCatalogApi';
import { parseProviderExternalIdFromRecordingId } from '../../../services/musicQueueRecording';
import { getStreamVideoUrl } from '../../../services/musicApi';
import { isStrictBotCheckProbe, probeStreamStatus } from '../../../services/musicStreamProbe';
import { MusicTransport } from './MusicTransport';
import { MusicQueue } from './MusicQueue';
import { MusicSleepTimerMenu } from './MusicSleepTimerMenu';
import { MusicLyricsView } from './MusicLyricsView';
import { YoutubeSessionHint } from '../YoutubeSessionHint';
import { dispatchOpenAddToPlaylistForEntry } from './MusicGlobalAddToPlaylistHost';
import { getPlaybackTimeSec, subscribePlaybackTime } from './MusicAudioEngine';
import {
  musicConnectClient,
  type ConnectDeviceInfo,
  type ConnectUiState,
} from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';

export interface MusicNowPlayingProps {
  onNavigate?: (next: MusicRouteState) => void;
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
}

const QUICK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5];

function renderRemoteGlyph(kind: ConnectDeviceInfo['kind'] | undefined, size: number) {
  if (kind === 'mobile') return <Smartphone size={size} className="text-[var(--music-accent-strong)]" />;
  if (kind === 'tablet') return <Tablet size={size} className="text-[var(--music-accent-strong)]" />;
  return <Laptop2 size={size} className="text-[var(--music-accent-strong)]" />;
}

export const MusicNowPlaying: React.FC<MusicNowPlayingProps> = ({
  onNavigate,
  onShowUndoToast,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const disableAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const open = useMusicPlayerStore((s) => s.nowPlayingOpen);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const setDriveModeOpen = useMusicPlayerStore((s) => s.setDriveModeOpen);
  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const contextSource = useMusicPlayerStore((s) => s.contextSource);
  const shuffle = useMusicPlayerStore((s) => s.shuffle);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);
  const playbackMode = useMusicPlayerStore((s) => s.playbackMode);
  const videoError = useMusicPlayerStore((s) => s.videoError);
  const youtubeEmbedFallback = useMusicPlayerStore((s) => s.youtubeEmbedFallback);
  const setPlaybackMode = useMusicPlayerStore((s) => s.setPlaybackMode);
  const failVideoMode = useMusicPlayerStore((s) => s.failVideoMode);
  const activateYouTubeEmbedFallback = useMusicPlayerStore((s) => s.activateYouTubeEmbedFallback);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const spokenSpeedByEntity = useMusicPreferencesStore((s) => s.spokenSpeedByEntity);
  const setSpokenSpeed = useMusicPreferencesStore((s) => s.setSpokenSpeed);

  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [remoteNowMs, setRemoteNowMs] = useState(() => Date.now());
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const [activeTab, setActiveTab] = useState<'queue' | 'lyrics' | 'related'>('queue');
  const [mobileState2, setMobileState2] = useState(false);
  const [sleepMenuOpen, setSleepMenuOpen] = useState(false);
  const [pickerArtists, setPickerArtists] = useState<ArtistCreditItem[] | null>(null);
  const [relatedSongs, setRelatedSongs] = useState<Song[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [sheetEngaged, setSheetEngaged] = useState(open);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const coverTrackRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoErrorProbeAbortRef = useRef<AbortController | null>(null);
  const yOffsetRef = useRef<number | null>(null);
  const pendingVelocityRef = useRef<number | undefined>(undefined);
  const mobileState2Ref = useRef(mobileState2);
  mobileState2Ref.current = mobileState2;
  const sleepMenuOpenRef = useRef(sleepMenuOpen);
  sleepMenuOpenRef.current = sleepMenuOpen;
  const openRef = useRef(open);
  openRef.current = open;
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const isOnline = useBrowserOnline();
  const effectiveMarket = useEffectiveMusicMarket(language);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const playEntries = useMusicPlayerStore((s) => s.playEntries);
  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const setRepeat = useMusicPlayerStore((s) => s.setRepeat);
  const addToUserQueue = useMusicPlayerStore((s) => s.addToUserQueue);

  const isRemote = connectMode === 'remote_controlling' && Boolean(remoteDeviceId);
  const hasTrack = Boolean(currentEntry || isRemote);
  const controlledDevice = isRemote ? getRemoteControlledDevice(connectUi, remoteDeviceId) : null;
  const isYoutubeFallbackActive = Boolean(
    !isRemote &&
      !offlineModeManual &&
      !safeModeLocked &&
      youtubeEmbedFallback &&
      youtubeEmbedFallback.reason === 'stream_bot_check' &&
      currentEntry &&
      youtubeEmbedFallback.entryId === currentEntry.entry_id,
  );
  const effectiveVideoId =
    !isRemote && !offlineModeManual && currentEntry?.kind === 'song'
      ? (isYoutubeFallbackActive
          ? youtubeEmbedFallback!.videoId
          : currentEntry.video_id ||
            (currentEntry.media_kind === 'music_video' &&
            currentEntry.ref?.provider === 'youtube_music' &&
            /^[A-Za-z0-9_-]{11}$/.test(currentEntry.ref.id)
              ? currentEntry.ref.id
              : null))
      : null;
  const hasVideo = Boolean(effectiveVideoId);
  const showVideoStage = hasVideo && (playbackMode === 'video' || isYoutubeFallbackActive) && open && !safeModeLocked;
  const showNativeVideoStage = showVideoStage && !isYoutubeFallbackActive;
  const videoSrc = !isYoutubeFallbackActive && effectiveVideoId ? getStreamVideoUrl(effectiveVideoId, 'visual') : null;
  const videoDurationDeltaSec =
    hasVideo &&
    !isYoutubeFallbackActive &&
    typeof currentEntry?.video_duration_ms === 'number' &&
    typeof currentEntry?.duration_ms === 'number'
      ? Math.round(Math.abs(currentEntry.video_duration_ms - currentEntry.duration_ms) / 1000)
      : 0;
  const hasVideoDurationMismatch = videoDurationDeltaSec > 5;
  const musicPlaybackRate = useMusicPreferencesStore((s) => s.musicPlaybackRate);

  useEffect(() => {
    if (!hasVideo && playbackMode === 'video' && !isYoutubeFallbackActive) {
      setPlaybackMode('music');
    }
  }, [hasVideo, playbackMode, isYoutubeFallbackActive, setPlaybackMode]);

  // Abort any in-flight <video> error probe on track/mode change or unmount
  useEffect(() => {
    return () => {
      videoErrorProbeAbortRef.current?.abort();
      videoErrorProbeAbortRef.current = null;
    };
  }, [currentEntry?.entry_id, playbackMode]);

  // Keep muted H.264 <video> synced to the continuous <audio> master (zero audio cut,
  // preserves EQ/Loudness/Sleep Timer/iOS lockscreen). Pauses video immediately when hidden.
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !showNativeVideoStage) return;

    const shouldPlay = status === 'playing' && (typeof document === 'undefined' || document.visibilityState === 'visible');
    const syncToAudio = (force = false) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        if (!vid.paused) vid.pause();
        return;
      }
      const targetSec = getPlaybackTimeSec();
      if (
        vid.readyState >= 1 &&
        Number.isFinite(targetSec) &&
        (force || Math.abs((vid.currentTime || 0) - targetSec) > 0.28)
      ) {
        try {
          vid.currentTime = Math.max(0, Math.min(targetSec, Number.isFinite(vid.duration) ? vid.duration : targetSec));
        } catch {
          // Ignore seek errors before metadata finishes
        }
      }
      if (vid.playbackRate !== musicPlaybackRate) {
        vid.playbackRate = musicPlaybackRate;
      }
      if (shouldPlay && vid.paused) {
        void vid.play().catch(() => undefined);
      } else if (!shouldPlay && !vid.paused) {
        vid.pause();
      }
    };

    syncToAudio(true);
    const unsub = subscribePlaybackTime(() => syncToAudio(false));
    const onVisibility = () => syncToAudio(true);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsub();
      document.removeEventListener('visibilitychange', onVisibility);
      if (!vid.paused) vid.pause();
    };
  }, [showNativeVideoStage, status, videoSrc, musicPlaybackRate]);

  const handleRequestPip = async () => {
    const vid = videoRef.current as (HTMLVideoElement & {
      webkitSetPresentationMode?: (mode: string) => void;
    }) | null;
    if (!vid) return;
    try {
      if (document.pictureInPictureElement === vid) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled && vid.requestPictureInPicture) {
        await vid.requestPictureInPicture();
      } else if (vid.webkitSetPresentationMode) {
        vid.webkitSetPresentationMode('picture-in-picture');
      }
    } catch {
      // Browser declined PiP
    }
  };

  const handleRequestFullscreen = async () => {
    const vid = videoRef.current as (HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    }) | null;
    if (!vid) return;
    try {
      if (document.fullscreenElement === vid) {
        await document.exitFullscreen();
      } else if (vid.requestFullscreen) {
        await vid.requestFullscreen();
      } else if (vid.webkitEnterFullscreen) {
        vid.webkitEnterFullscreen();
      }
    } catch {
      // Browser declined fullscreen
    }
  };

  const resolvedRadioTarget = useMemo(() => {
    if (isRemote || currentEntry?.kind !== 'song') return null;
    if (currentEntry.ref?.provider === 'youtube_music' && currentEntry.ref.id) {
      return { provider: 'youtube_music' as const, id: currentEntry.ref.id };
    }
    const parsedFromRecordingId = parseProviderExternalIdFromRecordingId(currentEntry.recording_id);
    if (parsedFromRecordingId?.provider === 'youtube_music') {
      return { provider: 'youtube_music' as const, id: parsedFromRecordingId.external_id };
    }
    const parsedFromRefId = parseProviderExternalIdFromRecordingId(currentEntry.ref?.id);
    if (parsedFromRefId?.provider === 'youtube_music') {
      return { provider: 'youtube_music' as const, id: parsedFromRefId.external_id };
    }
    const rec = currentEntry.recording_id ? recordings[currentEntry.recording_id] : undefined;
    if (rec?.source_ref?.provider === 'youtube_music' && rec.source_ref.external_id) {
      return { provider: 'youtube_music' as const, id: rec.source_ref.external_id };
    }
    return null;
  }, [isRemote, currentEntry, recordings]);
  const radioSongId = resolvedRadioTarget?.id ?? null;
  const activeContextRelatedSeed =
    contextSource?.kind === 'radio' && contextSource.id.startsWith('related:')
      ? contextSource.id.slice('related:'.length) || null
      : null;
  const [activeRelatedSeedId, setActiveRelatedSeedId] = useState<string | null>(() => activeContextRelatedSeed);
  const [activeRelatedSeedTitle, setActiveRelatedSeedTitle] = useState<string>('');
  const fetchedRelatedSeedRef = useRef<string | null>(null);
  const lastRelatedTapAtRef = useRef<number>(0);
  const activeRelatedProvider = resolvedRadioTarget?.provider || 'youtube_music';
  const activeRelatedSeedRecordingId = activeRelatedSeedId
    ? `rec:${activeRelatedProvider}:${activeRelatedSeedId}`
    : null;
  const isThisRelatedActive = Boolean(
    activeRelatedSeedId && activeContextRelatedSeed === activeRelatedSeedId,
  );
  const isOfflineRelated = offlineModeManual || !isOnline;

  useEffect(() => {
    if (activeContextRelatedSeed && activeContextRelatedSeed !== activeRelatedSeedId) {
      setActiveRelatedSeedId(activeContextRelatedSeed);
    }
  }, [activeContextRelatedSeed, activeRelatedSeedId]);

  useEffect(() => musicConnectClient.subscribe(setConnectUi), []);

  useEffect(() => {
    if (!open || !isRemote || !controlledDevice?.is_playing) return;
    setRemoteNowMs(Date.now());
    const id = window.setInterval(() => setRemoteNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [open, isRemote, controlledDevice?.is_playing, controlledDevice?.received_at_ms]);

  useEffect(() => {
    const targetSeedId = activeContextRelatedSeed ?? radioSongId;
    // Rule 1: ineligible track or remote mode -> clear stale related list
    if (!targetSeedId || isRemote) {
      setRelatedSongs([]);
      setRelatedLoading(false);
      setActiveRelatedSeedId(null);
      fetchedRelatedSeedRef.current = null;
      return;
    }
    // Rule 2: tab closed -> keep cached relatedSongs
    if (!open || activeTab !== 'related') return;
    // Rule 3: already playing this related seed and list already fetched -> keep frozen
    if (activeContextRelatedSeed === targetSeedId && fetchedRelatedSeedRef.current === targetSeedId) return;
    // Rule 4: offline -> preserve already fetched list for same seed so offlineIndex filters reactively
    if (isOfflineRelated) {
      if (fetchedRelatedSeedRef.current !== targetSeedId) {
        setRelatedSongs([]);
        setRelatedLoading(false);
        fetchedRelatedSeedRef.current = null;
        setActiveRelatedSeedId(targetSeedId);
      }
      return;
    }
    // Rule 5: online and seed not yet fetched -> fetch catalog radio
    if (fetchedRelatedSeedRef.current === targetSeedId) return;
    const ctrl = new AbortController();
    setActiveRelatedSeedId(targetSeedId);
    if (!activeContextRelatedSeed) {
      setActiveRelatedSeedTitle(currentEntry?.title || '');
    }
    setRelatedLoading(true);
    void getCatalogRadio('youtube_music', targetSeedId, {
      locale: language,
      market: effectiveMarket,
      limit: 15,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setRelatedSongs(res.data.items || []);
          fetchedRelatedSeedRef.current = targetSeedId;
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setRelatedSongs([]);
          fetchedRelatedSeedRef.current = null;
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setRelatedLoading(false);
      });
    return () => ctrl.abort();
  }, [
    open,
    isRemote,
    activeTab,
    radioSongId,
    activeContextRelatedSeed,
    isOfflineRelated,
    currentEntry?.title,
    language,
    effectiveMarket,
  ]);

  const songToEntry = (s: Song) =>
    withFreshEntryId({
      kind: 'song',
      ref: s.ref,
      recording_id: `rec:${s.ref.provider}:${s.ref.id}`,
      release_id: s.album?.id ?? null,
      album_ref: s.album,
      title: s.title,
      version_tag: s.version_tag,
      artist_display: s.artists.map((a) => a.name).join(', '),
      artists: s.artists,
      featuring: s.featuring,
      album_title: null,
      art: s.art ?? null,
      duration_ms: s.duration_ms,
      explicit: s.explicit,
      media_kind: s.media_kind,
      video_id: s.video_id ?? null,
      video_duration_ms: s.video_duration_ms ?? null,
    });

  const playableRelatedEntries = useMemo(() => {
    const seen = new Set<string>();
    const entries: ReturnType<typeof songToEntry>[] = [];
    for (const song of relatedSongs) {
      const entry = songToEntry(song);
      const recId = entry.recording_id;
      if (!recId) continue;
      if (activeRelatedSeedRecordingId && recId === activeRelatedSeedRecordingId) continue;
      if (seen.has(recId)) continue;
      if (isOfflineRelated && !offlineIndex[recId]) continue;
      seen.add(recId);
      entries.push(entry);
    }
    return entries;
  }, [relatedSongs, activeRelatedSeedRecordingId, isOfflineRelated, offlineIndex]);

  useEffect(() => {
    if (!open) return;
    setCurrentTimeSec(getPlaybackTimeSec());
    return subscribePlaybackTime(setCurrentTimeSec);
  }, [open]);

  // Reset cached drag offsets immediately on Safe Mode / track teardown so reopening never flashes.
  useEffect(() => {
    if (safeModeLocked || !hasTrack) {
      yOffsetRef.current = null;
      pendingVelocityRef.current = undefined;
      setSheetEngaged(false);
      setPickerArtists(null);
    }
  }, [safeModeLocked, hasTrack]);

  useEffect(() => {
    if (!open) setPickerArtists(null);
  }, [open, currentEntry?.entry_id]);

  // Collapse mobile-only State 2 when resizing into desktop 2-column mode.
  useEffect(() => {
    if (!mobileState2 || typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 640px)');
    const onResize = () => {
      if (mq.matches) setMobileState2(false);
    };
    onResize();
    mq.addEventListener?.('change', onResize);
    return () => mq.removeEventListener?.('change', onResize);
  }, [mobileState2]);

  useEffect(() => {
    if (!open || safeModeLocked || !hasTrack) {
      setMobileState2(false);
      return;
    }
    setSheetEngaged(true);
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !sleepMenuOpenRef.current &&
        !document.querySelector('dialog[open]')
      ) {
        setNowPlayingOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    const unregisterBack = registerOverlayBack(() => {
      if (sleepMenuOpenRef.current || document.querySelector('dialog[open]')) {
        return false;
      }
      if (mobileState2Ref.current) {
        setMobileState2(false);
        return true;
      }
      setNowPlayingOpen(false);
      return true;
    });
    return () => {
      window.removeEventListener('keydown', onKey);
      unregisterBack();
    };
  }, [open, safeModeLocked, hasTrack, setNowPlayingOpen]);

  // Continuous 1:1 vertical open/minimize (coupled with MusicPlayerBar drag)
  // keyed on `[hasTrack, safeModeLocked]` so first swipe-up always works and flick velocity is never dropped.
  useEffect(() => {
    const root = rootRef.current;
    const scrim = scrimRef.current;
    const sheet = sheetRef.current;
    if (!root || !scrim || !sheet || !hasTrack || safeModeLocked) return;

    const getHeight = () => Math.max(320, window.innerHeight || 720);

    const applyY = (y: number) => {
      const h = getHeight();
      const clampedY = Math.max(0, Math.min(h, y));
      yOffsetRef.current = clampedY;
      const progress = 1 - clampedY / h;
      sheet.style.transform = `translate3d(0, ${clampedY.toFixed(2)}px, 0)`;
      scrim.style.opacity = String(Math.max(0, Math.min(1, progress)));
    };

    const initialH = getHeight();
    const startY =
      openRef.current
        ? (yOffsetRef.current !== null && yOffsetRef.current <= initialH ? yOffsetRef.current : initialH)
        : initialH;
    const ySpring = new SpringController(startY, applyY);
    root.inert = !openRef.current;

    if (openRef.current) {
      root.style.visibility = 'visible';
      root.style.pointerEvents = 'auto';
      const vel = pendingVelocityRef.current;
      pendingVelocityRef.current = undefined;
      ySpring.animateTo(0, { velocity: vel, config: SPRING_PRESETS.sheet });
    } else {
      applyY(initialH);
      root.style.visibility = 'hidden';
      root.style.pointerEvents = 'none';
    }

    const onToggleIntent = (ev: Event) => {
      const isOpen = (ev as CustomEvent<{ open: boolean }>).detail?.open;
      const h = getHeight();
      if (isOpen) {
        setSheetEngaged(true);
        root.inert = false;
        root.style.visibility = 'visible';
        root.style.pointerEvents = 'auto';
        const vel = pendingVelocityRef.current;
        pendingVelocityRef.current = undefined;
        ySpring.animateTo(0, { velocity: vel, config: SPRING_PRESETS.sheet });
      } else {
        ySpring.animateTo(h, {
          config: SPRING_PRESETS.sheet,
          onRest: () => {
            if (!openRef.current) {
              root.inert = true;
              root.style.visibility = 'hidden';
              root.style.pointerEvents = 'none';
              yOffsetRef.current = null;
              setSheetEngaged(false);
            }
          },
        });
      }
    };

    const onExternalDrag = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        phase: 'start' | 'move' | 'end' | 'cancel';
        offsetY: number;
        velocityY: number;
      }>).detail;
      if (!detail) return;
      const h = getHeight();
      if (detail.phase === 'start') {
        setSheetEngaged(true);
        root.inert = false;
        root.style.visibility = 'visible';
        root.style.pointerEvents = 'auto';
        ySpring.set(h);
      } else if (detail.phase === 'move') {
        ySpring.set(Math.max(0, h + detail.offsetY));
      } else if (detail.phase === 'end') {
        const currentY = ySpring.getValue();
        const shouldOpen = decideDragCommit({
          distancePx: Math.max(0, h - currentY),
          velocityPxPerMs: Math.max(0, -detail.velocityY),
          distanceThresholdPx: h * 0.2,
          flickDistancePx: 28,
          flickVelocityPxPerMs: 0.42,
        });
        if (shouldOpen) {
          triggerHaptic('confirm');
          pendingVelocityRef.current = detail.velocityY;
          setNowPlayingOpen(true);
          ySpring.animateTo(0, { velocity: detail.velocityY, config: SPRING_PRESETS.sheet });
        } else {
          ySpring.animateTo(h, {
            velocity: detail.velocityY,
            config: SPRING_PRESETS.sheet,
            onRest: () => {
              if (!openRef.current) {
                root.inert = true;
                root.style.visibility = 'hidden';
                root.style.pointerEvents = 'none';
                yOffsetRef.current = null;
                setSheetEngaged(false);
              }
            },
          });
        }
      } else if (detail.phase === 'cancel') {
        ySpring.animateTo(h, {
          config: SPRING_PRESETS.sheet,
          onRest: () => {
            if (!openRef.current) {
              root.inert = true;
              root.style.visibility = 'hidden';
              root.style.pointerEvents = 'none';
              yOffsetRef.current = null;
              setSheetEngaged(false);
            }
          },
        });
      }
    };

    const yVelocity = new VelocityTracker(100, 80);
    let activeTouchId: number | null = null;
    let tStartX = 0;
    let tStartY = 0;
    let dragStartY = 0;
    let dragging = false;
    let axisRejected = false;

    const onSheetTouchStart = (e: TouchEvent) => {
      if (!openRef.current || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      if (shouldYieldToNestedGesture(e.target, sheet, 'y')) return;
      if (ySpring.isAnimating()) ySpring.stop();
      activeTouchId = t.identifier;
      tStartX = t.clientX;
      tStartY = t.clientY;
      dragStartY = Math.max(0, ySpring.getValue());
      dragging = false;
      axisRejected = false;
      yVelocity.reset();
      yVelocity.add(t.clientY, e.timeStamp);
    };

    const onSheetTouchMove = (e: TouchEvent) => {
      if (activeTouchId === null || e.touches.length !== 1) {
        if (activeTouchId !== null && e.touches.length > 1) {
          activeTouchId = null;
          dragging = false;
          ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== activeTouchId) return;
      const dx = t.clientX - tStartX;
      const dy = t.clientY - tStartY;
      if (!dragging) {
        if (axisRejected) return;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (dy <= 0 || Math.abs(dx) >= dy * 1.15) {
          axisRejected = true;
          return;
        }
        dragging = true;
      }
      yVelocity.add(t.clientY, e.timeStamp);
      ySpring.set(Math.max(0, dragStartY + dy));
    };

    const finishSheet = (releaseTs: number, cancelled: boolean) => {
      if (activeTouchId === null) return;
      const wasDragging = dragging;
      activeTouchId = null;
      dragging = false;
      axisRejected = false;
      if (!wasDragging) {
        if (openRef.current && ySpring.getValue() > 1) {
          ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
        return;
      }

      const h = getHeight();
      const currentY = ySpring.getValue();
      const vy = cancelled ? 0 : yVelocity.getVelocity(releaseTs);
      const shouldDismiss = !cancelled && decideDragCommit({
        distancePx: currentY,
        velocityPxPerMs: vy,
        distanceThresholdPx: Math.min(180, h * 0.24),
        flickDistancePx: 36,
        flickVelocityPxPerMs: 0.45,
      });

      if (shouldDismiss) {
        if (mobileState2Ref.current) {
          setMobileState2(false);
          triggerHaptic('tick');
          ySpring.animateTo(0, { velocity: vy, config: SPRING_PRESETS.sheet });
          return;
        }
        triggerHaptic('gesture_end');
        ySpring.animateTo(h, {
          velocity: vy,
          config: SPRING_PRESETS.sheet,
          onRest: () => setNowPlayingOpen(false),
        });
      } else {
        ySpring.animateTo(0, { velocity: vy, config: SPRING_PRESETS.sheet });
      }
    };

    const onSheetTouchEnd = (e: TouchEvent) => finishSheet(e.timeStamp, false);
    const onSheetTouchCancel = (e: TouchEvent) => finishSheet(e.timeStamp, true);

    window.addEventListener('imagex:music-np-drag', onExternalDrag);
    window.addEventListener('imagex:music-np-toggle', onToggleIntent);
    sheet.addEventListener('touchstart', onSheetTouchStart, { passive: true });
    sheet.addEventListener('touchmove', onSheetTouchMove, { passive: true });
    sheet.addEventListener('touchend', onSheetTouchEnd, { passive: true });
    sheet.addEventListener('touchcancel', onSheetTouchCancel, { passive: true });

    return () => {
      ySpring.stop();
      window.removeEventListener('imagex:music-np-drag', onExternalDrag);
      window.removeEventListener('imagex:music-np-toggle', onToggleIntent);
      sheet.removeEventListener('touchstart', onSheetTouchStart);
      sheet.removeEventListener('touchmove', onSheetTouchMove);
      sheet.removeEventListener('touchend', onSheetTouchEnd);
      sheet.removeEventListener('touchcancel', onSheetTouchCancel);
    };
  }, [hasTrack, safeModeLocked, setNowPlayingOpen]);

  // Trigger open/close spring transition whenever `open` flips without remounting external listeners.
  useEffect(() => {
    if (!hasTrack || safeModeLocked) return;
    window.dispatchEvent(new CustomEvent('imagex:music-np-toggle', { detail: { open } }));
  }, [open, hasTrack, safeModeLocked]);

  // Horizontal swipe on Now Playing cover: next / ALWAYS previous track.
  useEffect(() => {
    const cover = coverTrackRef.current;
    if (!cover || !open) return;
    const xSpring = new SpringController(0, (px) => {
      cover.style.transform = px === 0 ? '' : `translate3d(${px.toFixed(2)}px, 0, 0)`;
    });
    const vxTracker = new VelocityTracker(100, 80);
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let locked = false;
    let rejected = false;
    let armedDir: -1 | 0 | 1 = 0;
    let rawDx = 0;

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      if (xSpring.isAnimating()) xSpring.stop();
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      locked = false;
      rejected = false;
      armedDir = 0;
      rawDx = 0;
      vxTracker.reset();
      vxTracker.add(t.clientX, e.timeStamp);
    };
    const onMove = (e: TouchEvent) => {
      if (touchId === null || e.touches.length !== 1) {
        if (touchId !== null && e.touches.length > 1) {
          touchId = null;
          locked = false;
          rejected = false;
          armedDir = 0;
          rawDx = 0;
          xSpring.animateTo(0, { config: SPRING_PRESETS.carousel });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== touchId) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!locked) {
        if (rejected) return;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.25) locked = true;
        else { rejected = true; return; }
      }
      rawDx = dx;
      vxTracker.add(t.clientX, e.timeStamp);
      xSpring.set(rubberBand(dx, 140, 0.72));
      const nextDir: -1 | 0 | 1 = dx <= -64 ? 1 : dx >= 64 ? -1 : 0;
      if (nextDir !== 0 && nextDir !== armedDir) triggerHaptic('tick');
      armedDir = nextDir;
    };
    const finish = (ts: number, cancelled: boolean) => {
      if (touchId === null) return;
      const dx = rawDx;
      const vx = cancelled ? 0 : vxTracker.getVelocity(ts);
      const wasLocked = locked;
      touchId = null;
      locked = false;
      rejected = false;
      armedDir = 0;
      rawDx = 0;
      xSpring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.carousel });
      if (!wasLocked || cancelled) return;
      if (decideDragCommit({ distancePx: Math.max(0, -dx), velocityPxPerMs: Math.max(0, -vx), distanceThresholdPx: 64, flickDistancePx: 32, flickVelocityPxPerMs: 0.45 })) {
        triggerHaptic('confirm');
        musicTransport.next();
      } else if (decideDragCommit({ distancePx: Math.max(0, dx), velocityPxPerMs: Math.max(0, vx), distanceThresholdPx: 64, flickDistancePx: 32, flickVelocityPxPerMs: 0.45 })) {
        triggerHaptic('confirm');
        musicTransport.previous(0);
      }
    };
    const onEnd = (e: TouchEvent) => finish(e.timeStamp, false);
    const onCancel = (e: TouchEvent) => finish(e.timeStamp, true);
    cover.addEventListener('touchstart', onStart, { passive: true });
    cover.addEventListener('touchmove', onMove, { passive: true });
    cover.addEventListener('touchend', onEnd, { passive: true });
    cover.addEventListener('touchcancel', onCancel, { passive: true });
    return () => {
      xSpring.stop();
      cover.removeEventListener('touchstart', onStart);
      cover.removeEventListener('touchmove', onMove);
      cover.removeEventListener('touchend', onEnd);
      cover.removeEventListener('touchcancel', onCancel);
    };
  }, [open]);

  useEffect(() => {
    const onLyricsEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ immersive?: boolean }>).detail;
      if (!detail?.immersive) {
        setActiveTab('lyrics');
        setMobileState2(true);
      }
    };
    window.addEventListener('imagex:music-open-lyrics', onLyricsEvent);
    return () => window.removeEventListener('imagex:music-open-lyrics', onLyricsEvent);
  }, []);

  const localCover = useMusicPlayerCover((open || sheetEngaged) && !isRemote ? currentEntry : null, language);
  if (safeModeLocked || (!currentEntry && !isRemote)) return null;

  const isEn = language === 'en-US';
  const remoteLabel = controlledDevice?.label || remoteDeviceName || t.connect.title;
  const disconnectLabel = isEn ? 'Disconnect' : 'Desconectar';
  const effectiveStatus = isRemote
    ? controlledDevice?.is_playing
      ? 'playing'
      : 'paused'
    : status;
  const isPlaying = effectiveStatus === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');
  const isSpoken = !isRemote && Boolean(currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter'));
  const speedKey = currentEntry?.ref?.id || currentEntry?.entry_id || 'default';
  const currentSpeed = spokenSpeedByEntity[speedKey] ?? 1;
  const recId = !isRemote ? currentEntry?.recording_id : null;
  const isLiked = Boolean(recId && likedTracks[recId]);

  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const effectiveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const effectiveShuffle = isRemote ? Boolean(controlledDevice?.shuffle) : shuffle;
  const effectiveRepeat = isRemote ? (controlledDevice?.repeat || 'off') : repeat;

  const displayTitle = isRemote
    ? controlledDevice?.current_title ||
      (isEn ? `Connected to ${remoteLabel}` : `Conectado a ${remoteLabel}`)
    : currentEntry!.version_tag
      ? `${currentEntry!.title} (${currentEntry!.version_tag})`
      : currentEntry!.title;

  const displayArtist = isRemote
    ? controlledDevice?.current_title
      ? controlledDevice.current_artist || remoteLabel
      : controlledDevice
        ? isEn
          ? 'No active track'
          : 'Nenhuma faixa ativa'
        : isEn
          ? 'Waiting for device status...'
          : 'Aguardando estado do dispositivo...'
    : currentEntry!.artist_display;

  const currentArtistCredits = isRemote
    ? (controlledDevice?.current_title && controlledDevice.current_artist
        ? parseArtistDisplayFallback(controlledDevice.current_artist).all
        : [])
    : resolveEntryArtistCredits(currentEntry, recordings, savedArtists).all;
  const currentArtistLinksDisabled = safeModeLocked || isSpoken || (isRemote && !controlledDevice?.current_title);

  const coverSrc = isRemote
    ? controlledDevice?.cover_url || null
    : localCover;

  const cycleSpokenSpeed = () => {
    if (isRemote) return;
    const idx = QUICK_SPEEDS.findIndex((v) => Math.abs(v - currentSpeed) < 0.01);
    const next = QUICK_SPEEDS[(idx + 1) % QUICK_SPEEDS.length];
    setSpokenSpeed(speedKey, next);
  };

  const handleToggleLike = () => {
    if (isRemote || !currentEntry || !recId) return;
    const rec = recordings[recId] || {
      recording_id: recId,
      track_id: null,
      title: currentEntry.title,
      version_tag: currentEntry.version_tag,
      recording_type: 'unknown' as const,
      track_artists: currentEntry.artist_display ? currentEntry.artist_display.split(/,\s*/) : [],
      featuring_artists: [],
      duration_ms: currentEntry.duration_ms,
      recording_year: null,
      isrc: null,
      source_ref: null,
      manual_override_fields: [],
    };
    void toggleLike(rec, currentEntry.release_id);
  };

  const renderTabBody = () => {
    if (isRemote) {
      return (
        <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border border-[var(--tl-accent-border,rgba(56,189,248,0.35))] flex items-center justify-center">
            {renderRemoteGlyph(controlledDevice?.kind, 26)}
          </div>
          <div className="space-y-1 max-w-xs">
            <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
              {pt.listeningOnDevice.replace('{device}', remoteLabel)}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] leading-relaxed">
              {isEn
                ? 'Transport controls are synced directly with the remote device.'
                : 'Os controles de reprodução estão sincronizados diretamente com o aparelho remoto.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {remoteDeviceId && (
              <button
                type="button"
                onClick={() => void musicConnectClient.sendRemoteCommand(remoteDeviceId, 'pull_request')}
                className="min-h-[38px] px-4 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] text-xs font-bold"
              >
                {t.connect.listenHereBtn}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setConnectState('local', null, null);
                setNowPlayingOpen(false);
              }}
              className="min-h-[38px] px-4 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] text-xs font-semibold"
            >
              {disconnectLabel}
            </button>
          </div>
        </div>
      );
    }

    if (activeTab === 'queue') {
      return <MusicQueue onShowUndoToast={onShowUndoToast} />;
    }
    if (activeTab === 'lyrics') {
      return (
        <MusicLyricsView
          onRequestImmersive={() => {
            setNowPlayingOpen(false);
            window.dispatchEvent(new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: true } }));
          }}
        />
      );
    }
    const seedIdForPlayback = activeRelatedSeedId ?? activeContextRelatedSeed ?? radioSongId;
    const seedTitleForPlayback = activeRelatedSeedTitle || displayTitle;
    const buildRelatedContextSource = (seedId: string) => ({
      kind: 'radio' as const,
      scope: 'remote' as const,
      id: `related:${seedId}`,
      title: pt.relatedQueueContextTitle.replace('{title}', seedTitleForPlayback || pt.tabRelated),
    });

    const isRelatedPlaying = isThisRelatedActive && status === 'playing';
    const isRelatedPaused = isThisRelatedActive && status === 'paused';
    const relatedBtnLabel = isRelatedPlaying
      ? pt.relatedPauseShort
      : isRelatedPaused
        ? pt.relatedResumeShort
        : pt.relatedPlayShort;
    const relatedBtnAria = pt.relatedPlayAria.replace('{title}', seedTitleForPlayback || pt.tabRelated);
    const relatedBtnTooltip = pt.relatedPlayTooltip.replace('{title}', seedTitleForPlayback || pt.tabRelated);

    const handlePlayRelated = () => {
      const now = Date.now();
      if (now - lastRelatedTapAtRef.current < 250) return;
      lastRelatedTapAtRef.current = now;
      if (safeModeLocked || isRemote) return;
      if (isThisRelatedActive) {
        if (status === 'playing') {
          setPlaying(false);
          triggerHaptic('tick');
          return;
        }
        if (status === 'paused') {
          setPlaying(true);
          triggerHaptic('confirm');
          return;
        }
      }
      if (!seedIdForPlayback || playableRelatedEntries.length === 0) return;
      if (repeat === 'one') {
        setRepeat('off');
      }
      const startIndex =
        shuffle && playableRelatedEntries.length > 1
          ? Math.floor(Math.random() * playableRelatedEntries.length)
          : 0;
      // Synchronous call (0 await) — preserves iOS Safari userActivation (INV-005 / MusicAudioEngine.tsx:2030)
      playEntries(playableRelatedEntries, startIndex, buildRelatedContextSource(seedIdForPlayback));
      triggerHaptic('confirm');
      if (onShowUndoToast && userQueue.length > 0) {
        const baseMsg =
          playableRelatedEntries.length === 1
            ? pt.relatedPlayToastSingle.replace('{title}', seedTitleForPlayback)
            : pt.relatedPlayToast
                .replace('{count}', String(playableRelatedEntries.length))
                .replace('{title}', seedTitleForPlayback);
        const hint = pt.relatedPlayUserQueueHint.replace('{count}', String(userQueue.length));
        onShowUndoToast(`${baseMsg} · ${hint}`, () => {});
      }
    };

    const handlePlayRelatedTrack = (targetRecordingId: string) => {
      const now = Date.now();
      if (now - lastRelatedTapAtRef.current < 250) return;
      lastRelatedTapAtRef.current = now;
      if (safeModeLocked || isRemote) return;
      if (!seedIdForPlayback || playableRelatedEntries.length === 0) return;
      const startIndex = playableRelatedEntries.findIndex((e) => e.recording_id === targetRecordingId);
      if (startIndex < 0) return;
      playEntries(playableRelatedEntries, startIndex, buildRelatedContextSource(seedIdForPlayback));
      triggerHaptic('tick');
    };

    const showRelatedSection = Boolean((radioSongId || activeContextRelatedSeed) && !isRemote);

    return (
      <div className="space-y-4 p-2">
        <div
          onClick={() => {
            if (!currentArtistLinksDisabled && currentArtistCredits.length === 1) {
              navigateToMusicArtist(currentArtistCredits[0], {
                savedArtists,
                onNavigate,
              });
            }
          }}
          className={`rounded-xl p-3.5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.6))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-1.5 ${
            !currentArtistLinksDisabled && currentArtistCredits.length === 1
              ? 'cursor-pointer hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors'
              : ''
          }`.trim()}
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {pt.aboutArtistCard}
            </h4>
            {!currentArtistLinksDisabled && currentArtistCredits.length > 0 && (
              <ChevronRight size={14} className="shrink-0 text-[var(--tl-text-secondary,#94a3b8)]" aria-hidden="true" />
            )}
          </div>
          <MusicArtistLinks
            credits={currentArtistCredits}
            fallbackText={currentEntry!.artist_display || displayTitle}
            mode="inline"
            disabled={currentArtistLinksDisabled}
            className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]"
            onNavigate={onNavigate}
          />
          {currentEntry!.album_title && (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{currentEntry!.album_title}</p>
          )}
        </div>

        {showRelatedSection ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 min-h-[44px] px-1">
              <div className="flex items-baseline gap-1.5 min-w-0 flex-1">
                <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {pt.tabRelated}
                </h4>
                {!relatedLoading && playableRelatedEntries.length > 0 && (
                  <span className="text-xs font-medium tabular-nums text-[var(--tl-text-secondary,#94a3b8)] opacity-70 shrink-0">
                    · {playableRelatedEntries.length}
                  </span>
                )}
              </div>
              <MusicPlayButton
                iconSize={14}
                label={relatedBtnLabel}
                busy={relatedLoading}
                disabled={
                  safeModeLocked ||
                  isRemote ||
                  relatedLoading ||
                  (!isThisRelatedActive && playableRelatedEntries.length === 0)
                }
                aria-pressed={isRelatedPlaying}
                aria-label={relatedBtnAria}
                title={
                  !relatedLoading && playableRelatedEntries.length === 0
                    ? (isOfflineRelated ? pt.relatedPlayOfflineEmpty : pt.relatedPlayEmpty)
                    : relatedBtnTooltip
                }
                onClick={handlePlayRelated}
                className="music-related-play-btn min-h-[44px] min-w-[44px] py-1 touch-manipulation"
                shellClassName={`h-9 px-3.5 text-xs font-semibold ${
                  !relatedLoading && (playableRelatedEntries.length === 0 || safeModeLocked || isRemote)
                    ? 'opacity-45'
                    : ''
                }`.trim()}
              />
            </div>

            {relatedLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                <Loader2 size={15} className="animate-spin" />
                <span>{t.loading}</span>
              </div>
            ) : playableRelatedEntries.length > 0 ? (
              playableRelatedEntries.map((entry) => {
                const isCurrentRow = isThisRelatedActive && currentEntry?.recording_id === entry.recording_id;
                const entryCredits = resolveEntryArtistCredits(entry, recordings, savedArtists).all;
                return (
                  <div
                    key={entry.recording_id || entry.entry_id}
                    className={`flex items-center gap-2.5 px-2 py-1.5 rounded-xl transition-colors group ${
                      isCurrentRow
                        ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))]'
                        : 'hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
                    }`}
                  >
                    <div className="flex-1 min-w-0 flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => entry.recording_id && handlePlayRelatedTrack(entry.recording_id)}
                        aria-label={entry.title}
                        className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center"
                      >
                        <MusicSafeImage
                          src={entry.art?.path ? entry.art.path : null}
                          alt={entry.title}
                          className="w-full h-full object-cover"
                          fallback={(
                            <Disc3 size={16} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                          )}
                        />
                      </button>
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => entry.recording_id && handlePlayRelatedTrack(entry.recording_id)}
                          className="block max-w-full text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate leading-normal"
                        >
                          {entry.title}
                        </button>
                        <MusicArtistLinks
                          credits={entryCredits}
                          fallbackText={entry.artist_display}
                          mode="compact-row"
                          disabled={safeModeLocked || entry.kind !== 'song'}
                          className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
                          onOpenPicker={setPickerArtists}
                          onNavigate={onNavigate}
                        />
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => addToUserQueue(withFreshEntryId({ ...entry }))}
                      aria-label={t.discovery.menu.addToQueue}
                      title={t.discovery.menu.addToQueue}
                      className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] shrink-0"
                    >
                      <ListPlus size={15} />
                    </button>
                  </div>
                );
              })
            ) : (
              <p className="py-4 px-2 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                {isOfflineRelated ? pt.relatedPlayOfflineEmpty : pt.relatedPlayEmpty}
              </p>
            )}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      role={open || sheetEngaged ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-hidden={!open}
      aria-label={pt.nowPlayingHeading}
      className="music-player fixed inset-0 z-50 flex items-center justify-center sm:p-6"
      style={{
        visibility: open || sheetEngaged ? 'visible' : 'hidden',
        pointerEvents: open || sheetEngaged ? 'auto' : 'none',
      }}
    >
      <div
        ref={scrimRef}
        aria-hidden="true"
        onClick={() => setNowPlayingOpen(false)}
        className="fixed inset-0 bg-black/80"
        style={{ opacity: 0 }}
      />
      <div
        ref={sheetRef}
        className="relative z-10 w-full h-full sm:h-[min(740px,90dvh)] sm:max-w-[1040px] sm:rounded-2xl bg-[var(--tl-surface,#0f172a)] border-0 sm:border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-2xl flex flex-col overflow-hidden"
        style={{ transform: 'translate3d(0, 100%, 0)' }}
      >
        {/* Top Header */}
        <header
          className="px-4 pb-2 sm:py-3 flex items-center justify-between gap-3 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0"
          style={{ paddingTop: 'max(0.875rem, var(--safe-top-compact, env(safe-area-inset-top, 0px)))' }}
        >
          <button
            type="button"
            onClick={() => (mobileState2 ? setMobileState2(false) : setNowPlayingOpen(false))}
            aria-label={t.close}
            className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
          >
            <ChevronDown size={22} />
          </button>

          <div className="min-w-0 text-center flex-1 flex flex-col items-center gap-1">
            {hasVideo ? (
              <div
                role="group"
                aria-label={pt.modeSwitchAria}
                className="inline-flex h-9 p-0.5 rounded-full bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))]"
              >
                <span
                  title={isYoutubeFallbackActive ? pt.youtubeFallbackMusicDisabledTooltip : undefined}
                  className="inline-flex h-full"
                >
                  <button
                    type="button"
                    disabled={isYoutubeFallbackActive}
                    aria-disabled={isYoutubeFallbackActive}
                    aria-pressed={!isYoutubeFallbackActive && playbackMode === 'music'}
                    onClick={() => {
                      if (!isYoutubeFallbackActive) setPlaybackMode('music');
                    }}
                    className={`h-full px-3.5 rounded-full text-xs font-semibold inline-flex items-center justify-center leading-tight whitespace-nowrap transition-colors ${
                      isYoutubeFallbackActive
                        ? 'opacity-45 cursor-not-allowed text-[var(--tl-text-secondary,#94a3b8)]'
                        : playbackMode === 'music'
                          ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                          : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    {pt.modeMusic}
                  </button>
                </span>
                <button
                  type="button"
                  aria-pressed={isYoutubeFallbackActive || playbackMode === 'video'}
                  onClick={() => setPlaybackMode('video')}
                  className={`h-full px-3.5 rounded-full text-xs font-semibold inline-flex items-center justify-center leading-tight whitespace-nowrap transition-colors ${
                    isYoutubeFallbackActive || playbackMode === 'video'
                      ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                      : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                  }`}
                >
                  {pt.modeVideo}
                </button>
              </div>
            ) : (
              <>
                <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                  {isRemote ? t.connect.title : pt.playingFrom}
                </p>
                <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate max-w-full">
                  {isRemote ? remoteLabel : contextSource?.title || currentEntry?.album_title || t.appName}
                </p>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={() => setNowPlayingOpen(false)}
            aria-label={t.close}
            className="hidden sm:flex w-10 h-10 rounded-full items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
          >
            <X size={18} />
          </button>
          <div className="sm:hidden w-11 shrink-0" aria-hidden="true" />
        </header>

        {/* Mobile State 2 Mini-Header (64px) when Queue/Lyrics/Related pulled up */}
        {mobileState2 && (
          <div className="sm:hidden h-16 px-4 border-b border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center gap-3 shrink-0 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))]">
            <button
              type="button"
              onClick={() => setMobileState2(false)}
              className="flex-1 min-w-0 flex items-center gap-3 text-left"
            >
              <div className="w-11 h-11 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                {isRemote && !coverSrc ? (
                  renderRemoteGlyph(controlledDevice?.kind, 18)
                ) : (
                  <MusicSafeImage
                    src={coverSrc}
                    alt={displayTitle}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Disc3 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                    )}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">{displayTitle}</p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {displayArtist}
                </p>
              </div>
            </button>
            <MusicPlayButton
              onClick={() => musicTransport.togglePlay()}
              busy={playPending}
              aria-label={isPlaying || playPending ? pt.pause : pt.play}
              className="w-11 h-11"
              iconSize={22}
              aria-pressed={isPlaying || playPending}
            />
          </div>
        )}

        {/* Main Content Grid (Desktop 2-col / Mobile 2-state) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-[minmax(300px,1fr)_minmax(340px,1.1fr)] overflow-hidden">
          {/* Left / Mobile State 1: Live Cover + Transport + Quick Actions */}
          <div
            data-music-wave-host="now-playing"
            className={`relative ${
              mobileState2 ? 'hidden sm:flex' : 'flex'
            } flex-col justify-between p-5 sm:p-6 overflow-y-auto`}
          >
            <div ref={coverTrackRef} className="relative z-10 flex-1 flex flex-col items-center justify-center gap-2 py-2 will-change-transform">
              {showVideoStage && isYoutubeFallbackActive ? (
                <div
                  data-music-yt-stage-slot="true"
                  aria-label={pt.youtubeFallbackActiveBanner}
                  className="media-stage-dark relative w-full max-w-[460px] aspect-video min-w-[200px] min-h-[200px] rounded-2xl overflow-hidden bg-black/50 border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-xl"
                />
              ) : showNativeVideoStage && videoSrc ? (
                <div className="media-stage-dark relative w-full max-w-[460px] aspect-video rounded-2xl overflow-hidden bg-black border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-xl transition-all duration-300">
                  <video
                    ref={videoRef}
                    src={videoSrc}
                    muted
                    playsInline
                    preload="metadata"
                    data-imagex-music-audio="true"
                    aria-label={pt.videoStageLabel}
                    onError={() => {
                      const snapEntryId = currentEntry?.entry_id;
                      const snapGen = useMusicPlayerStore.getState().generation;
                      if (!snapEntryId || !videoSrc) {
                        failVideoMode(pt.videoUnavailableFallback);
                        return;
                      }
                      videoErrorProbeAbortRef.current?.abort();
                      const ctrl = new AbortController();
                      videoErrorProbeAbortRef.current = ctrl;
                      void probeStreamStatus(videoSrc, ctrl.signal).then((probe) => {
                        if (ctrl.signal.aborted) return;
                        const latest = useMusicPlayerStore.getState();
                        if (
                          latest.currentEntry?.entry_id !== snapEntryId ||
                          latest.generation !== snapGen ||
                          latest.playbackMode !== 'video'
                        ) {
                          return;
                        }
                        if (isStrictBotCheckProbe(probe)) {
                          const activated = activateYouTubeEmbedFallback({
                            entryId: snapEntryId,
                            httpStatus: probe!.httpStatus,
                            streamError: probe!.streamError,
                          });
                          if (activated) return;
                        }
                        failVideoMode(pt.videoUnavailableFallback);
                      });
                    }}
                    className="w-full h-full object-contain bg-black"
                  />
                  <div className="pointer-events-none absolute top-2.5 left-2.5 flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold text-white bg-black/65 border border-white/20 backdrop-blur-sm">
                      <Film size={11} aria-hidden="true" />
                      {pt.musicVideoBadge}
                    </span>
                  </div>
                  <div className="absolute bottom-2.5 right-2.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleRequestPip()}
                      aria-label={pt.videoPip}
                      title={pt.videoPip}
                      className="h-8 px-2.5 rounded-lg inline-flex items-center gap-1 text-[11px] font-semibold text-white bg-black/70 hover:bg-black/85 border border-white/20 backdrop-blur-sm transition-colors"
                    >
                      <PictureInPicture2 size={13} aria-hidden="true" />
                      <span className="hidden sm:inline">{pt.videoPip}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRequestFullscreen()}
                      aria-label={pt.videoFullscreen}
                      title={pt.videoFullscreen}
                      className="h-8 px-2.5 rounded-lg inline-flex items-center gap-1 text-[11px] font-semibold text-white bg-black/70 hover:bg-black/85 border border-white/20 backdrop-blur-sm transition-colors"
                    >
                      <Maximize2 size={13} aria-hidden="true" />
                      <span className="hidden sm:inline">{pt.videoFullscreen}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className="w-[min(80vw,36dvh,340px)] sm:w-[min(100%,340px)] aspect-square rounded-2xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] flex items-center justify-center transition-transform duration-300"
                  style={{
                    transform: disableAnimations
                      ? 'none'
                      : isPlaying
                        ? 'scale(1)'
                        : 'scale(0.94)',
                  }}
                >
                  {isRemote && !coverSrc ? (
                    renderRemoteGlyph(controlledDevice?.kind, 72)
                  ) : (
                    <MusicSafeImage
                      src={coverSrc}
                      alt={displayTitle}
                      className="w-full h-full object-cover"
                      fallback={(
                        <Disc3 size={72} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                      )}
                    />
                  )}
                </div>
              )}

              {showVideoStage && (
                <p className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] text-center max-w-[460px]">
                  {isYoutubeFallbackActive
                    ? pt.youtubeFallbackActiveBanner
                    : hasVideoDurationMismatch
                      ? pt.videoMismatchNotice.replace('{delta}', String(videoDurationDeltaSec))
                      : pt.videoAudioMasterHint}
                </p>
              )}
              {videoError && !showVideoStage && (
                <p role="status" className="text-xs text-amber-300/90 text-center max-w-[360px]">
                  {videoError}
                </p>
              )}
            </div>

            <div className="relative z-10 space-y-4">
              {/* Title + Like */}
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-lg sm:text-xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {displayTitle}
                  </h2>
                  <MusicArtistLinks
                    credits={currentArtistCredits}
                    fallbackText={displayArtist}
                    mode="inline"
                    hitSize="hero"
                    disabled={currentArtistLinksDisabled}
                    className="text-sm text-[var(--tl-text-secondary,#94a3b8)]"
                    onNavigate={onNavigate}
                  />
                </div>
                {!isRemote && !isSpoken && (
                  <span className="music-slot-wrap">
                    <MusicLikeButton
                      onClick={handleToggleLike}
                      aria-pressed={isLiked}
                      aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                      iconSize={22}
                      className="w-11 h-11"
                      shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                    />
                  </span>
                )}
              </div>

              {/* Transport */}
              <MusicTransport
                status={effectiveStatus}
                isSpoken={isSpoken}
                currentTimeSec={effectiveTimeSec}
                durationSec={effectiveDurationSec}
                shuffle={effectiveShuffle}
                repeat={effectiveRepeat}
                largePlayButton
                labels={{
                  play: pt.play,
                  pause: pt.pause,
                  previous: pt.previous,
                  next: pt.next,
                  shuffle: pt.shuffle,
                  repeat: pt.repeat,
                  mute: pt.mute,
                  unmute: pt.unmute,
                  toggleRemaining: pt.toggleRemaining,
                  rewind15: t.podcasts.rewind15,
                  forward30: t.podcasts.forward30,
                }}
                onTogglePlay={() => musicTransport.togglePlay()}
                onPrevious={() => musicTransport.previous(currentTimeSec)}
                onNext={() => musicTransport.next()}
                onSeek={(sec) => musicTransport.seek(sec)}
                onSkipOffset={(delta) => musicTransport.seekDelta(delta)}
                onToggleShuffle={() => musicTransport.toggleShuffle()}
                onCycleRepeat={() => musicTransport.cycleRepeat()}
              />

              {/* Quick Actions Bar (Swaps EQ for Speed 1x on Spoken Audio, §3.4) */}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {!isRemote && (isSpoken ? (
                  <span className="music-slot-wrap">
                    <button
                      type="button"
                      onClick={cycleSpokenSpeed}
                      className="music-tier1 border border-transparent h-10 px-3 rounded-full text-xs font-mono font-bold bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
                    >
                      <Gauge size={14} />
                      {t.podcasts.speedLabel} ({currentSpeed}×)
                    </button>
                  </span>
                ) : (
                  <span className="music-slot-wrap">
                    <button
                      type="button"
                      onClick={() => {
                        if (typeof window !== 'undefined') {
                          window.dispatchEvent(new CustomEvent('imagex:music-open-eq'));
                        } else {
                          setNowPlayingOpen(false);
                          onNavigate?.({ screen: 'preferences' });
                        }
                      }}
                      className="music-tier1 border border-transparent h-10 px-3 rounded-full text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
                    >
                      <SlidersHorizontal size={14} />
                      EQ
                    </button>
                  </span>
                ))}

                <span className="music-slot-wrap">
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
                    aria-label={t.connect.title}
                    className={`music-tier1 border border-transparent h-10 w-10 shrink-0 rounded-full inline-flex items-center justify-center ${
                      isRemote
                        ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                        : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    <Laptop2 size={17} />
                  </button>
                </span>
                {!isRemote && currentEntry && currentEntry.kind === 'song' && (
                  <span className="music-slot-wrap">
                    <button
                      type="button"
                      onClick={() => dispatchOpenAddToPlaylistForEntry(currentEntry)}
                      aria-label={t.discovery.menu.addToPlaylist}
                      title={t.discovery.menu.addToPlaylist}
                      className="music-tier1 border border-transparent h-10 w-10 min-w-[44px] min-h-[44px] sm:min-w-[40px] sm:min-h-[40px] shrink-0 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
                    >
                      <ListPlus size={17} />
                    </button>
                  </span>
                )}
                {!isRemote && (
                  <MusicActionMenu label={t.moreOptions} closeLabel={t.close} dragHandleLabel={t.sheet.dragHandle} className="w-10 h-10">
                    {(close) => (
                      <>
                        {currentEntry && currentEntry.kind === 'song' && (
                          <MusicActionMenuItem
                            onClick={() => {
                              close();
                              dispatchOpenAddToPlaylistForEntry(currentEntry);
                            }}
                          >
                            <ListPlus size={16} /> {t.discovery.menu.addToPlaylist}
                          </MusicActionMenuItem>
                        )}
                        <MusicActionMenuItem aria-pressed={sleepTimerMode !== 'off'} onClick={() => { close(); setSleepMenuOpen(true); }}>
                          <Timer size={16} /> {pt.sleepTimer}
                        </MusicActionMenuItem>
                        <MusicActionMenuItem onClick={() => {
                          close();
                          setNowPlayingOpen(false);
                          setDriveModeOpen(true);
                        }}>
                          <Car size={16} /> {pt.driveMode}
                        </MusicActionMenuItem>
                      </>
                    )}
                  </MusicActionMenu>
                )}
              </div>
              <YoutubeSessionHint inline />
            </div>
          </div>

          {/* Right / Mobile State 2: Tabs (A SEGUIR · LETRA · RELACIONADOS) */}
          <div
            className={`${
              mobileState2 ? 'flex' : 'hidden sm:flex'
            } flex-col min-h-0 border-l border-[var(--tl-border,rgba(148,163,184,0.12))]`}
          >
            {!isRemote && (
              <div className="hidden sm:flex items-center gap-1 px-4 pt-3 pb-2 border-b border-[var(--tl-border,rgba(148,163,184,0.12))] shrink-0">
                {(
                  [
                    ['queue', pt.tabQueue],
                    ['lyrics', pt.tabLyrics],
                    ['related', pt.tabRelated],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setActiveTab(tabId)}
                    className={`px-3.5 py-2 text-xs font-bold uppercase tracking-wider border-b-2 transition-colors ${
                      activeTab === tabId
                        ? 'border-[var(--tl-accent,#38bdf8)] text-[var(--music-accent-strong)]'
                        : 'border-transparent text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            <div data-music-player-scroll className="flex-1 min-h-0 overflow-y-auto p-4">{(open || sheetEngaged) ? renderTabBody() : null}</div>
          </div>
        </div>

        {/* Mobile Fixed Bottom 3-Tab Bar (48px + safe-area, triggers State 2!) */}
        {!isRemote && (
          <div
            className="sm:hidden border-t border-[var(--tl-border,rgba(148,163,184,0.14))] bg-[var(--tl-surface-elevated,#151e30)] grid grid-cols-3 shrink-0"
            style={{ paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))' }}
          >
            {(
              [
                ['queue', pt.tabQueue],
                ['lyrics', pt.tabLyrics],
                ['related', pt.tabRelated],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => {
                  setActiveTab(tabId);
                  setMobileState2(true);
                }}
                className={`h-11 text-[11px] font-bold uppercase tracking-wider border-t-2 transition-colors ${
                  mobileState2 && activeTab === tabId
                    ? 'border-[var(--tl-accent,#38bdf8)] text-[var(--music-accent-strong)]'
                    : 'border-transparent text-[var(--tl-text-secondary,#94a3b8)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <MusicSleepTimerMenu open={sleepMenuOpen && !isRemote} onClose={() => setSleepMenuOpen(false)} />
      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : pickerArtists}
        onClose={() => setPickerArtists(null)}
        onNavigate={onNavigate}
      />
    </div>
  );
};
