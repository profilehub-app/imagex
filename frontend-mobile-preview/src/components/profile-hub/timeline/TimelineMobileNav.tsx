import React, { useLayoutEffect, useRef } from 'react';
import { Compass, Home, Layers, Search } from 'lucide-react';
import { translations } from '../../../i18n/translations';

export interface TimelineMobileNavProps {
  isEn: boolean;
  activeTab: 'home' | 'explore' | 'search' | 'sources';
  sourcesCount: number;
  onSelectHome: () => void;
  onSelectExplore: () => void;
  onSelectSearch: () => void;
  onOpenSources: (trigger?: HTMLElement) => void;
}

export const TimelineMobileNav: React.FC<TimelineMobileNavProps> = ({
  isEn,
  activeTab,
  sourcesCount,
  onSelectHome,
  onSelectExplore,
  onSelectSearch,
  onOpenSources,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const navRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const el = navRef.current;
    const root = document.documentElement;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      const computed = window.getComputedStyle(el);
      const isVisible = rect.height > 0 && computed.display !== 'none';
      const bottomOffset = parseFloat(computed.bottom) || 0;
      const clearance = isVisible ? Math.ceil(rect.height + bottomOffset) : 0;
      root.style.setProperty('--timeline-nav-height', `${clearance}px`);
    };
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(el);
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      root.style.setProperty('--timeline-nav-height', '0px');
    };
  }, []);

  const btnClass = (isActive: boolean) =>
    `tl-tier1 min-w-[44px] min-h-[44px] flex-1 flex flex-col items-center justify-center gap-0.5 px-1 py-1 cursor-pointer transition-colors ${
      isActive
        ? 'text-[var(--tl-accent-text-strong,var(--tl-accent,#38bdf8))]'
        : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
    }`;

  return (
    <nav
      ref={navRef}
      data-timeline-mobile-nav="true"
      aria-label={isEn ? 'Mobile navigation' : 'Navegação mobile'}
      className="tl-mobile-bottom-nav"
    >
      <button
        type="button"
        data-mobile-nav="home"
        aria-current={activeTab === 'home' ? 'page' : undefined}
        onClick={onSelectHome}
        className={btnClass(activeTab === 'home')}
      >
        <Home size={20} aria-hidden="true" />
        <span className="text-[10px] sm:text-[11px] font-semibold leading-tight truncate max-w-full">
          {tl.mobileNavHome}
        </span>
      </button>
      <button
        type="button"
        data-mobile-nav="explore"
        aria-current={activeTab === 'explore' ? 'page' : undefined}
        onClick={onSelectExplore}
        className={btnClass(activeTab === 'explore')}
      >
        <Compass size={20} aria-hidden="true" />
        <span className="text-[10px] sm:text-[11px] font-semibold leading-tight truncate max-w-full">
          {tl.mobileNavExplore}
        </span>
      </button>
      <button
        type="button"
        data-mobile-nav="search"
        aria-current={activeTab === 'search' ? 'page' : undefined}
        onClick={onSelectSearch}
        className={btnClass(activeTab === 'search')}
      >
        <Search size={20} aria-hidden="true" />
        <span className="text-[10px] sm:text-[11px] font-semibold leading-tight truncate max-w-full">
          {tl.mobileNavSearch}
        </span>
      </button>
      <button
        type="button"
        data-mobile-nav="sources"
        aria-current={activeTab === 'sources' ? 'page' : undefined}
        onClick={(e) => onOpenSources(e.currentTarget)}
        className={btnClass(activeTab === 'sources')}
      >
        <span className="relative inline-flex items-center justify-center">
          <Layers size={20} aria-hidden="true" />
          {sourcesCount > 0 && (
            <span className="absolute -top-1 -right-3 min-w-[16px] h-4 px-1 rounded-full bg-[var(--tl-surface-elevated)] border border-[var(--tl-border)] text-[9px] font-mono leading-none inline-flex items-center justify-center">
              {sourcesCount}
            </span>
          )}
        </span>
        <span className="text-[10px] sm:text-[11px] font-semibold leading-tight truncate max-w-full">
          {tl.mobileNavSources}
        </span>
      </button>
    </nav>
  );
};
