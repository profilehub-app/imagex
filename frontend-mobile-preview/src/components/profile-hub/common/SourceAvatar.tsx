import React, { useEffect, useRef, useState } from 'react';
import { safeAvatarSourceUrl } from '../../../services/profileAvatarService';
import { handleProxiedImageError } from '../../../services/profileHubImageFallback';
import { avatarIdentityKey, useProfileAvatarStore, useResolvedAvatar } from '../../../store/useProfileAvatarStore';
import { getInitialsAvatar } from '../timeline/TimelineStoriesBar';

export interface SourceAvatarProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  name: string | null | undefined;
  src?: string | null;
  profileUrl?: string | null;
  referer?: string | null;
  hydrate?: boolean;
  lazyHydrate?: boolean;
  refreshOnError?: boolean;
  fallbackSrc?: string;
  disableMotion?: boolean;
}

export const SourceAvatar: React.FC<SourceAvatarProps> = ({
  name,
  src,
  profileUrl,
  referer,
  hydrate = false,
  lazyHydrate = false,
  refreshOnError = false,
  fallbackSrc,
  disableMotion = false,
  className = '',
  alt = '',
  loading = 'lazy',
  decoding = 'async',
  onError,
  ...rest
}) => {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const rehydratedRef = useRef<string | null>(null);
  const [inView, setInView] = useState(hydrate);
  const [failedSources, setFailedSources] = useState<{ profile: string | null; urls: Set<string> }>();
  const requestAvatar = useProfileAvatarStore((state) => state.requestAvatar);
  const safeProfile = safeAvatarSourceUrl(profileUrl);
  const inlineSrc = safeAvatarSourceUrl(src);
  const rejected = failedSources?.profile === safeProfile ? failedSources?.urls : undefined;
  const safeInline = inlineSrc && !rejected?.has(inlineSrc) ? inlineSrc : null;

  useEffect(() => {
    if (hydrate) {
      setInView(true);
      return;
    }
    if (!lazyHydrate || safeInline || !safeProfile) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const el = imgRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (items) => {
        if (items.some((item) => item.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '120px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hydrate, lazyHydrate, safeInline, safeProfile]);

  useEffect(() => {
    if (!inView || !lazyHydrate || hydrate || safeInline || !safeProfile) return;
    void requestAvatar(safeProfile);
  }, [inView, lazyHydrate, hydrate, safeInline, safeProfile, requestAvatar]);

  const resolved = useResolvedAvatar(safeProfile, safeInline, {
    hydrate: Boolean(hydrate || (lazyHydrate && inView)),
    preferCached: refreshOnError,
  });
  const initialsAvatar = fallbackSrc || getInitialsAvatar(name || '');
  const activeRemoteSrc = resolved.src && !rejected?.has(resolved.src) ? resolved.src : null;
  const effectiveSrc = activeRemoteSrc || initialsAvatar;
  const identity = avatarIdentityKey(safeProfile) || '';

  return (
    <img
      {...rest}
      ref={imgRef}
      key={`${identity}:${activeRemoteSrc || 'initials'}`}
      src={effectiveSrc}
      alt={alt}
      loading={loading}
      decoding={decoding}
      referrerPolicy="no-referrer"
      data-avatar-status={resolved.status}
      className={`${className}${disableMotion ? '' : ' transition-opacity duration-200'}`}
      onError={(event) => {
        const imageReferer = referer || safeProfile || activeRemoteSrc;
        if (refreshOnError && activeRemoteSrc && event.currentTarget.dataset.proxiedFor === `${activeRemoteSrc}|${imageReferer || ''}`) {
          setFailedSources(previous => ({
            profile: safeProfile,
            urls: new Set([...(previous?.profile === safeProfile ? previous.urls : []), activeRemoteSrc]),
          }));
          if (safeProfile && rehydratedRef.current !== safeProfile) {
            rehydratedRef.current = safeProfile;
            void requestAvatar(safeProfile, { force: true });
          }
        } else if (!refreshOnError && safeProfile && rehydratedRef.current !== safeProfile) {
          rehydratedRef.current = safeProfile;
          void requestAvatar(safeProfile);
        }
        handleProxiedImageError(event, {
          rawUrl: activeRemoteSrc,
          referer: imageReferer,
          fallbackSrc: initialsAvatar,
        });
        onError?.(event);
      }}
    />
  );
};
