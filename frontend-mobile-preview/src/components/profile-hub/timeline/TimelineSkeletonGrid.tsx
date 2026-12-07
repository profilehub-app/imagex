import React from 'react';
import { translations } from '../../../i18n/translations';

export interface TimelineSkeletonGridProps {
  count?: number;
  isEn: boolean;
  disableAnimations?: boolean;
  layout?: 'grid' | 'stream';
}

export const TimelineSkeletonGrid: React.FC<TimelineSkeletonGridProps> = ({
  count = 8,
  isEn,
  disableAnimations = false,
  layout = 'grid',
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const cardCount = Math.max(1, Math.min(16, count));

  return (
    <div
      role="status"
      aria-label={tl.loadingFreshFeed}
      data-timeline-skeleton-grid="true"
      className={layout === 'grid' ? 'tl-feed-list tl-feed-list--cinema' : 'tl-feed-list tl-feed-list--stream'}
    >
      <span className="sr-only">{tl.loadingFreshFeed}</span>
      {Array.from({ length: cardCount }, (_, idx) => (
        <div
          key={`tl-skeleton-${idx}`}
          data-timeline-skeleton-card="true"
          className={`tl-skeleton-card rounded-2xl overflow-hidden bg-[var(--tl-surface)] space-y-3 ${
            disableAnimations ? '' : 'tl-skeleton-shimmer'
          }`}
        >
          <div className="aspect-video w-full rounded-2xl bg-[var(--tl-surface-elevated)]" />
          <div className="flex items-start gap-2.5 px-1">
            <div className="h-8 w-8 rounded-full bg-[var(--tl-surface-elevated)] shrink-0" />
            <div className="flex-1 min-w-0 space-y-2 pt-0.5">
              <div className="h-3.5 w-11/12 rounded-md bg-[var(--tl-surface-elevated)]" />
              <div className="h-3 w-3/5 rounded-md bg-[var(--tl-surface-elevated)]" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};
