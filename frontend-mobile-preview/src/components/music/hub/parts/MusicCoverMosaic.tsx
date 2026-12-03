/**
 * Playlist & Album cover renderer (Plan 3 §2.2):
 * - >= 4 distinct covers -> 2x2 mosaic with 1px --tl-border divider
 * - 1..3 covers -> full 1:1 first cover
 * - 0 covers -> clean musical monogram gradient
 */

import React, { useEffect, useState } from 'react';
import { Music } from 'lucide-react';

export interface MusicCoverMosaicProps {
  covers: string[];
  alt: string;
  sizeClass?: string;
  roundedClass?: string;
  iconSize?: number;
}

export const MusicCoverMosaic: React.FC<MusicCoverMosaicProps> = ({
  covers,
  alt,
  sizeClass = 'w-full aspect-square',
  roundedClass = 'rounded-xl',
  iconSize = 28,
}) => {
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const coversKey = covers.join('|');
  useEffect(() => {
    setFailed(new Set());
  }, [coversKey]);

  const markFailed = (src: string) => {
    setFailed((prev) => {
      if (prev.has(src)) return prev;
      const next = new Set(prev);
      next.add(src);
      return next;
    });
  };

  const unique = Array.from(
    new Set(covers.filter((u) => Boolean(u && u.trim()) && !failed.has(u))),
  );

  if (unique.length >= 4) {
    return (
      <div
        className={`${sizeClass} ${roundedClass} overflow-hidden grid grid-cols-2 grid-rows-2 bg-[var(--tl-border,rgba(148,163,184,0.16))] gap-[1px] shrink-0`}
        aria-label={alt}
      >
        {unique.slice(0, 4).map((src, idx) => (
          <img
            key={`${src}-${idx}`}
            src={src}
            alt=""
            loading="lazy"
            onError={() => markFailed(src)}
            className="w-full h-full object-cover"
          />
        ))}
      </div>
    );
  }

  if (unique.length >= 1) {
    return (
      <div
        className={`${sizeClass} ${roundedClass} overflow-hidden bg-[var(--tl-surface-elevated,#1e293b)] shrink-0`}
      >
        <img
          src={unique[0]}
          alt={alt}
          loading="lazy"
          onError={() => markFailed(unique[0])}
          className="w-full h-full object-cover"
        />
      </div>
    );
  }

  return (
    <div
      className={`${sizeClass} ${roundedClass} overflow-hidden shrink-0 flex items-center justify-center bg-gradient-to-br from-[var(--tl-surface-elevated,#1e293b)] to-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--tl-text-secondary,#94a3b8)]`}
      aria-label={alt}
    >
      <Music size={iconSize} />
    </div>
  );
};
