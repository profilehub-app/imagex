/**
 * Visual colored category cards with tilted square cover (`rotate(22deg)`) in the bottom-right corner
 * (Plan 3 §5.2, §5.3 & Master Plan Phase 5) + `MusicMoodStripGrid` (4px colored left accent bar).
 */

import React from 'react';
import { Disc3 } from 'lucide-react';

export interface CanonicalMoodItem {
  slug: string;
  labelPt: string;
  labelEn: string;
  accentHex: string;
  surfaceBg: string;
  coverUrl?: string | null;
}

export const CANONICAL_MOOD_CATALOG: readonly CanonicalMoodItem[] = [
  { slug: 'focus', labelPt: 'Foco', labelEn: 'Focus', accentHex: '#38bdf8', surfaceBg: 'linear-gradient(135deg, #0369a1 0%, #0f172a 100%)' },
  { slug: 'workout', labelPt: 'Treino', labelEn: 'Workout', accentHex: '#f97316', surfaceBg: 'linear-gradient(135deg, #c2410c 0%, #1e1b4b 100%)' },
  { slug: 'relax', labelPt: 'Relaxar', labelEn: 'Relax', accentHex: '#10b981', surfaceBg: 'linear-gradient(135deg, #047857 0%, #0f172a 100%)' },
  { slug: 'commute', labelPt: 'Trânsito', labelEn: 'Commute', accentHex: '#06b6d4', surfaceBg: 'linear-gradient(135deg, #0e7490 0%, #111827 100%)' },
  { slug: 'energy', labelPt: 'Energia', labelEn: 'Energy', accentHex: '#eab308', surfaceBg: 'linear-gradient(135deg, #a16207 0%, #1c1917 100%)' },
  { slug: 'party', labelPt: 'Festa', labelEn: 'Party', accentHex: '#ec4899', surfaceBg: 'linear-gradient(135deg, #be185d 0%, #1e1b4b 100%)' },
  { slug: 'sleep', labelPt: 'Dormir', labelEn: 'Sleep', accentHex: '#6366f1', surfaceBg: 'linear-gradient(135deg, #3730a3 0%, #090d16 100%)' },
  { slug: 'romance', labelPt: 'Romance', labelEn: 'Romance', accentHex: '#f43f5e', surfaceBg: 'linear-gradient(135deg, #9f1239 0%, #1f1224 100%)' },
  { slug: 'pop', labelPt: 'Pop', labelEn: 'Pop', accentHex: '#a855f7', surfaceBg: 'linear-gradient(135deg, #7e22ce 0%, #17102a 100%)' },
  { slug: 'rock', labelPt: 'Rock', labelEn: 'Rock', accentHex: '#ef4444', surfaceBg: 'linear-gradient(135deg, #991b1b 0%, #18181b 100%)' },
  { slug: 'hip_hop', labelPt: 'Hip-Hop', labelEn: 'Hip-Hop', accentHex: '#f59e0b', surfaceBg: 'linear-gradient(135deg, #b45309 0%, #18181b 100%)' },
  { slug: 'mpb_brazil', labelPt: 'MPB & Brasil', labelEn: 'MPB & Brazil', accentHex: '#22c55e', surfaceBg: 'linear-gradient(135deg, #15803d 0%, #0c1f17 100%)' },
];

export interface MusicCategoryCardGridProps {
  locale: 'pt-BR' | 'en-US';
  items?: readonly CanonicalMoodItem[];
  sampleCovers?: string[];
  onSelect: (slug: string, label: string) => void;
}

export const MusicCategoryCardGrid: React.FC<MusicCategoryCardGridProps> = ({
  locale,
  items = CANONICAL_MOOD_CATALOG,
  sampleCovers = [],
  onSelect,
}) => {
  const isPt = locale === 'pt-BR';

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
      {items.map((item, idx) => {
        const label = isPt ? item.labelPt : item.labelEn;
        const coverSrc = item.coverUrl || (sampleCovers.length > 0 ? sampleCovers[idx % sampleCovers.length] : null);
        return (
          <button
            key={item.slug}
            type="button"
            onClick={() => onSelect(item.slug, label)}
            style={{ background: item.surfaceBg }}
            className="music-category-card group relative h-[88px] sm:h-[104px] rounded-xl p-3.5 text-left overflow-hidden border border-white/10 shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] active:scale-[0.98] transition-transform"
          >
            <span className="relative z-10 text-sm sm:text-base font-extrabold text-white drop-shadow-sm line-clamp-2 max-w-[70%] block">
              {label}
            </span>
            <div
              className="music-category-tilt-art absolute -bottom-2 -right-2 w-16 h-16 sm:w-[74px] sm:h-[74px] rounded-lg overflow-hidden shadow-xl border border-white/15 bg-black/30 flex items-center justify-center"
              style={{ transform: 'rotate(22deg)' }}
              aria-hidden="true"
            >
              {coverSrc ? (
                <img src={coverSrc} alt="" loading="lazy" className="w-full h-full object-cover" />
              ) : (
                <Disc3 size={28} style={{ color: item.accentHex }} />
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
};

export interface MusicMoodStripGridProps {
  locale: 'pt-BR' | 'en-US';
  items?: readonly CanonicalMoodItem[];
  onSelect: (slug: string, label: string) => void;
}

export const MusicMoodStripGrid: React.FC<MusicMoodStripGridProps> = ({
  locale,
  items = CANONICAL_MOOD_CATALOG,
  onSelect,
}) => {
  const isPt = locale === 'pt-BR';

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
      {items.map((item) => {
        const label = isPt ? item.labelPt : item.labelEn;
        return (
          <button
            key={item.slug}
            type="button"
            onClick={() => onSelect(item.slug, label)}
            className="h-12 rounded-lg bg-[var(--tl-surface-elevated,rgba(30,41,59,0.7))] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.16))] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex items-center gap-3 pr-3 overflow-hidden text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)]"
          >
            <span
              className="w-1 h-full shrink-0"
              style={{ backgroundColor: item.accentHex }}
              aria-hidden="true"
            />
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );
};
