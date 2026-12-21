/**
 * Quick Access Shortcuts Grid (Plan 3 §2.2, §3.4, §5.1):
 * - Desktop: 4x2 (8 cards, h-14, flush-left 56x56 art)
 * - Mobile >=360px: 2x4 (h-[52px], flush-left 52x52 art)
 * - Ultra-compact 320px: 1x6
 * - Hover/focus notifies parent with coverUrl for GPU-only atmospheric hover-tint.
 */

import React from 'react';
import { Heart } from 'lucide-react';
import type { HomeShortcutCard } from '../../../../services/musicHome';
import { dedupeCoverCandidates, orderEditionCoverUrls, toIdbCoverUri } from '../../../../services/musicCoverArt';
import { useMusicCoverNetworkAllowed } from '../../../../hooks/useMusicEditionCover';
import { MusicPlayButton } from './MusicActionButton';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicQuickAccessGridProps {
  shortcuts: HomeShortcutCard[];
  playLabel?: string;
  onOpen: (card: HomeShortcutCard) => void;
  onPlay?: (card: HomeShortcutCard) => void;
  onHoverCover?: (coverUrl: string | null) => void;
}

export const MusicQuickAccessGrid: React.FC<MusicQuickAccessGridProps> = ({
  shortcuts,
  playLabel = 'Play',
  onOpen,
  onPlay,
  onHoverCover,
}) => {
  const allowCoverNetwork = useMusicCoverNetworkAllowed();
  if (!shortcuts.length) return null;

  return (
    <div
      className="music-quick-access-grid grid gap-2"
      onMouseLeave={() => onHoverCover?.(null)}
    >
      {shortcuts.slice(0, 8).map((card) => (
        <div
          key={card.id}
          onMouseEnter={() => onHoverCover?.(card.coverUrl)}
          onFocus={() => onHoverCover?.(card.coverUrl)}
          className="group relative flex items-center h-[52px] sm:h-14 rounded-lg overflow-hidden bg-[var(--tl-surface-elevated,rgba(30,41,59,0.72))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.18))] border border-[var(--tl-border,rgba(148,163,184,0.14))] transition-colors"
        >
          <button
            type="button"
            onClick={() => onOpen(card)}
            className="flex-1 min-w-0 h-full flex items-center gap-2.5 pr-12 md:pr-3 md:group-hover:pr-12 text-left transition-all focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)]"
          >
            {card.kind === 'liked' ? (
              <div className="w-[52px] sm:w-14 h-full shrink-0 bg-gradient-to-br from-brand-500 to-purple-600 flex items-center justify-center text-white">
                <Heart size={20} fill="currentColor" />
              </div>
            ) : (
              <div className="w-[52px] sm:w-14 h-full shrink-0">
                <MusicCoverMosaic
                  covers={orderEditionCoverUrls(
                    dedupeCoverCandidates([
                      ...(card.coverCandidates ?? []),
                      toIdbCoverUri(card.coverBlobKey),
                      card.coverUrl,
                      card.fallbackCoverUrl,
                    ]),
                    allowCoverNetwork,
                  )}
                  alt=""
                  sizeClass="w-full h-full"
                  roundedClass="rounded-none"
                  iconSize={18}
                  priority="high"
                />
              </div>
            )}
            <span className="text-xs sm:text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] line-clamp-2 leading-snug">
              {card.title}
            </span>
          </button>

          {onPlay && (
            <span className="absolute right-2 z-20 inline-flex opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity">
              <MusicPlayButton
                onClick={(e) => {
                  e.stopPropagation();
                  onPlay(card);
                }}
                aria-label={`${playLabel}: ${card.title}`}
                className="w-8 h-8 sm:w-9 sm:h-9"
                iconSize={15}
              />
            </span>
          )}
        </div>
      ))}
    </div>
  );
};
