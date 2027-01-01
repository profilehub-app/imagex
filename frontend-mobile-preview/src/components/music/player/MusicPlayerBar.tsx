/**
 * Persistent Music Player Bar (Phase 8 / U4 — Plan 3 §3.3, §4.2, §6).
 *
 * - Mounted persistently in `App.tsx` (remains visible when navigating to Gallery/Videos/Timeline;
 *   hidden only on `shorts` or when no active track / Safe Mode locked)
 * - Desktop (>=640px): 80px Dock with Cover + Title/Artist + Like | Transport + Scrubber |
 *   Context (`I`), Queue (`Q`), Telemetry, Volume, Pop-out PiP, Expand
 * - Mobile (<640px): 60px floating Mini-player directly above Bottom Nav with `[♡ 44px]` in >=360px,
 *   2px progress hairline, swipe up to open Now Playing, swipe left/right to skip track
 *   (strictly ignoring `touchStartX < 24px` to preserve iOS Safari Swipe Back!)
 * - Stall watchdog non-blocking banner (`>10s` stall) with Retry / Offline Copy / Skip
 * - Full IMAGEX Connect Remote Control surface (`connectMode === 'remote_controlling'`)
 */

import { MusicPlayButton, MusicLikeButton } from '../hub/parts/MusicActionButton';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import {
  parseArtistDisplayFallback,
  resolveEntryArtistCredits,
} from '../../../services/musicArtistLinks';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  isEdgeBackZone,
  rubberBand,
} from '../../../services/motionGestures';
import { triggerHaptic } from '../../../services/haptics';
import {
  AlertTriangle,
  Car,
  ChevronUp,
  Heart,
  Info,
  Laptop2,
  ListMusic,
  ListPlus,
  Maximize2,
  Mic2,
  MoreHorizontal,
  PictureInPicture2,
  Radio,
  SkipForward,
  SlidersHorizontal,
  Smartphone,
  Tablet,
  Timer,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import { hasMatchingOfflineCopy } from '../../../services/musicPlaybackIdentity';
import { isIosWebKit, needsWebAudioDsp } from '../../../services/musicAudioGraph';
import { resolveMusicVolumeCapabilities } from '../../../services/musicVolumePlatform';
import { navigateMusicRoute } from '../../../services/musicNavigation';
import { dispatchOpenAddToPlaylistForEntry } from './MusicGlobalAddToPlaylistHost';
import { MusicTelemetryBadge } from '../MusicTelemetryBadge';
import { MusicCoverMosaic } from '../hub/parts/MusicCoverMosaic';
import { dedupeCoverCandidates } from '../../../services/musicCoverArt';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { MusicTransport } from './MusicTransport';
import { MusicSleepTimerMenu } from './MusicSleepTimerMenu';
import { getPlaybackBufferedSec, getPlaybackTimeSec, subscribePlaybackBuffered, subscribePlaybackTime } from './MusicAudioEngine';
import {
  findActiveRemotePlaybackDevice,
  musicConnectClient,
  type ConnectDeviceInfo,
  type ConnectUiState,
} from '../../../services/musicDeviceHandoff';
import {
  getRemoteControlledDevice,
  musicTransport,
  resolveRemoteProgressSec,
} from '../../../services/musicTransportController';

function renderRemoteDeviceGlyph(kind: ConnectDeviceInfo['kind'] | undefined, size = 20) {
  if (kind === 'mobile') return <Smartphone size={size} className="text-[var(--music-accent-strong)]" />;
  if (kind === 'tablet') return <Tablet size={size} className="text-[var(--music-accent-strong)]" />;
  return <Laptop2 size={size} className="text-[var(--music-accent-strong)]" />;
}

export const MusicPlayerBar: React.FC<{ localOnly?: boolean }> = ({ localOnly = false }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const currentView = useAppStore((s) => s.currentView);
  const navigateToView = useAppStore((s) => s.navigateToView);
  const safeModeEnabled = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, localOnly));
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const eqEnabled = useMusicPreferencesStore((s) => s.eqEnabled);
  const eqBands = useMusicPreferencesStore((s) => s.eqBands);
  const monoAudio = useMusicPreferencesStore((s) => s.monoAudio);
  const balance = useMusicPreferencesStore((s) => s.balance);
  const loudnessMode = useMusicPreferencesStore((s) => s.loudnessMode);
  const crossfadeSeconds = useMusicPreferencesStore((s) => s.crossfadeSeconds);
  const immersiveSpectrum = useMusicPreferencesStore((s) => s.immersiveSpectrum);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;
  const labT = translations[language]?.musicLab || translations['pt-BR'].musicLab;

  const status = useMusicPlayerStore((s) => s.status);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const playbackSource = useMusicPlayerStore((s) => s.playbackSource);
  const activeTelemetry = useMusicPlayerStore((s) => s.activeTelemetry);
  const stalledSince = useMusicPlayerStore((s) => s.stalledSince);
  const errorCode = useMusicPlayerStore((s) => s.errorCode);
  const reconnectAttempt = useMusicPlayerStore((s) => s.reconnectAttempt);
  const reconnectMaxAttempts = useMusicPlayerStore((s) => s.reconnectMaxAttempts);
  const reconnectExhausted = useMusicPlayerStore((s) => s.reconnectExhausted);
  const shuffle = useMusicPlayerStore((s) => s.shuffle);
  const repeat = useMusicPlayerStore((s) => s.repeat);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const nowPlayingOpen = useMusicPlayerStore((s) => s.nowPlayingOpen);
  const contextPanelOpen = useMusicPlayerStore((s) => s.contextPanelOpen);
  const minimizedToNotificationCenter = useMusicPlayerStore((s) => s.minimizedToNotificationCenter);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const remoteDeviceName = useMusicPlayerStore((s) => s.remoteDeviceName);
  const sleepTimerMode = useMusicPlayerStore((s) => s.sleepTimerMode);
  const youtubeEmbedFallback = useMusicPlayerStore((s) => s.youtubeEmbedFallback);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);

  const setPlaying = useMusicPlayerStore((s) => s.setPlaying);
  const nextTrack = useMusicPlayerStore((s) => s.nextTrack);
  const requestSeek = useMusicPlayerStore((s) => s.requestSeek);
  const setNowPlayingOpen = useMusicPlayerStore((s) => s.setNowPlayingOpen);
  const setContextPanelOpen = useMusicPlayerStore((s) => s.setContextPanelOpen);
  const setMinimizedToNotificationCenter = useMusicPlayerStore((s) => s.setMinimizedToNotificationCenter);
  const setPopoutOpen = useMusicPlayerStore((s) => s.setPopoutOpen);
  const setDriveModeOpen = useMusicPlayerStore((s) => s.setDriveModeOpen);
  const setStalledSince = useMusicPlayerStore((s) => s.setStalledSince);
  const requestManualRetry = useMusicPlayerStore((s) => s.requestManualRetry);
  const dismissPlayer = useMusicPlayerStore((s) => s.dismissPlayer);

  const likedTracks = useMusicStore((s) => s.likedTracks);
  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const podcastEpisodes = useMusicStore((s) => s.podcastEpisodes);
  const toggleLike = useMusicStore((s) => s.toggleLike);

  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  );
  const [dismissedBannerKey, setDismissedBannerKey] = useState<string | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const [currentTimeSec, setCurrentTimeSec] = useState(() => getPlaybackTimeSec());
  const [bufferedSec, setBufferedSec] = useState(() => getPlaybackBufferedSec());
  const [remoteNowMs, setRemoteNowMs] = useState(() => Date.now());
  const [showTelemetry, setShowTelemetry] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [sleepMenuOpen, setSleepMenuOpen] = useState(false);
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());
  const [dismissedRemoteDeviceId, setDismissedRemoteDeviceId] = useState<string | null>(null);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const mobileCardRef = useRef<HTMLDivElement | null>(null);
  const mobileCardInnerRef = useRef<HTMLDivElement | null>(null);
  const suppressMobileClickUntilRef = useRef(0);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dismissResetTimerRef = useRef<number | null>(null);

  useEffect(() => subscribePlaybackTime(setCurrentTimeSec), []);
  useEffect(() => subscribePlaybackBuffered(setBufferedSec), []);
  useEffect(() => musicConnectClient.subscribe(setConnectUi), []);

  const isRemote = !localOnly && connectMode === 'remote_controlling' && Boolean(remoteDeviceId);
  const controlledDevice = isRemote
    ? getRemoteControlledDevice(connectUi, remoteDeviceId)
    : null;

  useEffect(() => {
    if (!isRemote || !controlledDevice?.is_playing) return;
    setRemoteNowMs(Date.now());
    const id = window.setInterval(() => setRemoteNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [isRemote, controlledDevice?.is_playing, controlledDevice?.received_at_ms]);

  useEffect(() => {
    if (!showMoreMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setShowMoreMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowMoreMenu(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showMoreMenu]);

  const inMusicHub = currentView === 'music-lab';
  const activeRemoteDevice = findActiveRemotePlaybackDevice(
    connectUi.devices,
    connectUi.selfDeviceId,
  );

  useEffect(() => {
    return () => {
      if (dismissResetTimerRef.current !== null) {
        window.clearTimeout(dismissResetTimerRef.current);
        dismissResetTimerRef.current = null;
      }
    };
  }, [dismissedRemoteDeviceId]);

  useEffect(() => {
    if (!dismissedRemoteDeviceId) return;
    const clearTimer = () => {
      if (dismissResetTimerRef.current !== null) {
        window.clearTimeout(dismissResetTimerRef.current);
        dismissResetTimerRef.current = null;
      }
    };
    const stillKnown = connectUi.devices.some((d) => d.device_id === dismissedRemoteDeviceId);
    if (isRemote || safeModeEnabled || offlineModeManual || !stillKnown) {
      clearTimer();
      setDismissedRemoteDeviceId(null);
      return;
    }
    if (activeRemoteDevice?.device_id === dismissedRemoteDeviceId) {
      clearTimer();
      return;
    }
    if (dismissResetTimerRef.current === null) {
      dismissResetTimerRef.current = window.setTimeout(() => {
        dismissResetTimerRef.current = null;
        setDismissedRemoteDeviceId(null);
      }, 20_000);
    }
  }, [activeRemoteDevice?.device_id, connectUi.devices, dismissedRemoteDeviceId, isRemote, offlineModeManual, safeModeEnabled]);

  const showPullBanner = Boolean(
    inMusicHub &&
      !localOnly &&
      !offlineModeManual &&
      !safeModeEnabled &&
      connectMode !== 'remote_controlling' &&
      status !== 'playing' &&
      !connectUi.awaitingGesture &&
      activeRemoteDevice &&
      dismissedRemoteDeviceId !== activeRemoteDevice.device_id,
  );

  const hasActivePlayer = Boolean(
    (currentEntry || isRemote) &&
      !minimizedToNotificationCenter &&
      !safeModeEnabled &&
      (localOnly || currentView !== 'shorts'),
  );
  const visible = Boolean(hasActivePlayer || showPullBanner);
  const hasCurrentTrack = Boolean(currentEntry || isRemote);
  const dockPosition = inMusicHub ? 'fixed music-player-hub-dock' : 'fixed';
  const dockBottom = inMusicHub
    ? 'calc(var(--music-nav-height, 0px) + var(--music-visual-footer-inset, 0px))'
    : 'max(var(--timeline-nav-height, 0px), env(safe-area-inset-bottom, 0px))';

  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!visible || localOnly || currentView !== 'music-lab' || !dock) return;
    const viewport = document.querySelector<HTMLElement>('.music-hub-viewport');
    const hub = viewport?.closest<HTMLElement>('.music-hub');
    if (!viewport || !hub) return;

    let lastViewportInset = -1;
    let lastHubInset = -1;
    let rafId = 0;
    const sync = () => {
      const dockTop = dock.getBoundingClientRect().top;
      const viewportInset = Math.max(0, viewport.getBoundingClientRect().bottom - dockTop);
      const hubInset = Math.max(0, hub.getBoundingClientRect().bottom - dockTop);
      if (viewportInset !== lastViewportInset) {
        lastViewportInset = viewportInset;
        viewport.style.setProperty('--music-collection-dock-inset', `${viewportInset}px`);
      }
      if (hubInset !== lastHubInset) {
        lastHubInset = hubInset;
        hub.style.setProperty('--music-hub-dock-occlusion', `${hubInset}px`);
      }
    };
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        sync();
      });
    };
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleSync);
    observer?.observe(viewport);
    observer?.observe(dock);
    const nav = hub.querySelector('.music-hub-mobile-nav');
    if (nav) observer?.observe(nav);
    window.addEventListener('resize', scheduleSync);
    window.visualViewport?.addEventListener('resize', scheduleSync);
    window.visualViewport?.addEventListener('scroll', scheduleSync);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleSync);
      window.visualViewport?.removeEventListener('resize', scheduleSync);
      window.visualViewport?.removeEventListener('scroll', scheduleSync);
      viewport.style.removeProperty('--music-collection-dock-inset');
      hub.style.removeProperty('--music-hub-dock-occlusion');
    };
  }, [currentView, hasCurrentTrack, localOnly, visible]);

  // Publish --music-dock-height ONLY when an active player (local or remote_controlling) is shown.
  // Passive remote playback invitations never reserve --music-dock-height so Timeline bottom nav stays anchored.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.style.setProperty(
      '--music-bottom-offset',
      'calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px) + var(--music-passive-banner-height, 0px) + var(--music-visual-footer-inset, 0px))',
    );
    let lastDockHeight = '';
    let rafId = 0;
    const syncDockHeight = () => {
      const nextHeight = hasActivePlayer
        ? localOnly
          ? 'calc(128px + env(safe-area-inset-bottom, 0px))'
          : typeof window !== 'undefined' && window.innerWidth < 640
            ? '72px'
            : '92px'
        : '0px';
      if (nextHeight !== lastDockHeight) {
        lastDockHeight = nextHeight;
        root.style.setProperty('--music-dock-height', nextHeight);
      }
    };
    const scheduleSyncDockHeight = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncDockHeight();
      });
    };
    syncDockHeight();
    window.addEventListener('resize', scheduleSyncDockHeight);
    window.addEventListener('orientationchange', scheduleSyncDockHeight);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleSyncDockHeight);
      window.removeEventListener('orientationchange', scheduleSyncDockHeight);
      root.style.setProperty('--music-dock-height', '0px');
    };
  }, [hasActivePlayer, localOnly]);

  // Publish --music-passive-banner-height exclusively for Music Hub scroll/toast/batch-bar clearance
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const dock = dockRef.current;
    if (!inMusicHub || !showPullBanner || hasActivePlayer || !dock) {
      root.style.setProperty('--music-passive-banner-height', '0px');
      return;
    }
    let lastHeight = -1;
    let rafId = 0;
    const syncPassiveHeight = () => {
      const height = Math.ceil(dock.getBoundingClientRect().height);
      if (height !== lastHeight) {
        lastHeight = height;
        root.style.setProperty('--music-passive-banner-height', height > 0 ? `${height}px` : '0px');
      }
    };
    const scheduleSyncPassiveHeight = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncPassiveHeight();
      });
    };
    syncPassiveHeight();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleSyncPassiveHeight);
    observer?.observe(dock);
    window.addEventListener('resize', scheduleSyncPassiveHeight);
    window.addEventListener('orientationchange', scheduleSyncPassiveHeight);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleSyncPassiveHeight);
      window.removeEventListener('orientationchange', scheduleSyncPassiveHeight);
      root.style.setProperty('--music-passive-banner-height', '0px');
    };
  }, [hasActivePlayer, inMusicHub, showPullBanner]);

  const localCover = useMusicPlayerCover(visible && !isRemote ? currentEntry : null, language, localOnly);

  // Continuous 1:1 gestures MUST stay above all early returns (Rules of Hooks!).
  useEffect(() => {
    const card = mobileCardRef.current;
    const inner = mobileCardInnerRef.current;
    if (!visible || !hasActivePlayer || !card || !inner || localOnly) return;

    const xSpring = new SpringController(0, (px) => {
      inner.style.transform = px === 0 ? '' : `translate3d(${px.toFixed(2)}px, 0, 0)`;
    });
    const yVelocity = new VelocityTracker(100, 80);
    const xVelocity = new VelocityTracker(100, 80);

    let activeTouchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lockAxis: 'none' | 'x' | 'y' | 'rejected' = 'none';
    let armedDir: -1 | 0 | 1 = 0;
    let rawDx = 0;
    let rawDy = 0;

    const emitNpDrag = (detail: {
      phase: 'start' | 'move' | 'end' | 'cancel';
      offsetY: number;
      velocityY: number;
    }) => {
      window.dispatchEvent(new CustomEvent('imagex:music-np-drag', { detail }));
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX < 24 || isEdgeBackZone(touch.clientX)) return;
      const targetEl = e.target as Element | null;
      if (targetEl?.closest?.('.music-slot-wrap, input[type="range"], [role="slider"]')) return;
      if (xSpring.isAnimating()) xSpring.stop();
      activeTouchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
      lockAxis = 'none';
      armedDir = 0;
      rawDx = 0;
      rawDy = 0;
      yVelocity.reset();
      xVelocity.reset();
      yVelocity.add(touch.clientY, e.timeStamp);
      xVelocity.add(touch.clientX, e.timeStamp);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (activeTouchId === null || e.touches.length !== 1) {
        if (activeTouchId !== null && e.touches.length > 1) {
          if (lockAxis === 'y') emitNpDrag({ phase: 'cancel', offsetY: 0, velocityY: 0 });
          activeTouchId = null;
          lockAxis = 'none';
          xSpring.animateTo(0, { config: SPRING_PRESETS.bouncy });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== activeTouchId) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (lockAxis === 'none') {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (Math.abs(dy) >= Math.abs(dx) * 1.15 && dy < 0) {
          lockAxis = 'y';
          suppressMobileClickUntilRef.current = performance.now() + 500;
          emitNpDrag({ phase: 'start', offsetY: 0, velocityY: 0 });
        } else if (Math.abs(dx) > Math.abs(dy) * 1.15) {
          lockAxis = 'x';
          suppressMobileClickUntilRef.current = performance.now() + 500;
        } else {
          lockAxis = 'rejected';
          return;
        }
      }

      if (lockAxis === 'rejected') return;
      rawDx = dx;
      rawDy = dy;

      if (lockAxis === 'x') {
        xVelocity.add(t.clientX, e.timeStamp);
        xSpring.set(rubberBand(dx, 92, 0.7));
        const nextDir: -1 | 0 | 1 = dx <= -52 ? 1 : dx >= 52 ? -1 : 0;
        if (nextDir !== 0 && nextDir !== armedDir) {
          triggerHaptic('tick');
        }
        armedDir = nextDir;
      } else if (lockAxis === 'y') {
        yVelocity.add(t.clientY, e.timeStamp);
        emitNpDrag({ phase: 'move', offsetY: Math.min(0, dy), velocityY: 0 });
      }
    };

    const finish = (releaseTs: number, cancelled: boolean) => {
      if (activeTouchId === null) return;
      const axis = lockAxis;
      const dx = rawDx;
      const dy = rawDy;
      const vx = cancelled ? 0 : xVelocity.getVelocity(releaseTs);
      const vy = cancelled ? 0 : yVelocity.getVelocity(releaseTs);
      activeTouchId = null;
      lockAxis = 'none';
      armedDir = 0;

      if (axis === 'x' || axis === 'y') {
        suppressMobileClickUntilRef.current = performance.now() + 450;
      }

      if (axis === 'x') {
        const shouldNext = !cancelled && decideDragCommit({
          distancePx: Math.max(0, -dx),
          velocityPxPerMs: Math.max(0, -vx),
          distanceThresholdPx: 52,
          flickDistancePx: 26,
          flickVelocityPxPerMs: 0.42,
        });
        const shouldPrev = !cancelled && decideDragCommit({
          distancePx: Math.max(0, dx),
          velocityPxPerMs: Math.max(0, vx),
          distanceThresholdPx: 52,
          flickDistancePx: 26,
          flickVelocityPxPerMs: 0.42,
        });
        xSpring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.bouncy });
        if (shouldNext) {
          triggerHaptic('confirm');
          musicTransport.next();
        } else if (shouldPrev) {
          triggerHaptic('confirm');
          musicTransport.previous(0);
        }
      } else if (axis === 'y') {
        if (cancelled) {
          emitNpDrag({ phase: 'cancel', offsetY: 0, velocityY: 0 });
        } else {
          emitNpDrag({ phase: 'end', offsetY: Math.min(0, dy), velocityY: vy });
        }
      } else {
        xSpring.animateTo(0, { config: SPRING_PRESETS.bouncy });
      }
    };

    const onTouchEnd = (e: TouchEvent) => finish(e.timeStamp, false);
    const onTouchCancel = (e: TouchEvent) => finish(e.timeStamp, true);

    card.addEventListener('touchstart', onTouchStart, { passive: true });
    card.addEventListener('touchmove', onTouchMove, { passive: true });
    card.addEventListener('touchend', onTouchEnd, { passive: true });
    card.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      if (lockAxis === 'y') {
        emitNpDrag({ phase: 'cancel', offsetY: 0, velocityY: 0 });
      }
      xSpring.stop();
      card.removeEventListener('touchstart', onTouchStart);
      card.removeEventListener('touchmove', onTouchMove);
      card.removeEventListener('touchend', onTouchEnd);
      card.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [visible, hasActivePlayer, localOnly]);

  if (!visible) return null;

  if (!currentEntry && !isRemote && showPullBanner && activeRemoteDevice) {
    return (
      <div
        ref={dockRef}
        role="region"
        aria-label={t.connect.title}
        className={`music-player music-passive-banner ${dockPosition} z-30 pointer-events-none`}
        style={{ bottom: dockBottom }}
      >
        <div className="music-pull-banner-glass pointer-events-auto max-w-xl mx-auto pl-3.5 pr-1.5 py-1.5 rounded-2xl border border-[var(--tl-accent-border,rgba(56,189,248,0.4))] flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2 min-w-0 truncate">
            <Laptop2 size={15} className="text-[var(--music-accent-strong)] shrink-0" />
            <span className="truncate">{t.connect.pullBannerPrefix.replace('{device}', activeRemoteDevice.label)}</span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0 ml-auto">
            <button
              type="button"
              onClick={() => void musicConnectClient.sendRemoteCommand(activeRemoteDevice.device_id, 'pull_request')}
              className="min-h-[44px] sm:min-h-[32px] px-3 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--tl-surface-elevated,#151e30)]"
            >
              {t.connect.listenHereBtn}
            </button>
            <button
              type="button"
              onClick={() => setConnectState('remote_controlling', activeRemoteDevice.device_id, activeRemoteDevice.label)}
              className="min-h-[44px] sm:min-h-[32px] px-3 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.3))] text-[var(--tl-text-primary,#f1f5f9)] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
            >
              {t.connect.controlRemoteBtn}
            </button>
            <button
              type="button"
              onClick={() => setDismissedRemoteDeviceId(activeRemoteDevice.device_id)}
              aria-label={t.connect.dismissPullBanner}
              title={t.connect.dismissPullBanner}
              className="min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!currentEntry && !isRemote) return null;

  const isEn = language === 'en-US';
  const remoteLabel = controlledDevice?.label || remoteDeviceName || t.connect.title;
  const disconnectLabel = isEn ? 'Disconnect' : 'Desconectar';
  const remoteConnectedTitle = isEn
    ? `Connected to ${remoteLabel}`
    : `Conectado a ${remoteLabel}`;
  const remoteWaitingText = isEn
    ? 'Waiting for device status...'
    : 'Aguardando estado do dispositivo...';
  const remoteIdleText = isEn ? 'No active track' : 'Nenhuma faixa ativa';

  const effectiveStatus = isRemote
    ? controlledDevice?.is_playing
      ? 'playing'
      : 'paused'
    : status;
  const isPlaying = effectiveStatus === 'playing';
  const playPending = !isRemote && (status === 'resolving' || status === 'buffering');
  const isSpoken = !isRemote && Boolean(currentEntry && (currentEntry.kind === 'episode' || currentEntry.kind === 'chapter'));
  const recId = !isRemote ? currentEntry?.recording_id : null;
  const isLiked = Boolean(recId && likedTracks[recId]);
  const hasOfflineCopy =
    !isRemote &&
    playbackSource !== 'offline_blob' &&
    hasMatchingOfflineCopy(currentEntry, { recordings, offlineIndex, podcastEpisodes });
  const isEffectiveOffline = localOnly || offlineModeManual || !isOnline;

  const effectiveDurationSec = isRemote ? (controlledDevice?.duration_sec ?? null) : durationSec;
  const effectiveTimeSec = isRemote
    ? resolveRemoteProgressSec(controlledDevice, remoteNowMs)
    : currentTimeSec;
  const effectiveVolume = isRemote
    ? typeof controlledDevice?.volume === 'number'
      ? controlledDevice.volume
      : 0.9
    : volume;
  const effectiveMuted = isRemote ? Boolean(controlledDevice?.muted) : muted;
  const volumeCaps = resolveMusicVolumeCapabilities({
    isRemote,
    dspActive: needsWebAudioDsp(
      { eqEnabled, eqBands, monoAudio, balance, loudnessMode },
      crossfadeSeconds,
      immersiveSpectrum,
      isIosWebKit(),
    ),
  });
  const effectiveShuffle = isRemote ? Boolean(controlledDevice?.shuffle) : shuffle;
  const effectiveRepeat = isRemote ? (controlledDevice?.repeat || 'off') : repeat;

  const progressPct =
    effectiveDurationSec && effectiveDurationSec > 0
      ? Math.min(100, (effectiveTimeSec / effectiveDurationSec) * 100)
      : 0;

  const displayTitle = isRemote
    ? controlledDevice?.current_title || remoteConnectedTitle
    : currentEntry!.version_tag
      ? `${currentEntry!.title} (${currentEntry!.version_tag})`
      : currentEntry!.title;

  const displayArtist = isRemote
    ? controlledDevice?.current_title
      ? controlledDevice.current_artist || remoteLabel
      : controlledDevice
        ? remoteIdleText
        : remoteWaitingText
    : currentEntry!.artist_display;

  const dockArtistCredits = isRemote
    ? (controlledDevice?.current_title && controlledDevice.current_artist
        ? parseArtistDisplayFallback(controlledDevice.current_artist).all
        : [])
    : resolveEntryArtistCredits(currentEntry, recordings, savedArtists).all;
  const dockArtistLinksDisabled =
    localOnly || safeModeEnabled || isSpoken || (isRemote && !controlledDevice?.current_title);

  const coverCandidates = isRemote
    ? dedupeCoverCandidates([controlledDevice?.cover_url || null])
    : dedupeCoverCandidates([localCover]);

  if (localOnly && currentEntry) return (
    <section aria-label={pt.playerRegionLabel} className="music-player shrink-0 fixed z-30 inset-x-0 bottom-0 glass-panel border-t border-border px-3 pb-[max(0.5rem,env(safe-area-inset-bottom,0px))]">
      <div className="max-w-xl mx-auto pt-2">
        <div className="flex items-center justify-center gap-2">
          {localCover && <MusicCoverMosaic covers={coverCandidates} alt="" sizeClass="w-9 h-9" roundedClass="rounded-lg" iconSize={16} />}
          <p className="text-sm font-semibold truncate">{displayTitle}</p>
          <button type="button" aria-label={labT.closePlayer} onClick={dismissPlayer}
            className="w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-full hover:bg-surface-hover">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <MusicTransport
          compact status={effectiveStatus} currentTimeSec={effectiveTimeSec} durationSec={effectiveDurationSec}
          shuffle={effectiveShuffle} repeat={effectiveRepeat} labels={{ ...pt, seek: t.albumDownload.seek }}
          onTogglePlay={() => musicTransport.togglePlay()} onPrevious={() => musicTransport.previous(currentTimeSec)}
          onNext={() => musicTransport.next()} onSeek={(sec) => musicTransport.seek(sec)}
          onToggleShuffle={() => musicTransport.toggleShuffle()} onCycleRepeat={() => musicTransport.cycleRepeat()}
        />
      </div>
    </section>
  );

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

  const handleOpenOrigin = () => {
    if (isRemote) {
      setNowPlayingOpen(true);
      return;
    }
    navigateToView('music-lab');
    const ref = currentEntry?.ref;
    if (currentEntry?.kind === 'song' && (ref?.kind === 'song' || currentEntry.recording_id)) {
      const remote = ref?.kind === 'song' && ref.provider !== 'device';
      navigateMusicRoute({
        screen: 'song', scope: remote ? 'remote' : 'device', provider: remote ? ref.provider : undefined,
        id: remote ? ref.id : currentEntry.recording_id ?? ref?.id,
      });
    } else if (currentEntry?.kind === 'episode' && ref?.kind === 'episode') {
      navigateMusicRoute({ screen: 'episode', scope: 'remote', provider: ref.provider, id: ref.id });
    } else {
      setNowPlayingOpen(true);
    }
  };

  const handleCloseOrDisconnect = () => {
    setShowMoreMenu(false);
    setShowTelemetry(false);
    if (isRemote) {
      if (controlledDevice?.is_playing) {
        setMinimizedToNotificationCenter(true);
        return;
      }
      setNowPlayingOpen(false);
      setConnectState('local', null, null);
      return;
    }
    if (status === 'playing' || status === 'buffering' || status === 'resolving') {
      setMinimizedToNotificationCenter(true);
      return;
    }
    musicConnectClient.clearAwaitingGesture();
    dismissPlayer();
  };

  const supportsDocPip =
    typeof window !== 'undefined' &&
    'documentPictureInPicture' in window;

  return (
    <div
      ref={dockRef}
      role="region"
      aria-label={pt.playerRegionLabel}
      className={`music-player ${dockPosition} left-0 md:left-[var(--app-sidebar-width,0px)] right-0 z-30 pointer-events-none md:transition-[left] md:duration-300`}
      style={{ bottom: dockBottom }}
    >
      {/* Remote Control Banner (U8 Connect) */}
      {isRemote && (
        <div className="pointer-events-auto mx-2 sm:mx-auto sm:w-[calc(100%-1rem)] md:w-[calc(100%-var(--app-desktop-shell-gutter,16px)*2)] sm:max-w-[var(--app-desktop-shell-max-width,1810px)] mb-1 px-3 py-1.5 rounded-t-xl bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] text-xs font-bold flex flex-wrap items-center justify-center gap-2.5">
          <span>{pt.listeningOnDevice.replace('{device}', remoteLabel)}</span>
          <div className="flex items-center gap-1.5">
            {remoteDeviceId && (
              <button
                type="button"
                onClick={() => {
                  void musicConnectClient.sendRemoteCommand(remoteDeviceId, 'pull_request');
                }}
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--tl-accent-contrast, #0b0f19) 16%, transparent)',
                  color: 'var(--tl-accent-contrast, #0b0f19)',
                }}
                className="min-h-[36px] sm:min-h-[28px] px-3 py-1 rounded-full hover:opacity-90 text-xs sm:text-[11px] font-extrabold transition-opacity"
              >
                {t.connect.listenHereBtn}
              </button>
            )}
            <button
              type="button"
              onClick={() => setConnectState('local', null, null)}
              style={{
                borderColor: 'color-mix(in srgb, var(--tl-accent-contrast, #0b0f19) 32%, transparent)',
                color: 'var(--tl-accent-contrast, #0b0f19)',
              }}
              className="min-h-[36px] sm:min-h-[28px] px-3 py-1 rounded-full border hover:opacity-90 text-xs sm:text-[11px] font-bold transition-opacity"
            >
              {disconnectLabel}
            </button>
          </div>
        </div>
      )}

      {/* Pull Banner when another LAN device is playing while local is paused */}
      {showPullBanner && activeRemoteDevice && (
        <div className="music-pull-banner-glass pointer-events-auto mx-2 sm:mx-4 mb-1.5 pl-3 pr-1.5 py-1.5 rounded-2xl border border-[var(--tl-accent-border,rgba(56,189,248,0.4))] flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2 min-w-0 truncate">
            <Laptop2 size={14} className="text-[var(--music-accent-strong)] shrink-0" />
            <span className="truncate">{t.connect.pullBannerPrefix.replace('{device}', activeRemoteDevice.label)}</span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0 ml-auto">
            <button
              type="button"
              onClick={() => void musicConnectClient.sendRemoteCommand(activeRemoteDevice.device_id, 'pull_request')}
              className="min-h-[44px] sm:min-h-[32px] px-3 py-1 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
            >
              {t.connect.listenHereBtn}
            </button>
            <button
              type="button"
              onClick={() => setConnectState('remote_controlling', activeRemoteDevice.device_id, activeRemoteDevice.label)}
              className="min-h-[44px] sm:min-h-[32px] px-3 py-1 rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.3))] text-[var(--tl-text-primary,#f1f5f9)] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
            >
              {t.connect.controlRemoteBtn}
            </button>
            <button
              type="button"
              onClick={() => setDismissedRemoteDeviceId(activeRemoteDevice.device_id)}
              aria-label={t.connect.dismissPullBanner}
              title={t.connect.dismissPullBanner}
              className="min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* Autoplay-blocked Incoming Handoff Banner (`awaiting_gesture`, U8) */}
      {connectUi.awaitingGesture && (
        <div
          style={{
            backgroundColor: 'color-mix(in srgb, var(--tl-surface-elevated, #111827) 90%, var(--tl-accent, #38bdf8) 10%)',
            borderColor: 'var(--tl-accent-border, rgba(56,189,248,0.45))',
            color: 'var(--tl-text-primary, #f1f5f9)',
          }}
          className="pointer-events-auto mx-2 sm:mx-4 mb-1.5 px-3 py-2 rounded-xl border backdrop-blur-xl shadow-lg flex items-center justify-between gap-2 text-xs"
        >
          <span className="font-semibold">{t.connect.awaitingGestureMsg}</span>
          <button
            type="button"
            onClick={() => {
              musicConnectClient.clearAwaitingGesture();
              setPlaying(true);
            }}
            className="h-7 px-3 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] font-extrabold inline-flex items-center justify-center shrink-0"
          >
            {pt.play}
          </button>
        </div>
      )}

      {/* Subtle Official YouTube Fallback Status Strip (Etapa 2) */}
      {!isRemote && currentEntry && youtubeEmbedFallback?.entryId === currentEntry.entry_id && (
        <div
          style={{
            backgroundColor: 'color-mix(in srgb, var(--tl-surface-elevated, #111827) 92%, var(--tl-accent, #38bdf8) 8%)',
            borderColor: 'var(--tl-accent-border, rgba(56,189,248,0.35))',
            color: 'var(--tl-text-primary, #f1f5f9)',
          }}
          className="pointer-events-auto mx-2 sm:mx-4 mb-1.5 px-3 py-1.5 rounded-xl border backdrop-blur-xl shadow-md flex items-center justify-between gap-2 text-xs"
        >
          <span className="font-medium truncate">{pt.youtubeFallbackActiveBanner}</span>
          {!nowPlayingOpen && (
            <button
              type="button"
              onClick={() => setNowPlayingOpen(true)}
              className="h-6 px-2.5 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] font-bold inline-flex items-center justify-center shrink-0 text-[11px]"
            >
              {pt.youtubeFallbackReopenVideo}
            </button>
          )}
        </div>
      )}

      {/* Non-blocking Offline / Stall & Auto-Reconnect Banner (Plan 3 §4.2) */}
      {!isRemote && currentEntry && youtubeEmbedFallback?.entryId !== currentEntry.entry_id && (() => {
        const isOfflineNoCopyError = errorCode === 'offline_unavailable';
        const isLocalBlobError = errorCode === 'offline_blob_error';
        const isNetworkOfflineError = errorCode === 'stream_network_offline';
        const specificServerMessage =
          errorCode === 'stream_bot_check'
            ? pt.streamBotCheckBanner
            : errorCode === 'stream_rate_limited'
              ? pt.streamRateLimitedBanner
              : errorCode === 'stream_geo_blocked'
                ? pt.streamGeoBlockedBanner
                : errorCode === 'stream_age_restricted'
                  ? pt.streamAgeRestrictedBanner
                  : errorCode === 'stream_private_or_members'
                    ? pt.streamPrivateOrMembersBanner
                    : errorCode === 'stream_premium_or_drm'
                      ? pt.streamPremiumOrDrmBanner
                      : errorCode === 'stream_track_unavailable' ||
                          errorCode === 'track_not_found' ||
                          errorCode === 'invalid_stream_id'
                        ? pt.streamTrackUnavailableBanner
                        : errorCode === 'stream_not_ready'
                          ? pt.streamNotReadyBanner
                          : errorCode === 'music_unclassified_in_safe_mode'
                            ? pt.streamSafeModeBlockedBanner
                            : errorCode === 'lan_token_required' || errorCode === 'stream_access_denied'
                              ? pt.streamAuthRequiredBanner
                              : errorCode === 'stream_identity_mismatch' ||
                                  errorCode === 'stream_audio_unavailable' ||
                                  errorCode === 'stream_upstream_failed' ||
                                  errorCode === 'stream_url_expired' ||
                                  errorCode === 'invalid_stream_url' ||
                                  errorCode === 'unsafe_stream_url' ||
                                  errorCode === 'stream_redirect_missing_location' ||
                                  errorCode === 'stream_too_many_redirects'
                                ? pt.streamUpstreamErrorBanner
                                : null;
        const isStallOrStreamError = Boolean(
          stalledSince ||
            reconnectExhausted ||
            (status === 'error' && errorCode !== null),
        );
        const shouldShow =
          isOfflineNoCopyError ||
          isLocalBlobError ||
          isNetworkOfflineError ||
          Boolean(specificServerMessage) ||
          isStallOrStreamError;
        if (!shouldShow) return null;

        const bannerKey = `${currentEntry.entry_id}:${errorCode ?? (isEffectiveOffline ? 'offline_stall' : 'stall')}:${reconnectExhausted ? 'x' : 'a'}`;
        if (dismissedBannerKey === bannerKey) return null;

        const showCalmOffline =
          !specificServerMessage &&
          (isOfflineNoCopyError ||
            isNetworkOfflineError ||
            (isEffectiveOffline && !isLocalBlobError && playbackSource !== 'offline_blob'));
        const isFatal =
          isLocalBlobError ||
          isNetworkOfflineError ||
          Boolean(specificServerMessage) ||
          reconnectExhausted ||
          (status === 'error' && !isOfflineNoCopyError);
        const tintHex = showCalmOffline
          ? '#64748b'
          : isFatal
            ? '#f43f5e'
            : '#f59e0b';
        const messageText = isLocalBlobError
          ? pt.offlineBannerLocalError
          : isOfflineNoCopyError
            ? pt.offlineBannerNoCopy
            : specificServerMessage
              ? specificServerMessage
              : showCalmOffline
                ? pt.offlineBannerServerUnreachable
                : isFatal
                  ? pt.stalledBannerExhausted
                  : reconnectAttempt > 0
                    ? pt.stalledBannerAttempt
                        .replace('{attempt}', String(reconnectAttempt))
                        .replace('{max}', String(reconnectMaxAttempts))
                    : pt.stalledBanner;
        return (
          <div
            role={showCalmOffline ? 'status' : 'alert'}
            style={{
              backgroundColor: `color-mix(in srgb, var(--tl-surface-elevated, #111827) 90%, ${tintHex} 10%)`,
              borderColor: `color-mix(in srgb, ${tintHex} 42%, var(--tl-border, rgba(148,163,184,0.25)))`,
              color: 'var(--tl-text-primary, #f1f5f9)',
            }}
            className="pointer-events-auto mx-2 sm:mx-4 mb-1.5 px-3 py-2 rounded-xl border backdrop-blur-xl shadow-lg flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <span className="inline-flex items-center gap-1.5 font-semibold leading-tight min-w-0">
              {showCalmOffline ? (
                <WifiOff size={14} className="text-[var(--tl-text-secondary,#94a3b8)] shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle size={14} style={{ color: `color-mix(in srgb, ${tintHex} 78%, var(--tl-text-primary, #f1f5f9))` }} className="shrink-0" aria-hidden="true" />
              )}
              <span className="truncate sm:whitespace-normal">{messageText}</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5 ml-auto">
              {!isOfflineNoCopyError && (
                <button
                  type="button"
                  onClick={() => {
                    setDismissedBannerKey(null);
                    requestManualRetry();
                  }}
                  style={{
                    backgroundColor: `color-mix(in srgb, ${tintHex} 22%, var(--tl-surface, #0f172a))`,
                    borderColor: `color-mix(in srgb, ${tintHex} 40%, transparent)`,
                  }}
                  className="music-tier1 min-h-[44px] sm:min-h-[28px] px-3 rounded-full border font-bold inline-flex items-center justify-center leading-tight transition-colors hover:brightness-110"
                >
                  {t.retry}
                </button>
              )}
              {hasOfflineCopy && (
                <button
                  type="button"
                  onClick={() => {
                    setStalledSince(null);
                    setDismissedBannerKey(null);
                    if (typeof window !== 'undefined') {
                      window.dispatchEvent(new CustomEvent('imagex:music-reload-offline'));
                    }
                  }}
                  style={{
                    backgroundColor: 'color-mix(in srgb, #10b981 22%, var(--tl-surface, #0f172a))',
                    borderColor: 'color-mix(in srgb, #10b981 42%, transparent)',
                  }}
                  className="music-tier1 min-h-[44px] sm:min-h-[28px] px-3 rounded-full border font-bold inline-flex items-center justify-center leading-tight transition-colors hover:brightness-110"
                >
                  {pt.playOfflineCopy}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setStalledSince(null);
                  setDismissedBannerKey(null);
                  nextTrack(false);
                }}
                style={{
                  backgroundColor: 'var(--tl-surface-hover, rgba(148,163,184,0.16))',
                  borderColor: 'var(--tl-border, rgba(148,163,184,0.28))',
                }}
                className="music-tier1 min-h-[44px] sm:min-h-[28px] px-3 rounded-full border font-bold inline-flex items-center justify-center gap-1 leading-tight transition-colors hover:brightness-110"
              >
                <SkipForward size={12} aria-hidden="true" />
                {pt.skipTrack}
              </button>
              <button
                type="button"
                onClick={() => setDismissedBannerKey(bannerKey)}
                aria-label={pt.dismissBanner}
                title={pt.dismissBanner}
                className="music-tier1 min-w-[44px] min-h-[44px] sm:min-w-[28px] sm:min-h-[28px] rounded-full border border-transparent inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/10"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })()}

      {/* Telemetry Popover */}
      {!isRemote && showTelemetry && activeTelemetry && (
        <div className="pointer-events-auto max-w-md ml-auto mr-4 mb-2">
          <MusicTelemetryBadge telemetry={activeTelemetry} labels={labT} />
        </div>
      )}

      {/* MOBILE FLOATING MINI-PLAYER (< 640px, 60px tall, `[♡ 44px]` in >= 360px + Close ×) */}
      <div
        ref={mobileCardRef}
        data-music-wave-host="player-mobile"
        className="music-player-mobile-card relative overflow-x-clip pointer-events-auto sm:hidden mx-2 mb-1.5 h-[60px] rounded-2xl backdrop-blur-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.25))] shadow-card-elevated flex flex-col justify-between"
        style={{
          touchAction: 'none',
          backgroundColor: 'color-mix(in srgb, var(--tl-surface-elevated, #151e30) 95%, transparent)',
        }}
      >
        <div ref={mobileCardInnerRef} className="relative z-10 flex-1 px-2 flex items-center gap-2 min-w-0 will-change-transform">
          <button
            type="button"
            onClick={() => {
              if (performance.now() < suppressMobileClickUntilRef.current) return;
              setNowPlayingOpen(true);
            }}
            className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
          >
            <div className="w-10 h-10 min-[360px]:w-11 min-[360px]:h-11 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
              {isRemote && coverCandidates.length === 0 ? (
                renderRemoteDeviceGlyph(controlledDevice?.kind, 18)
              ) : (
                <MusicCoverMosaic
                  covers={coverCandidates}
                  alt={displayTitle}
                  roundedClass="rounded-lg"
                />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                {displayTitle}
              </p>
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                {playPending ? t.loading : displayArtist}
              </p>
            </div>
          </button>

          {/* [♡ 44px] visible at >= 360px (hidden on 320-359px ultra-compact or remote mode) */}
          {!isRemote && !isSpoken && (
            <span className="music-slot-wrap hidden min-[360px]:inline-flex">
              <MusicLikeButton
                onClick={handleToggleLike}
                aria-pressed={isLiked}
                aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                iconSize={18}
                className="w-11 h-11 !hidden min-[360px]:!inline-flex"
                shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
              />
            </span>
          )}

          <span className="music-slot-wrap">
            <MusicPlayButton
              onClick={() => musicTransport.togglePlay()}
              busy={playPending}
              aria-label={playPending ? `${t.loading} ${pt.pause}` : isPlaying ? pt.pause : pt.play}
              className="w-11 h-11"
              iconSize={20}
              aria-pressed={isPlaying || playPending}
            />
          </span>

          <span className="music-slot-wrap">
            <button
              type="button"
              onClick={handleCloseOrDisconnect}
              aria-label={isRemote ? disconnectLabel : labT.closePlayer}
              title={isRemote ? disconnectLabel : labT.closePlayer}
              className="music-tier1 border border-transparent w-11 h-11 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-rose-400 shrink-0 transition-colors"
            >
              <X size={16} />
            </button>
          </span>
        </div>

        {/* Inset rounded progress hairline inside card (never escapes rounded-2xl corners) */}
        <div className="relative z-10 mx-3 mb-[2px] h-[2.5px] shrink-0 overflow-hidden rounded-full bg-[var(--tl-surface-hover,rgba(148,163,184,0.22))]">
          <div
            className="h-full rounded-full bg-[var(--tl-accent,#38bdf8)] transition-[width] duration-150"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {/* DESKTOP FLOATING DOCK (>= 640px, 78px, container-query responsive 3-zone layout with 0px overlap) */}
      <div className="music-dock-cq hidden sm:block w-[calc(100%-1rem)] md:w-[calc(100%-var(--app-desktop-shell-gutter,16px)*2)] max-w-[var(--app-desktop-shell-max-width,1810px)] mx-auto mb-2">
        <div
          data-music-wave-host="player-desktop"
          className="music-dock-bar relative pointer-events-auto rounded-2xl backdrop-blur-2xl border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] shadow-[0_14px_38px_rgba(0,0,0,0.55)]"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--tl-surface-elevated, #111827) 95%, transparent)',
          }}
        >
          {/* Left: Cover + Title/Artist + adjacent Like heart */}
          <div className="music-dock-left relative z-10">
            <button
              type="button"
              onClick={() => setNowPlayingOpen(true)}
              className="music-dock-art rounded-xl overflow-hidden border border-[var(--tl-border,rgba(148,163,184,0.16))] bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center relative group transition-transform duration-200 hover:scale-[1.03]"
              aria-label={pt.expandNowPlaying}
            >
              {isRemote && coverCandidates.length === 0 ? (
                renderRemoteDeviceGlyph(controlledDevice?.kind, 22)
              ) : (
                <MusicCoverMosaic
                  covers={coverCandidates}
                  alt={displayTitle}
                  roundedClass="rounded-xl"
                />
              )}
              <span className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white">
                <ChevronUp size={18} />
              </span>
            </button>

            <div className="music-dock-meta max-w-[210px] lg:max-w-[250px]">
              <button
                type="button"
                onClick={handleOpenOrigin}
                className="block text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] hover:underline truncate max-w-full text-left"
              >
                {displayTitle}
              </button>
              <div className="flex items-center gap-1.5 text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate mt-0.5">
                <MusicArtistLinks
                  credits={dockArtistCredits}
                  fallbackText={displayArtist}
                  mode="inline"
                  hitSize="dock"
                  disabled={dockArtistLinksDisabled}
                  className="min-w-0 flex-1"
                />
                <span className="music-dock-badge inline-flex items-center gap-1 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] text-[var(--tl-text-primary,#f1f5f9)]">
                  {isRemote ? (
                    <>
                      <Laptop2 size={10} className="text-[var(--music-accent-strong)]" />
                      Connect
                    </>
                  ) : playbackSource === 'offline_blob' ? (
                    <>
                      <WifiOff size={10} className="text-emerald-400" />
                      {t.offlineBadge}
                    </>
                  ) : (
                    <>
                      <Radio size={10} className="text-sky-400" />
                      Stream
                    </>
                  )}
                </span>
              </div>
            </div>

            {!isRemote && !isSpoken && (
              <span className="music-slot-wrap music-dock-like">
                <MusicLikeButton
                  onClick={handleToggleLike}
                  aria-pressed={isLiked}
                  aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                  iconSize={17}
                  className="w-full h-full"
                  shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                />
              </span>
            )}
          </div>

          {/* Center: Transport + Magnetic Scrubber */}
          <div className="music-dock-center relative z-10">
            <MusicTransport
              status={effectiveStatus}
              isSpoken={isSpoken}
              currentTimeSec={effectiveTimeSec}
              durationSec={effectiveDurationSec}
              bufferedSec={isRemote ? undefined : (playbackSource === 'offline_blob' ? (effectiveDurationSec ?? bufferedSec) : bufferedSec)}
              shuffle={effectiveShuffle}
              repeat={effectiveRepeat}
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
          </div>

          {/* Right: Container-query responsive primary controls + More popover + Expand + Close × */}
          <div className="music-dock-right relative z-10">
            {!isRemote && !isSpoken && (
              <span className="music-slot-wrap dock-ctl-lyrics inline-flex">
                <button
                  type="button"
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: true } }),
                    )
                  }
                  aria-label={pt.tabLyrics}
                  title={pt.tabLyrics}
                  className="music-tier1 border border-transparent flex w-8 h-8 rounded-full items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors"
                >
                  <Mic2 size={15} />
                </button>
              </span>
            )}

            <span className="music-slot-wrap dock-ctl-queue inline-flex">
              <button
                type="button"
                onClick={() => setNowPlayingOpen(true)}
                aria-label={pt.tabQueue}
                title={pt.tabQueue}
                className="music-tier1 border border-transparent w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors"
              >
                <ListMusic size={16} />
              </button>
            </span>

            <span className="music-slot-wrap dock-ctl-devices inline-flex">
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
                aria-label={t.connect.title}
                title={t.connect.title}
                className={`music-tier1 border border-transparent flex w-8 h-8 rounded-full items-center justify-center transition-colors ${
                  connectMode === 'remote_controlling'
                    ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                    : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                }`}
              >
                <Laptop2 size={16} />
              </button>
            </span>

            <div className="dock-vol-group">
              <span className="music-slot-wrap">
                <button
                  type="button"
                  onClick={() => {
                    if (volumeCaps.useHaptics) triggerHaptic('confirm');
                    musicTransport.toggleMute();
                  }}
                  aria-label={effectiveMuted ? pt.unmute : pt.mute}
                  className="music-tier1 border border-transparent w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors"
                >
                  {effectiveMuted || (!volumeCaps.hardwareVolumeOnly && effectiveVolume === 0) ? (
                    <VolumeX size={16} />
                  ) : (
                    <Volume2 size={16} />
                  )}
                </button>
              </span>
              {volumeCaps.supportsSlider && (
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={effectiveMuted ? 0 : effectiveVolume}
                  onChange={(e) => musicTransport.setVolume(Number(e.target.value))}
                  aria-label="Volume"
                  style={
                    {
                      '--vol-pct': `${Math.round(Math.max(0, Math.min(1, effectiveMuted ? 0 : effectiveVolume)) * 100)}%`,
                    } as React.CSSProperties
                  }
                  className="dock-vol-slider cursor-pointer"
                />
              )}
            </div>

            {/* Compact More Controls Popover (auto-surfaces any container-hidden controls + Context, EQ, Sleep Timer, PiP, Telemetry) */}
            <div ref={moreMenuRef} className="relative">
              <span className="music-slot-wrap">
                <button
                  type="button"
                  onClick={() => setShowMoreMenu((v) => !v)}
                  aria-expanded={showMoreMenu}
                  aria-label={t.moreOptions}
                  title={t.moreOptions}
                  className={`music-tier1 border border-transparent w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
                    showMoreMenu || contextPanelOpen || (!isRemote && sleepTimerMode !== 'off')
                      ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
                      : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]'
                  }`}
                >
                  <MoreHorizontal size={16} />
                </button>
              </span>

              {showMoreMenu && (
                <div className="absolute right-0 bottom-11 w-56 rounded-xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] shadow-2xl p-1.5 z-50 text-xs">
                  {/* Container-query overflow volume slider when dock is compact */}
                  <div className="dock-more-item-volume items-center gap-2 px-2.5 py-2 border-b border-[var(--tl-border,rgba(148,163,184,0.16))] mb-1">
                    <button
                      type="button"
                      onClick={() => {
                        if (volumeCaps.useHaptics) triggerHaptic('confirm');
                        musicTransport.toggleMute();
                      }}
                      aria-label={effectiveMuted ? pt.unmute : pt.mute}
                      className="shrink-0 w-8 h-8 rounded-full inline-flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      {effectiveMuted || (!volumeCaps.hardwareVolumeOnly && effectiveVolume === 0) ? (
                        <VolumeX size={14} />
                      ) : (
                        <Volume2 size={14} />
                      )}
                    </button>
                    {volumeCaps.hardwareVolumeOnly ? (
                      <span className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] truncate">
                        {effectiveMuted
                          ? isEn
                            ? 'Muted (tap to unmute)'
                            : 'Silenciado (toque p/ ativar)'
                          : volumeCaps.platform === 'ios_pwa'
                            ? isEn
                              ? 'Device buttons (iOS PWA)'
                              : 'Botões físicos (iOS PWA)'
                            : isEn
                              ? 'Device buttons (iOS)'
                              : 'Botões físicos (iOS)'}
                      </span>
                    ) : (
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.02}
                        value={effectiveMuted ? 0 : effectiveVolume}
                        onChange={(e) => musicTransport.setVolume(Number(e.target.value))}
                        aria-label={volumeCaps.platform === 'android' ? (isEn ? 'App volume' : 'Volume do app') : 'Volume'}
                        className="w-full accent-[var(--tl-accent,#38bdf8)] cursor-pointer"
                      />
                    )}
                  </div>

                  {!isRemote && !isSpoken && (
                    <button
                      type="button"
                      onClick={() => {
                        handleToggleLike();
                        setShowMoreMenu(false);
                      }}
                      className="dock-more-item-like w-full px-2.5 py-2 rounded-lg items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <Heart size={14} className={isLiked ? 'text-rose-400 fill-rose-400' : ''} />
                      <span>{isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}</span>
                    </button>
                  )}

                  {!isRemote && !isSpoken && currentEntry && currentEntry.kind === 'song' && (
                    <button
                      type="button"
                      onClick={() => {
                        dispatchOpenAddToPlaylistForEntry(currentEntry);
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <ListPlus size={14} />
                      <span>{t.discovery.menu.addToPlaylist}</span>
                    </button>
                  )}

                  {!isRemote && !isSpoken && (
                    <button
                      type="button"
                      onClick={() => {
                        window.dispatchEvent(
                          new CustomEvent('imagex:music-open-lyrics', { detail: { immersive: true } }),
                        );
                        setShowMoreMenu(false);
                      }}
                      className="dock-more-item-lyrics w-full px-2.5 py-2 rounded-lg items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <Mic2 size={14} />
                      <span>{pt.tabLyrics}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setNowPlayingOpen(true);
                      setShowMoreMenu(false);
                    }}
                    className="dock-more-item-queue w-full px-2.5 py-2 rounded-lg items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                  >
                    <ListMusic size={14} />
                    <span>{pt.tabQueue}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setNowPlayingOpen(true);
                      setShowMoreMenu(false);
                    }}
                    className="dock-more-item-expand w-full px-2.5 py-2 rounded-lg items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                  >
                    <Maximize2 size={14} />
                    <span>{pt.expandNowPlaying}</span>
                  </button>

                  {currentView === 'music-lab' && !isRemote && (
                    <button
                      type="button"
                      onClick={() => {
                        setContextPanelOpen(!contextPanelOpen);
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <Info size={14} className={contextPanelOpen ? 'text-[var(--music-accent-strong)]' : ''} />
                      <span>{pt.toggleContextPanel}</span>
                    </button>
                  )}
                  {!isRemote && !isSpoken && (
                    <button
                      type="button"
                      onClick={() => {
                        window.dispatchEvent(new CustomEvent('imagex:music-open-eq'));
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <SlidersHorizontal size={14} />
                      <span>{t.equalizer.title}</span>
                    </button>
                  )}
                  {!isRemote && (
                    <button
                      type="button"
                      onClick={() => {
                        setSleepMenuOpen(true);
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <Timer size={14} className={sleepTimerMode !== 'off' ? 'text-[var(--music-accent-strong)]' : ''} />
                      <span>{pt.sleepTimer}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'));
                      setShowMoreMenu(false);
                    }}
                    className="dock-more-item-devices w-full px-2.5 py-2 rounded-lg items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                  >
                    <Laptop2 size={14} />
                    <span>{t.connect.title}</span>
                  </button>
                  {!isRemote && supportsDocPip && (
                    <button
                      type="button"
                      onClick={() => {
                        setPopoutOpen(true);
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <PictureInPicture2 size={14} />
                      <span>{pt.popoutMiniPlayer}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setDriveModeOpen(true);
                      setShowMoreMenu(false);
                    }}
                    className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                  >
                    <Car size={14} />
                    <span>{pt.driveMode}</span>
                  </button>
                  {!isRemote && activeTelemetry && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowTelemetry((v) => !v);
                        setShowMoreMenu(false);
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))]"
                    >
                      <Info size={14} />
                      <span>
                        {t.discovery.menu.creditsTelemetry}
                        {activeTelemetry.saved_file?.is_lossless ? ' (Lossless)' : ''}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <span className="music-slot-wrap dock-ctl-expand inline-flex">
              <button
                type="button"
                onClick={() => setNowPlayingOpen(true)}
                aria-label={pt.expandNowPlaying}
                title={pt.expandNowPlaying}
                className="music-tier1 border border-transparent w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.14))] transition-colors"
              >
                <Maximize2 size={15} />
              </button>
            </span>

            <span className="dock-ctl-divider" aria-hidden="true" />

            <span className="music-slot-wrap">
              <button
                type="button"
                onClick={handleCloseOrDisconnect}
                aria-label={isRemote ? disconnectLabel : labT.closePlayer}
                title={isRemote ? disconnectLabel : labT.closePlayer}
                className="music-tier1 border border-transparent w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
              >
                <X size={16} />
              </button>
            </span>
          </div>
        </div>
      </div>

      <MusicSleepTimerMenu open={sleepMenuOpen && !isRemote} onClose={() => setSleepMenuOpen(false)} />
    </div>
  );
};
