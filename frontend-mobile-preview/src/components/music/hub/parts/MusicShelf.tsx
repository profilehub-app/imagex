/**
 * Horizontal discovery shelf with optional eyebrow, H2, "Show all" link,
 * desktop scroll arrows (stepping visible width minus 1 card), and touch snap carousel.
 * Supports optional rank badges, custom header controls, inline status banners,
 * and unavailable-audio badges while preserving vertical wheel passthrough.
 * Plan 3 §5.1.
 */

import React, { useRef } from 'react';
import { MusicShelfArrows } from './MusicShelfArrows';
import type { Item } from '../../../../types/musicCatalog';
import { MusicEntityCard } from './MusicEntityCard';

export interface MusicShelfProps {
  id: string;
  title: string;
  eyebrow?: string | null;
  items: Item[];
  hasMore?: boolean;
  showAllLabel?: string;
  preserveVerticalWheel?: boolean;
  playLabel?: string;
  radioBadgeLabel?: string;
  videoBadgeLabel?: string;
  isRadioShelf?: boolean;
  showRank?: boolean;
  rankFor?: (item: Item, index: number) => number | null;
  headerExtra?: React.ReactNode;
  statusBanner?: React.ReactNode;
  unavailableLabelFor?: (item: Item) => string | null;
  offlineIds?: ReadonlySet<string>;
  kindLabelFor?: (item: Item) => string;
  prioritizeCovers?: boolean;
  onShowAll?: (shelfId: string, title: string) => void;
  onOpenItem: (item: Item) => void;
  onPlayItem?: (item: Item) => void;
}

export const MusicShelf: React.FC<MusicShelfProps> = ({
  id,
  title,
  eyebrow,
  items,
  hasMore = false,
  showAllLabel = 'Show all',
  preserveVerticalWheel = true,
  playLabel = 'Play',
  radioBadgeLabel = 'RADIO',
  videoBadgeLabel,
  isRadioShelf = false,
  showRank = false,
  rankFor,
  headerExtra,
  statusBanner,
  unavailableLabelFor,
  offlineIds,
  kindLabelFor,
  prioritizeCovers = false,
  onShowAll,
  onOpenItem,
  onPlayItem,
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  if (!items.length) return null;

  return (
    <section className="space-y-3" aria-labelledby={`shelf-h-${id}`}>
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          {eyebrow && (
            <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {eyebrow}
            </p>
          )}
          <h2
            id={`shelf-h-${id}`}
            className="text-lg sm:text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate"
          >
            {title}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {headerExtra}
          {hasMore && onShowAll && (
            <button
              type="button"
              onClick={() => onShowAll(id, title)}
              className="music-tier1 h-9 inline-flex items-center justify-center leading-tight px-3 rounded-full text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border,rgba(148,163,184,0.18))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
            >
              {showAllLabel}
            </button>
          )}
          <MusicShelfArrows scrollerRef={scrollerRef} />
        </div>
      </div>

      {statusBanner}

      <div
        ref={scrollerRef}
        data-preserve-vertical-wheel={preserveVerticalWheel ? "true" : undefined}
        className="music-shelf-scroller flex gap-3 overflow-x-auto pb-1 snap-x snap-mandatory no-scrollbar"
      >
        {items.map((item, idx) => (
          <div
            key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
            className="music-shelf-card-slot snap-start shrink-0"
          >
            <MusicEntityCard
              item={item}
              isOffline={Boolean(offlineIds?.has(item.ref.id))}
              isRadioStyle={isRadioShelf}
              rank={showRank ? (rankFor ? rankFor(item, idx) : idx + 1) : undefined}
              unavailableLabel={unavailableLabelFor?.(item)}
              kindLabel={kindLabelFor?.(item)}
              videoBadgeLabel={videoBadgeLabel}
              radioBadgeLabel={radioBadgeLabel}
              playLabel={playLabel}
              coverPriority={prioritizeCovers && idx < 6 ? 'high' : 'auto'}
              onOpen={onOpenItem}
              onPlay={onPlayItem}
            />
          </div>
        ))}
      </div>
    </section>
  );
};
