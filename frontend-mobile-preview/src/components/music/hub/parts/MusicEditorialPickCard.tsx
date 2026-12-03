/**
 * 3:4 Editorial / Station Pick Card (Phase 8 / U4 — Plan 3 §3.4 & §5.1).
 *
 * Strictly uses real artwork & honest real labels (zero fabricated counts).
 */

import React, { useEffect, useState } from 'react';
import { Disc3, Play } from 'lucide-react';

export interface MusicEditorialPickCardProps {
  badge: string;
  title: string;
  subtitle: string;
  coverUrl?: string | null;
  playLabel: string;
  onPlay: () => void;
}

export const MusicEditorialPickCard: React.FC<MusicEditorialPickCardProps> = ({
  badge,
  title,
  subtitle,
  coverUrl,
  playLabel,
  onPlay,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [coverUrl]);

  return (
    <div className="snap-start shrink-0 w-[min(74vw,240px)] sm:w-[210px] aspect-[3/4] rounded-2xl overflow-hidden relative bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border,rgba(148,163,184,0.18))] group music-card-lift">
      {coverUrl && !imgFailed ? (
        <img
          src={coverUrl}
          alt={title}
          onError={() => setImgFailed(true)}
          className="absolute inset-0 w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
        />
      ) : (
        <div className="absolute inset-0 bg-gradient-to-br from-[var(--tl-accent-soft,rgba(56,189,248,0.28))] via-[var(--tl-surface-elevated,#1e293b)] to-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
          <Disc3 size={56} className="text-[var(--tl-text-secondary,#94a3b8)]/60" />
        </div>
      )}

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
          <button
            type="button"
            onClick={onPlay}
            aria-label={playLabel}
            className="w-11 h-11 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] flex items-center justify-center shadow-glow-brand cute-press"
          >
            <Play size={18} fill="currentColor" className="translate-x-[1px]" />
          </button>
        </div>
      </div>
    </div>
  );
};
