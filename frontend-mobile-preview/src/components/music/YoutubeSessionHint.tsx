import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, Settings, X } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import {
  useContentSafetyStore,
  selectIsMusicLockedBySafeMode,
} from '../../store/useContentSafetyStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../store/useMusicPreferencesStore';
import { translations } from '../../i18n/translations';
import {
  fetchYouTubeSessionStatus,
  isLocalDesktopLoopbackSurface,
} from '../../services/musicYoutubeSessionApi';
import {
  SpringController,
  SPRING_PRESETS,
  VelocityTracker,
  getEdgeBackGuardPx,
  isGlobalMotionDisabled,
} from '../../services/motionGestures';
import { triggerHaptic } from '../../services/haptics';

interface YoutubeSessionHintProps {
  /** When true, mounts inline inside MusicNowPlaying flow instead of fixed z-[45] dock. */
  inline?: boolean;
}

const SWIPE_DISMISS_DX = 72;
const SWIPE_DISMISS_VELOCITY = 0.65;

export const YoutubeSessionHint: React.FC<YoutubeSessionHintProps> = ({ inline = false }) => {
  const language = useAppStore((s) => s.settings.language);
  const currentView = useAppStore((s) => s.currentView);
  const isSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const currentEntryId = useMusicPlayerStore((s) => s.currentEntry?.entry_id || null);
  const nowPlayingOpen = useMusicPlayerStore((s) => s.nowPlayingOpen);
  const youtubeEmbedFailure = useMusicPlayerStore((s) => s.youtubeEmbedFailure);
  const offlineBotCheckHintAt = useMusicPlayerStore((s) => s.offlineBotCheckHintAt);

  const hidePermanently = useMusicPreferencesStore((s) => s.hideYoutubeSessionHintPermanently);
  const dismissedSession = useMusicPreferencesStore((s) => s.dismissedYoutubeSessionHintSession);
  const setHidePermanently = useMusicPreferencesStore((s) => s.setHideYoutubeSessionHintPermanently);
  const dismissForSession = useMusicPreferencesStore((s) => s.dismissYoutubeSessionHintForSession);

  const [sessionConnected, setSessionConnected] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [musicPrefsOpen, setMusicPrefsOpen] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const springRef = useRef<SpringController | null>(null);
  const velocityRef = useRef<VelocityTracker | null>(null);
  const gestureRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    dx: number;
    lockedAxis: 'x' | 'y' | null;
  }>({ active: false, startX: 0, startY: 0, dx: 0, lockedAxis: null });

  const isDesktopLoopback = isLocalDesktopLoopbackSurface();
  const hasEmbedFailure = Boolean(
    youtubeEmbedFailure &&
      currentEntryId &&
      youtubeEmbedFailure.entryId === currentEntryId &&
      (youtubeEmbedFailure.code === 101 ||
        youtubeEmbedFailure.code === 150 ||
        youtubeEmbedFailure.code === 153 ||
        youtubeEmbedFailure.code === 'load_failed'),
  );
  const hasOfflineBotFailure = Boolean(offlineBotCheckHintAt);

  const hasTrigger = hasEmbedFailure || hasOfflineBotFailure;

  // Watch virtual keyboard & active Music Hub screen attributes on <html>
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => {
      setKeyboardOpen(document.documentElement.getAttribute('data-keyboard-open') === 'true');
      setMusicPrefsOpen(document.documentElement.getAttribute('data-music-screen') === 'preferences');
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-keyboard-open', 'data-music-screen'],
    });
    return () => obs.disconnect();
  }, []);

  // Only query session status if Step 3 actually triggered on desktop loopback.
  useEffect(() => {
    if (!hasTrigger || !isDesktopLoopback || isSafeModeLocked || hidePermanently || dismissedSession) {
      return;
    }
    let alive = true;
    fetchYouTubeSessionStatus()
      .then((st) => {
        if (alive) setSessionConnected(Boolean(st.connected));
      })
      .catch(() => {
        // Ignore silent status error
      });
    return () => {
      alive = false;
    };
  }, [hasTrigger, isDesktopLoopback, isSafeModeLocked, hidePermanently, dismissedSession]);

  // Cleanup spring controller on unmount.
  useEffect(() => {
    return () => {
      springRef.current?.stop();
    };
  }, []);

  // Strict Silence Guards (Plan 5.1)
  if (!hasTrigger) return null;
  if (!isDesktopLoopback) return null;
  if (isSafeModeLocked) return null;
  if (hidePermanently || dismissedSession) return null;
  if (sessionConnected) return null;
  if (keyboardOpen) return null;
  if (currentView === 'settings') return null;
  if (currentView === 'music-lab' && musicPrefsOpen) return null;
  // Mount location separation: fixed dock when nowPlayingOpen=false, inline when nowPlayingOpen=true.
  if (inline && !nowPlayingOpen) return null;
  if (!inline && nowPlayingOpen) return null;

  const musicHub = translations[language === 'en-US' ? 'en-US' : 'pt-BR'].musicHub;
  const copy = musicHub.library;
  const message = hasOfflineBotFailure ? copy.ytSessionHintOffline : copy.ytSessionHintPlayback;

  const applyTransform = (x: number) => {
    const el = cardRef.current;
    if (!el) return;
    const opacity = Math.max(0.15, 1 - Math.abs(x) / 240);
    el.style.transform = `translate3d(${x}px, 0, 0)`;
    el.style.opacity = String(opacity);
  };

  const handleDismissSession = () => {
    useMusicPlayerStore.getState().clearOfflineBotCheckHint();
    dismissForSession();
  };

  const handleDismissPermanent = () => {
    useMusicPlayerStore.getState().clearOfflineBotCheckHint();
    setHidePermanently(true);
  };

  const handleOpenSettings = () => {
    triggerHaptic('tick');
    useMusicPlayerStore.getState().setNowPlayingOpen(false);
    useAppStore.getState().setSettingsFocusSection('youtube-session');
    if (useAppStore.getState().currentView !== 'music-lab') {
      useAppStore.getState().navigateToView('music-lab');
    }
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const touch = e.touches[0];
    if (!touch) return;
    // Preserve iOS Safari native edge-back gesture (clientX < 24 / getEdgeBackGuardPx).
    const guardPx = Math.max(24, getEdgeBackGuardPx());
    if (touch.clientX < guardPx) return;
    springRef.current?.stop();
    velocityRef.current = new VelocityTracker(100, 80);
    velocityRef.current.add(touch.clientX, e.timeStamp);
    gestureRef.current = {
      active: true,
      startX: touch.clientX,
      startY: touch.clientY,
      dx: 0,
      lockedAxis: null,
    };
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const g = gestureRef.current;
    if (!g.active) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - g.startX;
    const dy = touch.clientY - g.startY;
    if (!g.lockedAxis) {
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
        g.lockedAxis = 'x';
      } else if (Math.abs(dy) > 8) {
        g.lockedAxis = 'y';
        g.active = false;
        return;
      } else {
        return;
      }
    }
    g.dx = dx;
    velocityRef.current?.add(touch.clientX, e.timeStamp);
    applyTransform(dx);
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const g = gestureRef.current;
    if (!g.active) return;
    g.active = false;
    const velocity = velocityRef.current?.getVelocity(e.timeStamp) ?? 0;
    const shouldDismiss = Math.abs(g.dx) >= SWIPE_DISMISS_DX || Math.abs(velocity) > SWIPE_DISMISS_VELOCITY;

    if (shouldDismiss) {
      triggerHaptic('gesture_end');
      if (isGlobalMotionDisabled()) {
        handleDismissSession();
        return;
      }
      const targetX = g.dx >= 0 ? 320 : -320;
      const ctrl = new SpringController(g.dx, applyTransform);
      springRef.current = ctrl;
      ctrl.animateTo(targetX, {
        velocity,
        config: SPRING_PRESETS.sheet,
        onRest: () => handleDismissSession(),
      });
      return;
    }

    if (isGlobalMotionDisabled()) {
      applyTransform(0);
      return;
    }
    const ctrl = new SpringController(g.dx, applyTransform);
    springRef.current = ctrl;
    ctrl.animateTo(0, { velocity, config: SPRING_PRESETS.sheet });
  };

  const ribbon = (
    <div
      ref={cardRef}
      role="status"
      aria-live="polite"
      data-yt-session-hint="true"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      className="yt-session-hint w-full max-w-xl mx-auto px-3.5 py-2.5 flex flex-wrap items-center gap-2.5 text-xs"
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <KeyRound size={15} className="shrink-0 text-[var(--accent-color)]" />
        <span className="text-[var(--text-primary)] leading-snug">{message}</span>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={handleOpenSettings}
          className="yt-session-btn-secondary min-h-[44px] sm:min-h-[32px] sm:h-8 px-2.5 text-[11px]"
        >
          <Settings size={13} />
          <span>{copy.ytSessionHintOpenSettings}</span>
        </button>

        <button
          type="button"
          onClick={handleDismissPermanent}
          className="yt-session-btn-secondary min-h-[44px] sm:min-h-[32px] sm:h-8 px-2.5 text-[11px] text-[var(--text-secondary)]"
        >
          <span>{copy.ytSessionHintDontShowAgain}</span>
        </button>

        <button
          type="button"
          onClick={handleDismissSession}
          aria-label={copy.ytSessionHintDismissAria}
          className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] sm:w-8 sm:h-8 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );

  if (inline) {
    return <div className="w-full px-3 py-1.5">{ribbon}</div>;
  }

  return (
    <div
      className="fixed left-0 right-0 z-[45] pointer-events-none"
      style={{
        bottom: 'calc(var(--music-bottom-offset, env(safe-area-inset-bottom, 0px)) + 12px)',
        paddingInline: 'max(12px, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))',
      }}
    >
      <div className="pointer-events-auto">{ribbon}</div>
    </div>
  );
};
