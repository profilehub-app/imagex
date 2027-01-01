import React, { useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { useBackgroundActivities } from '../../hooks/useBackgroundActivities';
import { BELL_IMPACT_EVENT } from '../../services/flyToBell';
import {
  NOTIFICATION_ARRIVAL_EVENT,
  type NotificationArrivalDetail,
  type NotificationArrivalTone,
} from '../../services/notificationArrival';
import { triggerHaptic } from '../../services/haptics';

export interface NotificationBellButtonProps {
  onClick: () => void;
  unreadCount: number;
  title?: string;
  ariaLabel?: string;
  className?: string;
  iconSize?: number;
  iconClassName?: string;
  unreadDotClassName?: string;
}

const ARRIVAL_COLOR_BY_TONE: Record<NotificationArrivalTone, string> = {
  info: 'var(--tl-accent, var(--accent-color, #2563eb))',
  success: '#10b981',
  warning: '#f59e0b',
  error: '#f43f5e',
};

/**
 * Shared Notification Center bell trigger.
 * - Shows theme-accent breathing ring + 3-bar equalizer when music is minimized into the center.
 * - Reacts to `BELL_IMPACT_EVENT` (offline save fly-to-bell) and `NOTIFICATION_ARRIVAL_EVENT`
 *   (subtle pendular swing + halo + badge/dot glow + optional static ring until drawer opens).
 */
export const NotificationBellButton: React.FC<NotificationBellButtonProps> = ({
  onClick,
  unreadCount,
  title,
  ariaLabel,
  className = '',
  iconSize = 18,
  iconClassName,
  unreadDotClassName = 'absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent,#38bdf8)]',
}) => {
  const minimized = useMusicPlayerStore((s) => s.minimizedToNotificationCenter);
  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const status = useMusicPlayerStore((s) => s.status);
  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const musicSafeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const albums = useAppStore((s) => s.albums);
  const notificationDrawerOpen = useAppStore((s) => s.notificationDrawerOpen);
  const overlayMode = useAppStore((s) => s.settings?.inAppOverlayMode ?? 'full');
  const hapticsEnabled = useAppStore((s) => s.settings?.hapticsEnabled !== false);
  const clientActivities = useBackgroundActivities();
  const isActivityVisible = (item: (typeof clientActivities)[number]) => {
    if (musicSafeLocked && item.kind === 'music_collection') return false;
    if (safeModeEnabled) {
      if (item.isNsfw) return false;
      if (item.kind === 'photo_album' && item.linkAlbumId) {
        const matched = albums.find((a) => a.id === item.linkAlbumId);
        if (matched?.contentSafety?.isNsfw) return false;
      }
    }
    return true;
  };
  const activeClientCount = clientActivities.filter(
    (item) => (item.status === 'running' || item.status === 'queued') && isActivityVisible(item),
  ).length;
  const pausedClientCount = clientActivities.filter(
    (item) => item.status === 'paused' && isActivityVisible(item),
  ).length;
  const activeJobCount = useAppStore((s) =>
    s.jobs.filter(
      (job) =>
        s.sessionJobIds.includes(job.id) &&
        !s.dismissedDockJobIds.includes(job.id) &&
        (job.status === 'active' || job.status === 'queued') &&
        !(safeModeEnabled && Boolean((job as { contentSafety?: { isNsfw?: boolean } }).contentSafety?.isNsfw)),
    ).length,
  );
  const activeBackgroundCount = activeClientCount + activeJobCount;

  const hasMinimizedMusic = Boolean(
    minimized &&
      !musicSafeLocked &&
      (currentEntry || connectMode === 'remote_controlling'),
  );
  const isActivelyPlaying =
    hasMinimizedMusic &&
    (connectMode === 'remote_controlling' ||
      status === 'playing' ||
      status === 'buffering' ||
      status === 'resolving');

  const [impactSeq, setImpactSeq] = useState(0);
  const [impacting, setImpacting] = useState(false);
  const impactTimerRef = useRef<number | null>(null);

  const [arrivalSeq, setArrivalSeq] = useState(0);
  const [arriving, setArriving] = useState(false);
  const [arrivalGlow, setArrivalGlow] = useState(false);
  const [hasPendingArrival, setHasPendingArrival] = useState(false);
  const [arrivalTone, setArrivalTone] = useState<NotificationArrivalTone>('info');
  const arrivalSwingTimerRef = useRef<number | null>(null);
  const arrivalGlowTimerRef = useRef<number | null>(null);
  const overlayModeRef = useRef(overlayMode);
  overlayModeRef.current = overlayMode;
  const hapticsEnabledRef = useRef(hapticsEnabled);
  hapticsEnabledRef.current = hapticsEnabled;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleImpact = () => {
      if (impactTimerRef.current !== null) {
        window.clearTimeout(impactTimerRef.current);
      }
      setImpactSeq((seq) => seq + 1);
      setImpacting(true);
      impactTimerRef.current = window.setTimeout(() => {
        setImpacting(false);
        impactTimerRef.current = null;
      }, 540);
    };
    window.addEventListener(BELL_IMPACT_EVENT, handleImpact);
    return () => {
      window.removeEventListener(BELL_IMPACT_EVENT, handleImpact);
      if (impactTimerRef.current !== null) {
        window.clearTimeout(impactTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleArrival = (ev: Event) => {
      const detail = (ev as CustomEvent<NotificationArrivalDetail>).detail;
      if (!detail || detail.silent) return;
      const nextTone: NotificationArrivalTone =
        detail.tone === 'error' || detail.tone === 'warning' || detail.tone === 'success'
          ? detail.tone
          : 'info';
      setArrivalTone(nextTone);
      setArrivalSeq((seq) => seq + 1);
      setArriving(true);
      setArrivalGlow(true);
      if (overlayModeRef.current === 'off') {
        setHasPendingArrival(true);
        if (!detail.isPreview && hapticsEnabledRef.current) {
          triggerHaptic('tick');
        }
      }
      if (arrivalSwingTimerRef.current !== null) {
        window.clearTimeout(arrivalSwingTimerRef.current);
      }
      if (arrivalGlowTimerRef.current !== null) {
        window.clearTimeout(arrivalGlowTimerRef.current);
      }
      arrivalSwingTimerRef.current = window.setTimeout(() => {
        setArriving(false);
        arrivalSwingTimerRef.current = null;
      }, 920);
      arrivalGlowTimerRef.current = window.setTimeout(() => {
        setArrivalGlow(false);
        arrivalGlowTimerRef.current = null;
      }, 4000);
    };
    window.addEventListener(NOTIFICATION_ARRIVAL_EVENT, handleArrival);
    return () => {
      window.removeEventListener(NOTIFICATION_ARRIVAL_EVENT, handleArrival);
      if (arrivalSwingTimerRef.current !== null) {
        window.clearTimeout(arrivalSwingTimerRef.current);
      }
      if (arrivalGlowTimerRef.current !== null) {
        window.clearTimeout(arrivalGlowTimerRef.current);
      }
    };
  }, []);

  // Immediately clear pending ring & arrival glow as soon as the user opens the Notification Center
  useEffect(() => {
    if (!notificationDrawerOpen) return;
    setHasPendingArrival(false);
    setArrivalGlow(false);
    if (arrivalGlowTimerRef.current !== null) {
      window.clearTimeout(arrivalGlowTimerRef.current);
      arrivalGlowTimerRef.current = null;
    }
  }, [notificationDrawerOpen]);

  // Also clear the static pending ring if the user switches away from `'off'`
  useEffect(() => {
    if (overlayMode !== 'off' && hasPendingArrival) {
      setHasPendingArrival(false);
    }
  }, [overlayMode, hasPendingArrival]);

  const ringClass = isActivelyPlaying
    ? 'notif-bell-playing-ring'
    : hasMinimizedMusic
      ? 'notif-bell-minimized-ring'
      : hasPendingArrival && !notificationDrawerOpen
        ? 'notif-bell-arrival-pending'
        : '';

  const arrivalColorStyle = {
    ['--notif-arrival-color' as string]: ARRIVAL_COLOR_BY_TONE[arrivalTone],
  } as React.CSSProperties;

  const iconMotionClass = impacting
    ? 'notif-bell-impact-icon'
    : arriving
      ? 'notif-bell-arrival-swing'
      : '';

  const badgePopClass = impacting
    ? 'notif-bell-badge-pop'
    : arriving
      ? 'notif-bell-arrival-dot-pop'
      : '';

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel || title}
      data-notification-bell="true"
      data-impacting={impacting ? 'true' : undefined}
      data-arriving={arriving ? 'true' : undefined}
      data-arrival-pending={hasPendingArrival && !notificationDrawerOpen ? 'true' : undefined}
      data-arrival-tone={arriving || hasPendingArrival ? arrivalTone : undefined}
      data-music-minimized={hasMinimizedMusic ? 'true' : undefined}
      data-music-playing={isActivelyPlaying ? 'true' : undefined}
      style={arrivalColorStyle}
      className={`${className} ${ringClass}`.trim()}
    >
      {impacting && (
        <span
          key={`ring-${impactSeq}`}
          className="notif-bell-impact-ring"
          aria-hidden="true"
        />
      )}
      {!impacting && arriving && (
        <>
          <span
            key={`arrival-halo-1-${arrivalSeq}`}
            data-testid="notif-bell-arrival-halo"
            data-wave="1"
            className="notif-bell-arrival-halo"
            aria-hidden="true"
          />
          {overlayMode === 'off' && (
            <span
              key={`arrival-halo-2-${arrivalSeq}`}
              data-wave="2"
              className="notif-bell-arrival-halo"
              aria-hidden="true"
            />
          )}
        </>
      )}
      <span
        key={impacting ? `icon-${impactSeq}` : arriving ? `arrival-${arrivalSeq}` : 'icon-idle'}
        className={`inline-flex items-center justify-center ${iconMotionClass}`.trim()}
        data-arrival-tone={arriving ? arrivalTone : undefined}
        aria-hidden="true"
      >
        <Bell size={iconSize} className={iconClassName} aria-hidden="true" />
      </span>
      {activeBackgroundCount > 0 ? (
        <span
          key={impacting ? `badge-${impactSeq}` : arriving ? `badge-arr-${arrivalSeq}` : 'badge-idle'}
          data-testid="notif-bell-active-count"
          data-arrival-glow={arrivalGlow && !notificationDrawerOpen ? 'true' : undefined}
          aria-hidden="true"
          className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-brand-500 text-white text-[9px] font-bold leading-none inline-flex items-center justify-center ring-2 ring-surface tabular-nums ${badgePopClass}`.trim()}
        >
          {activeBackgroundCount > 9 ? '9+' : activeBackgroundCount}
        </span>
      ) : pausedClientCount > 0 ? (
        <span
          key={impacting ? `paused-${impactSeq}` : arriving ? `paused-arr-${arrivalSeq}` : 'paused-idle'}
          data-testid="notif-bell-paused-count"
          data-arrival-glow={arrivalGlow && !notificationDrawerOpen ? 'true' : undefined}
          aria-hidden="true"
          className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-[#0f172a] text-[9px] font-bold leading-none inline-flex items-center justify-center ring-2 ring-surface tabular-nums ${badgePopClass}`.trim()}
        >
          {pausedClientCount > 9 ? '9+' : pausedClientCount}
        </span>
      ) : unreadCount > 0 ? (
        <span
          key={arriving ? `dot-arr-${arrivalSeq}` : 'dot-idle'}
          data-testid="notif-bell-unread-dot"
          data-arrival-glow={arrivalGlow && !notificationDrawerOpen ? 'true' : undefined}
          className={`${unreadDotClassName} ${arriving ? 'notif-bell-arrival-dot-pop' : ''}`.trim()}
          aria-hidden="true"
        />
      ) : null}
      {hasMinimizedMusic && (
        <span
          className="notif-eq-badge"
          data-paused={isActivelyPlaying ? undefined : 'true'}
          aria-hidden="true"
        >
          <span className="notif-eq-bar" />
          <span className="notif-eq-bar" />
          <span className="notif-eq-bar" />
        </span>
      )}
    </button>
  );
};
