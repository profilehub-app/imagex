import React, { useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { useBackgroundActivities } from '../../hooks/useBackgroundActivities';
import { BELL_IMPACT_EVENT } from '../../services/flyToBell';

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

/**
 * Shared Notification Center bell trigger.
 * When music is minimized into the Notification Center, renders BOTH:
 * - A slow-breathing theme-accent neon ring around the circular bell button while playing
 * - A mini 3-bar animated equalizer badge tucked at the bottom-right corner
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

  const ringClass = isActivelyPlaying
    ? 'notif-bell-playing-ring'
    : hasMinimizedMusic
      ? 'notif-bell-minimized-ring'
      : '';

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel || title}
      data-notification-bell="true"
      data-impacting={impacting ? 'true' : undefined}
      data-music-minimized={hasMinimizedMusic ? 'true' : undefined}
      data-music-playing={isActivelyPlaying ? 'true' : undefined}
      className={`${className} ${ringClass}`.trim()}
    >
      {impacting && (
        <span
          key={`ring-${impactSeq}`}
          className="notif-bell-impact-ring"
          aria-hidden="true"
        />
      )}
      <span
        key={impacting ? `icon-${impactSeq}` : 'icon-idle'}
        className={`inline-flex items-center justify-center ${impacting ? 'notif-bell-impact-icon' : ''}`}
        aria-hidden="true"
      >
        <Bell size={iconSize} className={iconClassName} aria-hidden="true" />
      </span>
      {activeBackgroundCount > 0 ? (
        <span
          key={impacting ? `badge-${impactSeq}` : 'badge-idle'}
          data-testid="notif-bell-active-count"
          aria-hidden="true"
          className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-brand-500 text-white text-[9px] font-bold leading-none inline-flex items-center justify-center ring-2 ring-surface tabular-nums ${impacting ? 'notif-bell-badge-pop' : ''}`}
        >
          {activeBackgroundCount > 9 ? '9+' : activeBackgroundCount}
        </span>
      ) : pausedClientCount > 0 ? (
        <span
          key={impacting ? `paused-${impactSeq}` : 'paused-idle'}
          data-testid="notif-bell-paused-count"
          aria-hidden="true"
          className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-[#0f172a] text-[9px] font-bold leading-none inline-flex items-center justify-center ring-2 ring-surface tabular-nums ${impacting ? 'notif-bell-badge-pop' : ''}`}
        >
          {pausedClientCount > 9 ? '9+' : pausedClientCount}
        </span>
      ) : unreadCount > 0 ? (
        <span className={unreadDotClassName} aria-hidden="true" />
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
