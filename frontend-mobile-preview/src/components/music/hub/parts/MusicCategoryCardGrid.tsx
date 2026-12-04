/**
 * Visual colored category cards with bespoke tilted genre artwork badges (`rotate(16deg)`)
 * in the bottom-right corner (Plan 3 §5.2, §5.3 & Master Plan Phase 5)
 * + `MusicMoodStripGrid` (4px colored left accent bar).
 */

import { MusicSafeImage } from './MusicSafeImage';
import React from 'react';
import {
  Car,
  Coffee,
  Disc3,
  Dumbbell,
  Flame,
  Globe,
  Guitar,
  Headphones,
  Heart,
  Mic2,
  Moon,
  Music,
  Music2,
  Music4,
  Radio,
  Sparkles,
  Star,
  Sun,
  Waves,
  Zap,
  type LucideIcon,
} from 'lucide-react';

export interface CanonicalMoodItem {
  slug: string;
  labelPt: string;
  labelEn: string;
  accentHex: string;
  surfaceBg: string;
  coverUrl?: string | null;
}

export const CANONICAL_MOOD_CATALOG: readonly CanonicalMoodItem[] = [
  { slug: 'focus', labelPt: 'Foco', labelEn: 'Focus', accentHex: '#38bdf8', surfaceBg: 'linear-gradient(135deg, #0284c7 0%, #0f172a 100%)' },
  { slug: 'workout', labelPt: 'Treino', labelEn: 'Workout', accentHex: '#f97316', surfaceBg: 'linear-gradient(135deg, #ea580c 0%, #2e1065 100%)' },
  { slug: 'relax', labelPt: 'Relaxar', labelEn: 'Relax', accentHex: '#10b981', surfaceBg: 'linear-gradient(135deg, #059669 0%, #0f172a 100%)' },
  { slug: 'commute', labelPt: 'Trânsito', labelEn: 'Commute', accentHex: '#06b6d4', surfaceBg: 'linear-gradient(135deg, #0891b2 0%, #111827 100%)' },
  { slug: 'energy', labelPt: 'Energia', labelEn: 'Energy', accentHex: '#eab308', surfaceBg: 'linear-gradient(135deg, #ca8a04 0%, #1c1917 100%)' },
  { slug: 'party', labelPt: 'Festa', labelEn: 'Party', accentHex: '#ec4899', surfaceBg: 'linear-gradient(135deg, #db2777 0%, #1e1b4b 100%)' },
  { slug: 'sleep', labelPt: 'Dormir', labelEn: 'Sleep', accentHex: '#6366f1', surfaceBg: 'linear-gradient(135deg, #4338ca 0%, #090d16 100%)' },
  { slug: 'romance', labelPt: 'Romance', labelEn: 'Romance', accentHex: '#f43f5e', surfaceBg: 'linear-gradient(135deg, #be123c 0%, #1f1224 100%)' },
  { slug: 'pop', labelPt: 'Pop', labelEn: 'Pop', accentHex: '#a855f7', surfaceBg: 'linear-gradient(135deg, #9333ea 0%, #17102a 100%)' },
  { slug: 'rock', labelPt: 'Rock', labelEn: 'Rock', accentHex: '#ef4444', surfaceBg: 'linear-gradient(135deg, #b91c1c 0%, #18181b 100%)' },
  { slug: 'hip_hop', labelPt: 'Hip-Hop', labelEn: 'Hip-Hop', accentHex: '#f59e0b', surfaceBg: 'linear-gradient(135deg, #d97706 0%, #18181b 100%)' },
  { slug: 'mpb_brazil', labelPt: 'MPB & Brasil', labelEn: 'MPB & Brazil', accentHex: '#22c55e', surfaceBg: 'linear-gradient(135deg, #16a34a 0%, #0c1f17 100%)' },
];

export const EXTENDED_GENRE_CATALOG: readonly CanonicalMoodItem[] = [
  { slug: 'sertanejo', labelPt: 'Sertanejo', labelEn: 'Sertanejo', accentHex: '#fb923c', surfaceBg: 'linear-gradient(135deg, #c2410c 0%, #271710 100%)' },
  { slug: 'funk_brasil', labelPt: 'Funk Brasil', labelEn: 'Brazilian Funk', accentHex: '#facc15', surfaceBg: 'linear-gradient(135deg, #eab308 0%, #3b0764 100%)' },
  { slug: 'electronic', labelPt: 'Eletrônica', labelEn: 'Electronic', accentHex: '#22d3ee', surfaceBg: 'linear-gradient(135deg, #0e7490 0%, #1e1b4b 100%)' },
  { slug: 'indie', labelPt: 'Indie & Alternativo', labelEn: 'Indie & Alt', accentHex: '#fb7185', surfaceBg: 'linear-gradient(135deg, #e11d48 0%, #172554 100%)' },
  { slug: 'rnb_soul', labelPt: 'R&B & Soul', labelEn: 'R&B & Soul', accentHex: '#c084fc', surfaceBg: 'linear-gradient(135deg, #7e22ce 0%, #1c1917 100%)' },
  { slug: 'jazz', labelPt: 'Jazz & Blues', labelEn: 'Jazz & Blues', accentHex: '#60a5fa', surfaceBg: 'linear-gradient(135deg, #1d4ed8 0%, #0f172a 100%)' },
  { slug: 'classical', labelPt: 'Clássica', labelEn: 'Classical', accentHex: '#cbd5e1', surfaceBg: 'linear-gradient(135deg, #475569 0%, #0f172a 100%)' },
  { slug: 'lofi', labelPt: 'Lo-Fi & Chill', labelEn: 'Lo-Fi & Chill', accentHex: '#818cf8', surfaceBg: 'linear-gradient(135deg, #4f46e5 0%, #1e1b4b 100%)' },
  { slug: 'metal', labelPt: 'Metal & Hard Rock', labelEn: 'Metal', accentHex: '#f87171', surfaceBg: 'linear-gradient(135deg, #7f1d1d 0%, #09090b 100%)' },
  { slug: 'kpop', labelPt: 'K-Pop', labelEn: 'K-Pop', accentHex: '#f472b6', surfaceBg: 'linear-gradient(135deg, #be185d 0%, #3b0764 100%)' },
  { slug: 'latin', labelPt: 'Latina & Reggaeton', labelEn: 'Latin', accentHex: '#34d399', surfaceBg: 'linear-gradient(135deg, #047857 0%, #7c2d12 100%)' },
  { slug: 'acoustic', labelPt: 'Acústico', labelEn: 'Acoustic', accentHex: '#fbbf24', surfaceBg: 'linear-gradient(135deg, #b45309 0%, #14532d 100%)' },
];

export const ALL_MOOD_GENRE_CATALOG: readonly CanonicalMoodItem[] = [
  ...CANONICAL_MOOD_CATALOG,
  ...EXTENDED_GENRE_CATALOG,
];

const MOOD_ICON_MAP: Record<string, LucideIcon> = {
  focus: Headphones,
  workout: Dumbbell,
  relax: Waves,
  commute: Car,
  energy: Zap,
  party: Sparkles,
  sleep: Moon,
  romance: Heart,
  pop: Star,
  rock: Guitar,
  hip_hop: Radio,
  mpb_brazil: Sun,
  sertanejo: Guitar,
  funk_brasil: Flame,
  electronic: Disc3,
  indie: Music4,
  rnb_soul: Mic2,
  jazz: Music2,
  classical: Music,
  lofi: Coffee,
  metal: Zap,
  kpop: Sparkles,
  latin: Globe,
  acoustic: Music2,
};

export interface MusicCategoryCardGridProps {
  locale: 'pt-BR' | 'en-US';
  items?: readonly CanonicalMoodItem[];
  sampleCovers?: string[];
  onSelect: (slug: string, label: string) => void;
}

export const MusicCategoryCardGrid: React.FC<MusicCategoryCardGridProps> = ({
  locale,
  items = ALL_MOOD_GENRE_CATALOG,
  onSelect,
}) => {
  const isPt = locale === 'pt-BR';

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
      {items.map((item) => {
        const label = isPt ? item.labelPt : item.labelEn;
        const Icon = MOOD_ICON_MAP[item.slug] || Disc3;
        return (
          <button
            key={item.slug}
            type="button"
            onClick={() => onSelect(item.slug, label)}
            style={{ background: item.surfaceBg }}
            className="music-category-card group relative h-[92px] sm:h-[108px] rounded-xl p-3.5 text-left overflow-hidden border border-white/10 shadow-sm hover:shadow-xl hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus,#38bdf8)] active:scale-[0.98] transition-[transform,box-shadow] duration-200"
          >
            {/* Subtle luminous ambient glow */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-6 -left-6 w-24 h-24 rounded-full opacity-25 blur-2xl"
              style={{ backgroundColor: item.accentHex }}
            />

            <span className="relative z-10 text-sm sm:text-base font-extrabold text-white drop-shadow-sm line-clamp-2 max-w-[70%] block">
              {label}
            </span>

            {/* Bespoke tilted editorial emblem (never repeats unrelated local album art) */}
            <div
              className="music-category-tilt-art absolute -bottom-2.5 -right-2.5 w-16 h-16 sm:w-[74px] sm:h-[74px] rounded-xl overflow-hidden shadow-xl border border-white/20 bg-black/25 backdrop-blur-sm flex items-center justify-center"
              style={{ transform: 'rotate(22deg)' }}
              aria-hidden="true"
            >
              <MusicSafeImage
                src={item.coverUrl}
                alt=""
                loading="lazy"
                className="w-full h-full object-cover"
                fallback={(
                  <Icon size={30} strokeWidth={2.2} style={{ color: item.accentHex }} className="drop-shadow" />
                )}
              />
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
