/**
 * Desktop & Intermediate top bar (`56px`) for Music Hub (Plan 3 §1.1 & §3.1).
 * Contains: < > history, Home, Search + Explore shortcut, SafeModeToggleButton,
 * Notifications bell, Recent History, and Profile/Avatar button.
 */

import React from 'react';
import {
  Bell,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  EyeOff,
  Home,
  Search,
  UserRound,
  WifiOff,
  X,
} from 'lucide-react';
import { SafeModeToggleButton } from '../../common/SafeModeToggleButton';
import type { MusicRouteState } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';

export interface MusicTopBarProps {
  route: MusicRouteState;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onSearchSubmit: (q: string) => void;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onForward: () => void;
  isOfflineShell?: boolean;
}

export const MusicTopBar: React.FC<MusicTopBarProps> = ({
  route,
  searchQuery,
  onSearchQueryChange,
  onSearchSubmit,
  onNavigate,
  onBack,
  onForward,
  isOfflineShell = false,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const setNotificationDrawerOpen = useAppStore((s) => s.setNotificationDrawerOpen);
  const unreadCount = useAppStore((s) => s.notifications.filter((n) => !n.isRead).length);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const privateSessionActive = useMusicPreferencesStore((s) => s.isPrivateSessionActive());
  const clearPrivateSession = useMusicPreferencesStore((s) => s.clearPrivateSession);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);

  return (
    <header className="music-hub-desktop-topbar" role="banner">
      {/* Left: History + Home */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onBack}
          aria-label={t.back}
          title={t.back}
          className="w-9 h-9 rounded-full flex items-center justify-center bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
        >
          <ChevronLeft size={18} />
        </button>
        <button
          type="button"
          onClick={onForward}
          aria-label={t.forward}
          title={t.forward}
          className="w-9 h-9 rounded-full flex items-center justify-center bg-[var(--tl-surface,#111827)] border border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
        >
          <ChevronRight size={18} />
        </button>
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'home' })}
          aria-label={t.nav.home}
          aria-current={route.screen === 'home' ? 'page' : undefined}
          title={t.nav.home}
          className={`w-10 h-10 rounded-full flex items-center justify-center border transition-colors ${
            route.screen === 'home'
              ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
              : 'bg-[var(--tl-surface,#111827)] border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
          }`}
        >
          <Home size={18} />
        </button>
      </div>

      {/* Center: Search bar + Explore shortcut */}
      <form
        className="flex-1 max-w-[560px] flex items-center gap-2 bg-[var(--tl-surface,#111827)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] focus-within:border-[var(--tl-accent,#38bdf8)] rounded-full px-3 h-10 transition-colors"
        onSubmit={(e) => {
          e.preventDefault();
          onSearchSubmit(searchQuery);
        }}
      >
        <Search size={16} className="text-[var(--tl-text-secondary,#94a3b8)] shrink-0" />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onFocus={() => {
            if (route.screen !== 'search') {
              onNavigate({ screen: 'search', q: searchQuery || undefined });
            }
          }}
          placeholder={t.topBar.searchPlaceholder}
          aria-label={t.nav.search}
          className="flex-1 min-w-0 bg-transparent text-sm text-[var(--tl-text-primary,#f1f5f9)] placeholder:text-[var(--tl-text-secondary,#94a3b8)] focus:outline-none"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => onSearchQueryChange('')}
            aria-label={t.topBar.clearSearch}
            className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
          >
            <X size={14} />
          </button>
        )}
        <span className="h-4 w-px bg-[var(--tl-border,rgba(148,163,184,0.2))]" aria-hidden="true" />
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'explore' })}
          aria-label={t.topBar.exploreShortcut}
          title={t.topBar.exploreShortcut}
          className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
            route.screen === 'explore' || route.screen === 'mood'
              ? 'text-[var(--music-accent-strong)]'
              : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]'
          }`}
        >
          <Compass size={17} />
        </button>
      </form>

      {/* Right: Private/Offline badges, Safe Mode, Bell, History, Profile */}
      <div className="flex items-center gap-1.5 shrink-0">
        {(isOfflineShell || offlineModeManual) && (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-300 border border-amber-400/30">
            <WifiOff size={12} />
            {t.offlineBadge}
          </span>
        )}
        {privateSessionActive && (
          <button
            type="button"
            onClick={clearPrivateSession}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-purple-500/20 text-purple-200 border border-purple-400/35 hover:bg-purple-500/30 transition-colors"
          >
            <EyeOff size={12} />
            {t.topBar.privateSessionBadge}
          </button>
        )}

        {!isOfflineShell && <SafeModeToggleButton variant="header" />}

        {!isOfflineShell && (
          <button
            type="button"
            onClick={() => setNotificationDrawerOpen(true)}
            aria-label={t.topBar.notifications}
            title={t.topBar.notifications}
            className="relative w-9 h-9 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] transition-colors"
          >
            <Bell size={17} />
            {unreadCount > 0 && (
              <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent,#38bdf8)]" />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={() => onNavigate({ screen: 'history' })}
          aria-label={t.topBar.recentHistory}
          title={t.topBar.recentHistory}
          className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
            route.screen === 'history'
              ? 'text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))]'
              : 'text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
          }`}
        >
          <Clock size={17} />
        </button>

        <button
          type="button"
          onClick={() => onNavigate({ screen: 'profile' })}
          aria-label={t.topBar.profileMenu}
          title={t.topBar.profileMenu}
          className={`w-9 h-9 rounded-full flex items-center justify-center border transition-colors ${
            route.screen === 'profile'
              ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
              : 'bg-[var(--tl-surface,#111827)] border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
          }`}
        >
          <UserRound size={17} />
        </button>
      </div>
    </header>
  );
};
