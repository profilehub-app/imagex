/**
 * Uses the first working cover for one to three candidates and shows
 * a 2x2 mosaic when four distinct candidates are available.
 */

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Music } from 'lucide-react';
import { isIdbCoverUri } from '../../../../services/musicCoverArt';
import {
  getCachedResolvedCoverUrl,
  getCoverBlobCacheVersion,
  resolveCoverUri,
  subscribeCoverBlobCache,
} from '../../../../services/musicCoverBlobCache';

export interface MusicCoverMosaicProps {
  covers: string[];
  /** Leading covers that represent the playlist itself, before fallback track artwork. */
  primaryCoverCount?: number;
  alt: string;
  sizeClass?: string;
  roundedClass?: string;
  iconSize?: number;
  singleCover?: boolean;
}

export const MusicCoverMosaic: React.FC<MusicCoverMosaicProps> = (props) => {
  const rawPrimaryCount = Math.max(0, Math.min(props.primaryCoverCount ?? 0, props.covers.length));
  const covers: string[] = [];
  const seen = new Set<string>();
  let primaryCoverCount = 0;
  for (let idx = 0; idx < props.covers.length; idx += 1) {
    const isPrimary = idx < rawPrimaryCount;
    const url = props.covers[idx]?.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    covers.push(url);
    if (isPrimary) primaryCoverCount += 1;
  }
  return (
    <MusicCoverArtwork
      {...props}
      covers={covers}
      primaryCoverCount={primaryCoverCount}
      key={`${primaryCoverCount}:${JSON.stringify(covers)}`}
    />
  );
};

const MusicCoverArtwork: React.FC<MusicCoverMosaicProps> = ({
  covers,
  primaryCoverCount = 0,
  alt,
  sizeClass = 'w-full aspect-square',
  roundedClass = 'rounded-xl',
  iconSize = 28,
  singleCover = false,
}) => {
  const cacheVersion = useSyncExternalStore(
    subscribeCoverBlobCache,
    getCoverBlobCacheVersion,
    getCoverBlobCacheVersion,
  );
  const [statuses, setStatuses] = useState<ReadonlyMap<string, 'loaded' | 'failed'>>(() => new Map());
  const [resolvedIdbUrls, setResolvedIdbUrls] = useState<ReadonlyMap<string, string>>(() => {
    const initial = new Map<string, string>();
    for (const src of covers) {
      if (isIdbCoverUri(src)) {
        const hit = getCachedResolvedCoverUrl(src);
        if (hit) initial.set(src, hit);
      }
    }
    return initial;
  });

  const setStatus = (src: string, status: 'loaded' | 'failed') => {
    setStatuses((previous) => previous.get(src) === status ? previous : new Map(previous).set(src, status));
  };

  useEffect(() => {
    const idbUris = covers.filter((src) => isIdbCoverUri(src));
    if (idbUris.length === 0) return;

    let cancelled = false;
    for (const uri of idbUris) {
      const hit = getCachedResolvedCoverUrl(uri);
      void (hit ? Promise.resolve(hit) : resolveCoverUri(uri)).then((blobUrl) => {
        if (cancelled) return;
        if (blobUrl) {
          if (resolvedIdbUrls.get(uri) === blobUrl) return;
          setResolvedIdbUrls((prev) => (prev.get(uri) === blobUrl ? prev : new Map(prev).set(uri, blobUrl)));
          setStatuses((prev) => {
            if (prev.get(uri) !== 'failed') return prev;
            const next = new Map(prev);
            next.delete(uri);
            return next;
          });
        } else {
          setStatus(uri, 'failed');
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [covers, cacheVersion]);

  const available = covers.filter((url) => statuses.get(url) !== 'failed');
  const hasAvailablePrimary = covers.slice(0, primaryCoverCount).some((url) => statuses.get(url) !== 'failed');
  const mosaic = !singleCover && !hasAvailablePrimary && available.length >= 4;
  const loadedCover = singleCover ? available.find((url) => statuses.get(url) === 'loaded') : undefined;
  const visibleCovers = loadedCover ? [loadedCover] : available.slice(0, mosaic ? 4 : 1);

  return (
    <div
      role={alt ? 'img' : undefined}
      aria-label={alt || undefined}
      aria-hidden={alt ? undefined : true}
      className={`${sizeClass} ${roundedClass} relative overflow-hidden shrink-0 text-[var(--tl-text-secondary,#94a3b8)] ${
        mosaic
          ? 'grid grid-cols-2 grid-rows-2 gap-px bg-[var(--tl-border,rgba(148,163,184,0.16))]'
          : 'flex items-center justify-center bg-gradient-to-br from-[var(--tl-surface-elevated,rgba(30,41,59,0.8))] to-[var(--tl-accent-soft,rgba(56,189,248,0.18))]'
      }`}
    >
      {available.length === 0 && <Music size={iconSize} />}
      {visibleCovers.map((src) => {
        const effectiveSrc = isIdbCoverUri(src)
          ? (resolvedIdbUrls.get(src) ?? getCachedResolvedCoverUrl(src) ?? null)
          : src;
        const loaded = Boolean(effectiveSrc) && statuses.get(src) === 'loaded';
        return (
          <div
            key={src}
            className={`flex items-center justify-center ${
              mosaic ? 'relative min-h-0 min-w-0 bg-[var(--tl-surface-elevated,#1e293b)]' : 'absolute inset-0'
            }`}
          >
            {!loaded && <Music size={mosaic ? Math.min(iconSize, 18) : iconSize} />}
            {effectiveSrc && (
              <img
                src={effectiveSrc}
                alt=""
                loading="lazy"
                onLoad={(event) => setStatus(src, event.currentTarget.naturalWidth > 0 ? 'loaded' : 'failed')}
                onError={() => setStatus(src, 'failed')}
                className={`absolute inset-0 h-full w-full object-cover ${loaded ? '' : 'invisible'}`}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};
