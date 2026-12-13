/**
 * 3:4 Editorial / Station Pick Card (Phase 8 / U4 — Plan 3 §3.4 & §5.1).
 *
 * Strictly uses real artwork & honest real labels (zero fabricated counts).
 */

import { MusicSafeImage } from './MusicSafeImage';
import { useTrackCover } from './MusicTrackCover';
import type { Song } from '../../../../types/musicCatalog';
import React from 'react';
import { Disc3 } from 'lucide-react';
import { MusicPlayButton } from './MusicActionButton';

export interface MusicEditorialPickCardProps {
  badge: string;
  title: string;
  subtitle: string;
  song: Song;
  playLabel: string;
  onOpen: () => void;
  onPlay: () => void;
}

export const MusicEditorialPickCard: React.FC<MusicEditorialPickCardProps> = ({
  badge,
  title,
  subtitle,
  song,
  playLabel,
  onOpen,
  onPlay,
}) => {
  const coverUrl = useTrackCover(song);
  return (
    <article className="snap-start shrink-0 w-[min(74vw,240px)] sm:w-[210px] aspect-[3/4] rounded-2xl overflow-hidden relative bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border,rgba(148,163,184,0.18))] group">
      <button
        type="button"
        onClick={onOpen}
        aria-label={title}
        className="absolute inset-0 z-10 cursor-pointer rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)]"
      />
      <MusicSafeImage
        src={coverUrl}
        alt={title}
        className="absolute inset-0 w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
        fallback={(
          <div className="absolute inset-0 bg-gradient-to-br from-[var(--tl-accent-soft,rgba(56,189,248,0.28))] via-[var(--tl-surface-elevated,#1e293b)] to-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
            <Disc3 size={56} className="text-[var(--tl-text-secondary,#94a3b8)]/60" />
          </div>
        )}
      />

      <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 to-black/15" />

      <div className="relative h-full p-4 flex flex-col justify-between">
        <span className="self-start px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider bg-black/55 backdrop-blur-md text-white border border-white/15">
          {badge}
        </span>

        <div className="space-y-2">
          <div>
            <p className="text-base font-extrabold text-white leading-tight line-clamp-2">{title}</p>
            <p className="text-xs text-slate-200 line-clamp-2 mt-0.5">{subtitle}</p>
          </div>
          <MusicPlayButton
            onClick={onPlay}
            aria-label={`${playLabel}: ${title}`}
            className="z-20 w-11 h-11"
          />
        </div>
      </div>
    </article>
  );
};
