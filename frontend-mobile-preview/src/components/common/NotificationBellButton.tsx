import React from 'react';
import { Bell } from 'lucide-react';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';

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
      data-music-minimized={hasMinimizedMusic ? 'true' : undefined}
      data-music-playing={isActivelyPlaying ? 'true' : undefined}
      className={`${className} ${ringClass}`.trim()}
    >
      <Bell size={iconSize} className={iconClassName} aria-hidden="true" />
      {unreadCount > 0 && <span className={unreadDotClassName} aria-hidden="true" />}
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
