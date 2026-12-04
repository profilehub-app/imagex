/**
 * Explainable R1 Recommendation Shelf (Phase 8 / F4 — Plan 2 §8 R1).
 *
 * Displays ranked music recommendations with their honest real reason and
 * "Mostrar menos" / "Ocultar" feedback controls wired to IDB `recommendation_feedback`.
 */

import React from 'react';
import { EyeOff, Play, ThumbsDown } from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import type { R1ReasonKey, R1ScoredItem } from '../../../../services/musicRecommendations';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicRecommendationShelfProps {
  title: string;
  eyebrow?: string;
  items: R1ScoredItem[];
  labels: {
    showLess: string;
    hide: string;
    play: string;
    reasons: Record<R1ReasonKey, string>;
  };
  onPlaySong: (song: Song, queue: Song[]) => void;
  onFeedback: (entityKey: string, action: 'show_less' | 'hide') => void;
}

export const MusicRecommendationShelf: React.FC<MusicRecommendationShelfProps> = ({
  title,
  eyebrow,
  items,
  labels,
  onPlaySong,
  onFeedback,
}) => {
  if (items.length === 0) return null;

  const songs = items.map((i) => i.candidate.song);

  return (
    <section className="space-y-3">
      <div>
        {eyebrow && (
          <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
            {eyebrow}
          </p>
        )}
        <h2 className="text-xl font-bold text-[var(--tl-text-primary,#f1f5f9)]">{title}</h2>
      </div>

      <div className="flex gap-3 overflow-x-auto pb-2 snap-x snap-mandatory no-scrollbar">
        {items.map((item) => {
          const { candidate, reasonKey, reasonParam } = item;
          const template = labels.reasons[reasonKey] || labels.reasons.editorial_pick;
          const reasonText = reasonParam
            ? template.replace('{param}', reasonParam)
            : template.replace('{param}', '').trim();

          return (
            <div
              key={candidate.refKey}
              className="music-card-lift snap-start shrink-0 w-[164px] sm:w-[184px] rounded-2xl p-2.5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.14))] hover:border-[var(--tl-border-strong,rgba(148,163,184,0.3))] flex flex-col gap-2 group transition-all duration-200"
            >
              <div className="relative w-full aspect-square rounded-xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                <MusicCoverMosaic
                  covers={candidate.song.art?.path ? [candidate.song.art.path] : []}
                  alt={candidate.song.title}
                  sizeClass="w-full h-full"
                  roundedClass="rounded-xl"
                  iconSize={34}
                />
                <button
                  type="button"
                  onClick={() => onPlaySong(candidate.song, songs)}
                  aria-label={labels.play}
                  className="music-play-fab absolute right-2 bottom-2 w-10 h-10 rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] flex items-center justify-center shadow-glow-brand cute-press"
                >
                  <Play size={16} fill="currentColor" className="translate-x-[1px]" />
                </button>
              </div>

              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {candidate.song.version_tag
                    ? `${candidate.song.title} (${candidate.song.version_tag})`
                    : candidate.song.title}
                </p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                  {candidate.artistNames.join(', ')}
                </p>
                <p className="text-[11px] text-[var(--music-accent-strong)] line-clamp-2 pt-0.5">
                  {reasonText}
                </p>
              </div>

              <div className="flex items-center justify-end gap-1 pt-1 border-t border-[var(--tl-border,rgba(148,163,184,0.1))]">
                <button
                  type="button"
                  onClick={() => onFeedback(candidate.refKey, 'show_less')}
                  title={labels.showLess}
                  aria-label={labels.showLess}
                  className="music-tier1 h-7 px-2 justify-center leading-tight rounded-lg text-[11px] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] inline-flex items-center gap-1"
                >
                  <ThumbsDown size={12} />
                  <span>{labels.showLess}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onFeedback(candidate.refKey, 'hide')}
                  title={labels.hide}
                  aria-label={labels.hide}
                  className="music-tier1 w-7 h-7 rounded-lg flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-rose-400 hover:bg-rose-500/10"
                >
                  <EyeOff size={12} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
