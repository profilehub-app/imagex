import React, { useState } from 'react';
import { Disc3, Headphones, Music, User } from 'lucide-react';

export interface MusicSafeImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  src?: string | null;
  fallback?: React.ReactNode;
  fallbackKind?: 'music' | 'user' | 'podcast' | 'disc' | 'none';
  fallbackClassName?: string;
  iconClassName?: string;
}

/**
 * Resilient media image for the Music Hub & Player (AGENTS.md §7).
 * Guarantees zero broken-image icons (naturalWidth === 0) by falling back cleanly
 * on missing/failed URLs and resetting error state whenever `src` changes.
 */
export const MusicSafeImage: React.FC<MusicSafeImageProps> = (props) => (
  <MusicImageSource key={props.src ?? ''} {...props} />
);

const MusicImageSource: React.FC<MusicSafeImageProps> = ({
  src,
  alt = '',
  className = '',
  fallbackKind = 'music',
  fallback,
  fallbackClassName,
  iconClassName = 'w-5 h-5 text-[var(--tl-text-muted,#94a3b8)]',
  onError,
  ...rest
}) => {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    if (fallback !== undefined) return <>{fallback}</>;
    if (fallbackKind === 'none') return null;
    const Icon =
      fallbackKind === 'user'
        ? User
        : fallbackKind === 'podcast'
          ? Headphones
          : fallbackKind === 'disc'
            ? Disc3
            : Music;
    return (
      <div
        role={alt ? 'img' : undefined}
        aria-label={alt || undefined}
        aria-hidden={!alt || undefined}
        className={
          fallbackClassName ||
          `${className} flex items-center justify-center bg-[var(--music-surface-elevated,rgba(30,41,59,0.75))]`
        }
      >
        <Icon className={iconClassName} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      onError={(e) => {
        setFailed(true);
        onError?.(e);
      }}
      {...rest}
    />
  );
};
