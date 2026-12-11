import type { RefObject } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { translations } from '../../../../i18n/translations';
import { useAppStore } from '../../../../store/useAppStore';
import { isMusicMotionDisabled } from './musicLivingMotion';

export function MusicShelfArrows({ scrollerRef }: { scrollerRef: RefObject<HTMLDivElement> }) {
  const language = useAppStore((s) => s.settings.language);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const stepScroll = (direction: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const step = Math.max(180, el.clientWidth - 180);
    el.scrollBy({ left: direction * step, behavior: isMusicMotionDisabled() ? 'instant' : 'smooth' });
  };

  return (
    <div className="hidden md:flex items-center gap-1">
      <button
        type="button"
        onClick={() => stepScroll(-1)}
        aria-label={t.scrollShelfLeft}
        className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
      >
        <ChevronLeft size={16} />
      </button>
      <button
        type="button"
        onClick={() => stepScroll(1)}
        aria-label={t.scrollShelfRight}
        className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center border border-[var(--tl-border,rgba(148,163,184,0.18))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
      >
        <ChevronRight size={16} />
      </button>
    </div>
  );
}
