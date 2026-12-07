import React from 'react';
import { translations } from '../../../i18n/translations';

export interface TimelineSkeletonGridProps {
  count?: number;
  isEn: boolean;
  disableAnimations?: boolean;
}

export const TimelineSkeletonGrid: React.FC<TimelineSkeletonGridProps> = ({
  count = 6,
  isEn,
  disableAnimations = false,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const cardCount = Math.max(1, Math.min(12, count));

  return (
    <div
      role="status"
      aria-label={tl.loadingFreshFeed}
      data-timeline-skeleton-grid="true"
      className="tl-feed-list"
    >
      <span className="sr-only">{tl.loadingFreshFeed}</span>
      {Array.from({ length: cardCount }, (_, idx) => (
        <div
          key={`tl-skeleton-${idx}`}
          data-timeline-skeleton-card="true"
          className={`tl-skeleton-card rounded-2xl border border-[var(--tl-border)] bg-[var(--tl-surface)] p-4 space-y-3 ${
            disableAnimations ? '' : 'tl-skeleton-shimmer'
          }`}
        >
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-[var(--tl-surface-elevated)] shrink-0" />
            <div className="flex-1 min-w-0 space-y-1.5">
              <div className="h-3.5 w-36 rounded-md bg-[var(--tl-surface-elevated)]" />
              <div className="h-2.5 w-24 rounded-md bg-[var(--tl-surface-elevated)]" />
            </div>
          </div>
          <div className="aspect-video w-full rounded-xl bg-[var(--tl-surface-elevated)]" />
          <div className="space-y-1.5 pt-0.5">
            <div className="h-3.5 w-5/6 rounded-md bg-[var(--tl-surface-elevated)]" />
            <div className="h-3 w-3/5 rounded-md bg-[var(--tl-surface-elevated)]" />
          </div>
        </div>
      ))}
    </div>
  );
};
