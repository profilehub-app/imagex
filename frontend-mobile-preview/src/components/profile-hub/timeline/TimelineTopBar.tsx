import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Home,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { SafeModeToggleButton } from '../../common/SafeModeToggleButton';
import { NotificationBellButton } from '../../common/NotificationBellButton';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { isNotificationVisibleInSafeMode } from '../../../services/safeModeRuntime';
import { translations } from '../../../i18n/translations';

export interface TimelineTopBarProps {
  isEn: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoHome: () => void;
  searchQuery: string;
  searchPlaceholder: string;
  omniSearchLoading: boolean;
  onSearchQueryChange: (value: string) => void;
  onSearchClear: () => void;
  onSearchSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  canRefresh: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
  toolbarAction?: React.ReactNode;
  onResetAlgorithm?: () => void;
  onManageSources?: () => void;
}

export const TimelineTopBar: React.FC<TimelineTopBarProps> = ({
  isEn,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onGoHome,
  searchQuery,
  searchPlaceholder,
  omniSearchLoading,
  onSearchQueryChange,
  onSearchClear,
  onSearchSubmit,
  canRefresh,
  isRefreshing,
  onRefresh,
  toolbarAction,
  onResetAlgorithm,
  onManageSources,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const setNotificationDrawerOpen = useAppStore((s) => s.setNotificationDrawerOpen);
  const notifications = useAppStore((s) => s.notifications);
  const albums = useAppStore((s) => s.albums);
  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const musicSafeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);
  const unreadCount = useMemo(() => {
    if (!safeModeEnabled) return notifications.filter((n) => !n.isRead).length;
    return notifications.filter(
      (n) => !n.isRead && isNotificationVisibleInSafeMode(n, albums, musicSafeLocked),
    ).length;
  }, [notifications, albums, safeModeEnabled, musicSafeLocked]);
  const bellAriaLabel =
    unreadCount > 0
      ? unreadCount === 1
        ? tl.notificationsUnreadOne
        : tl.notificationsUnreadMany.replace('{count}', String(unreadCount))
      : tl.notifications;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <header className="tl-top-bar" data-timeline-topbar="true">
      <div className="tl-top-bar-inner">
      {/* Left: History navigation + Home */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onGoBack}
          disabled={!canGoBack}
          aria-label={tl.historyBack}
          title={tl.historyBack}
          data-timeline-history-back="true"
          className="tl-tier1 inline-flex h-9 w-9 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          <ChevronLeft size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onGoForward}
          disabled={!canGoForward}
          aria-label={tl.historyForward}
          title={tl.historyForward}
          data-timeline-history-forward="true"
          className="tl-tier1 inline-flex h-9 w-9 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          <ChevronRight size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onGoHome}
          aria-label={tl.mobileNavHome}
          title={tl.mobileNavHome}
          data-timeline-home-btn="true"
          className="tl-tier1 inline-flex h-9 w-9 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] transition-colors cursor-pointer"
        >
          <Home size={16} aria-hidden="true" />
        </button>
      </div>

      {/* Center: Single pill Omni-Search */}
      <form
        role="search"
        onSubmit={onSearchSubmit}
        className="flex-1 min-w-0 max-w-[540px] mx-auto flex items-center"
      >
        <div className="tl-top-search-pill flex h-9 w-full items-center gap-2 rounded-full border border-transparent bg-[var(--tl-surface-elevated)] px-3.5 focus-within:border-[var(--tl-accent-border)] focus-within:bg-[var(--tl-surface)] transition-colors">
          <Search size={15} aria-hidden="true" className="text-[var(--tl-text-muted)] shrink-0" />
          <input
            type="search"
            data-omni-search-input="true"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="w-full min-w-0 bg-transparent text-xs sm:text-sm text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={onSearchClear}
              aria-label={isEn ? 'Clear search' : 'Limpar busca'}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--tl-text-muted)] hover:bg-[var(--tl-surface-hover)] hover:text-[var(--tl-text-primary)] cursor-pointer"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="submit"
            data-omni-search-submit="true"
            aria-label={isEn ? 'Search all sources' : 'Pesquisar em todas as fontes'}
            title={isEn ? 'Search all sources' : 'Pesquisar em todas as fontes'}
            className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-full bg-[var(--tl-accent-soft)] border border-[var(--tl-accent-border)] px-3 text-[11px] font-semibold leading-tight text-[var(--tl-accent-text-strong)] hover:bg-[var(--tl-accent)] hover:text-[var(--tl-accent-contrast)] transition-colors cursor-pointer"
          >
            {omniSearchLoading ? (
              <Loader2 size={13} aria-hidden="true" className="animate-spin" />
            ) : (
              <span>{isEn ? 'Search' : 'Buscar'}</span>
            )}
          </button>
        </div>
      </form>

      {/* Right: Progressive disclosure 1 + 2 + Overflow (strict h-9 parity) */}
      <div className="flex items-center gap-2 shrink-0 relative">
        {canRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            aria-busy={isRefreshing}
            aria-label={isEn ? 'Refresh' : 'Atualizar'}
            title={isEn ? 'Refresh' : 'Atualizar'}
            className="tl-tier1 tl-workspace-refresh inline-flex h-9 w-9 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <RefreshCw size={15} aria-hidden="true" className={isRefreshing ? 'animate-spin' : ''} />
          </button>
        )}
        <SafeModeToggleButton variant="toolbar" className="h-9 min-h-9" />
        <NotificationBellButton
          onClick={() => setNotificationDrawerOpen(true)}
          unreadCount={unreadCount}
          title={tl.notifications}
          ariaLabel={bellAriaLabel}
          iconSize={16}
          className="tl-tier1 relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] transition-colors cursor-pointer"
          unreadDotClassName="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent)] ring-2 ring-[var(--tl-surface)]"
        />
        <button
          ref={triggerRef}
          type="button"
          data-timeline-topbar-overflow="true"
          aria-expanded={menuOpen}
          aria-label={isEn ? 'Timeline options' : 'Opções da Timeline'}
          title={isEn ? 'Timeline options' : 'Opções da Timeline'}
          onClick={() => setMenuOpen((prev) => !prev)}
          className="tl-tier1 inline-flex h-9 w-9 items-center justify-center rounded-full border border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:border-[var(--tl-border-strong)] hover:text-[var(--tl-text-primary)] cursor-pointer transition-colors"
        >
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>

        {menuOpen && (
          <div
            ref={menuRef}
            className="absolute right-0 top-full mt-2 w-60 rounded-xl border border-[var(--tl-border-strong)] bg-[var(--tl-surface-elevated)] p-1.5 shadow-2xl z-40 flex flex-col gap-1"
          >
            {toolbarAction && (
              <div className="px-1 py-0.5 flex items-center justify-between">
                {toolbarAction}
              </div>
            )}
            {onManageSources && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onManageSources();
                }}
                className="w-full h-9 text-left px-3 rounded-lg text-xs font-medium leading-tight text-[var(--tl-text-primary)] hover:bg-[var(--tl-surface-hover)] flex items-center gap-2 cursor-pointer transition-colors"
              >
                <SlidersHorizontal size={14} className="text-[var(--tl-accent-text)] shrink-0" />
                <span>{tl.manageSources}</span>
              </button>
            )}
            {onResetAlgorithm && (
              <button
                type="button"
                data-timeline-reset-algo="true"
                onClick={() => {
                  setMenuOpen(false);
                  onResetAlgorithm();
                }}
                className="w-full h-9 text-left px-3 rounded-lg text-xs font-medium leading-tight text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-hover)] hover:text-[var(--tl-text-primary)] flex items-center gap-2 cursor-pointer transition-colors"
              >
                <RotateCcw size={14} className="opacity-80 shrink-0" />
                <span>{tl.resetAlgorithm}</span>
              </button>
            )}
          </div>
        )}
      </div>
      </div>
    </header>
  );
};
