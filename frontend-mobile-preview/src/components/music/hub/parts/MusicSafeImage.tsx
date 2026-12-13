import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Disc3, Headphones, Music, User } from 'lucide-react';
import { isIdbCoverUri } from '../../../../services/musicCoverArt';
import {
  getCachedResolvedCoverUrl,
  getCachedSessionCoverUrl,
  getCoverBlobRevision,
  isCacheableMusicCoverUrl,
  resolveCoverUri,
  resolveSessionCoverUrl,
  subscribeCoverBlobCache,
} from '../../../../services/musicCoverBlobCache';

export interface MusicSafeImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  src?: string | null;
  fallbackSrc?: string | null;
  fallback?: React.ReactNode;
  fallbackKind?: 'music' | 'user' | 'podcast' | 'disc' | 'none';
  fallbackClassName?: string;
  iconClassName?: string;
}

/**
 * Resilient media image for the Music Hub & Player (AGENTS.md §7).
 * Guarantees zero broken-image icons (naturalWidth === 0) by falling back cleanly
 * on missing/failed URLs, resolving `idb-cover:*` offline blobs, and resetting state on `src` change.
 */
export const MusicSafeImage: React.FC<MusicSafeImageProps> = (props) => {
  const getRevisions = () => `${getCoverBlobRevision(props.src)}:${getCoverBlobRevision(props.fallbackSrc)}`;
  const revisions = useSyncExternalStore(subscribeCoverBlobCache, getRevisions, getRevisions);
  return <MusicImageSource key={JSON.stringify([props.src, props.fallbackSrc, revisions])} {...props} />;
};

const MusicImageSource: React.FC<MusicSafeImageProps> = ({
  src,
  fallbackSrc,
  alt = '',
  className = '',
  fallbackKind = 'music',
  fallback,
  fallbackClassName,
  iconClassName = 'w-5 h-5 text-[var(--tl-text-muted,#94a3b8)]',
  onError,
  ...rest
}) => {
  const [primaryFailed, setPrimaryFailed] = useState(false);
  const [fallbackFailed, setFallbackFailed] = useState(false);

  const activeRawSrc = !primaryFailed && src ? src : !fallbackFailed ? (fallbackSrc ?? null) : null;
  const usingFallback = Boolean(activeRawSrc && activeRawSrc === fallbackSrc && (primaryFailed || !src));

  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() => {
    if (!activeRawSrc) return null;
    if (isIdbCoverUri(activeRawSrc)) return getCachedResolvedCoverUrl(activeRawSrc) ?? null;
    if (isCacheableMusicCoverUrl(activeRawSrc)) return getCachedSessionCoverUrl(activeRawSrc) ?? null;
    return activeRawSrc;
  });

  useEffect(() => {
    if (!activeRawSrc) {
      setResolvedUrl(null);
      return;
    }
    const isIdb = isIdbCoverUri(activeRawSrc);
    const isSessionCover = isCacheableMusicCoverUrl(activeRawSrc);
    if (!isIdb && !isSessionCover) {
      setResolvedUrl(activeRawSrc);
      return;
    }
    const hit = isIdb ? getCachedResolvedCoverUrl(activeRawSrc) : getCachedSessionCoverUrl(activeRawSrc);
    if (hit) {
      setResolvedUrl(hit);
      return;
    }
    let cancelled = false;
    setResolvedUrl(null);
    const loader = isIdb ? resolveCoverUri(activeRawSrc) : resolveSessionCoverUrl(activeRawSrc);
    void loader.then((blobUrl) => {
      if (cancelled) return;
      if (blobUrl) {
        setResolvedUrl(blobUrl);
      } else if (usingFallback) {
        setFallbackFailed(true);
      } else {
        setPrimaryFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeRawSrc, usingFallback]);

  const allExhausted = (!src || primaryFailed) && (!fallbackSrc || fallbackFailed || fallbackSrc === src);

  if (allExhausted || !resolvedUrl) {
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
      src={resolvedUrl}
      alt={alt}
      className={className}
      onError={(e) => {
        if (usingFallback || fallbackSrc === activeRawSrc) {
          setFallbackFailed(true);
        } else {
          setPrimaryFailed(true);
        }
        onError?.(e);
      }}
      {...rest}
    />
  );
};
