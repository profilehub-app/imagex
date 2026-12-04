/**
 * Horizontal discovery shelf with optional eyebrow, H2, "Show all" link,
 * desktop scroll arrows (stepping visible width minus 1 card), and touch snap carousel.
 * Plan 3 §5.1.
 */

import React, { useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { Item } from '../../../../types/musicCatalog';
import { MusicEntityCard } from './MusicEntityCard';

export interface MusicShelfProps {
  id: string;
  title: string;
  eyebrow?: string | null;
  items: Item[];
  hasMore?: boolean;
  showAllLabel?: string;
  playLabel?: string;
  radioBadgeLabel?: string;
  isRadioShelf?: boolean;
  offlineIds?: ReadonlySet<string>;
  kindLabelFor?: (item: Item) => string;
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
  playLabel = 'Play',
  radioBadgeLabel = 'RADIO',
  isRadioShelf = false,
  offlineIds,
  kindLabelFor,
  onShowAll,
  onOpenItem,
  onPlayItem,
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  if (!items.length) return null;

  const stepScroll = (direction: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const step = Math.max(180, el.clientWidth - 180);
    el.scrollBy({ left: direction * step, behavior: 'smooth' });
  };

  return (
    <section className="space-y-3" aria-labelledby={`shelf-h-${id}`}>
      <div className="flex items-end justify-between gap-3">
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

        <div className="flex items-center gap-2 shrink-0">
          {hasMore && onShowAll && (
            <button
              type="button"
              onClick={() => onShowAll(id, title)}
              className="music-tier1 h-9 inline-flex items-center justify-center leading-tight px-3 rounded-full text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] border border-[var(--tl-border,rgba(148,163,184,0.18))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
            >
              {showAllLabel}
            </button>
          )}
          <div className="hidden md:flex items-center gap-1">
            <button
              type="button"
              onClick={() => stepScroll(-1)}
              aria-label="Scroll left"
              className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              onClick={() => stepScroll(1)}
              aria-label="Scroll right"
              className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </div>

      <div
        ref={scrollerRef}
        className="music-shelf-scroller flex gap-3 overflow-x-auto pb-1 snap-x snap-mandatory no-scrollbar"
      >
        {items.map((item) => (
          <div
            key={`${item.ref.provider}:${item.ref.kind}:${item.ref.id}`}
            className="music-shelf-card-slot snap-start shrink-0"
          >
            <MusicEntityCard
              item={item}
              isOffline={Boolean(offlineIds?.has(item.ref.id))}
              isRadioStyle={isRadioShelf}
              kindLabel={kindLabelFor?.(item)}
              radioBadgeLabel={radioBadgeLabel}
              playLabel={playLabel}
              onOpen={onOpenItem}
              onPlay={onPlayItem}
            />
          </div>
        ))}
      </div>
    </section>
  );
};
