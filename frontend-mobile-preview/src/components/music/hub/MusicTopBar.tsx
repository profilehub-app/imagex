/**
 * Desktop & Intermediate top bar (`56px`) for Music Hub (Plan 3 §1.1 & §3.1).
 * Contains: < > history, Home, Search + Explore shortcut, SafeModeToggleButton,
 * Notifications bell, Recent History, and Profile/Avatar button.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  EyeOff,
  Home,
  Keyboard,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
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
  onOpenEqualizer?: () => void;
  onOpenShortcuts?: () => void;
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
  onOpenEqualizer,
  onOpenShortcuts,
  isOfflineShell = false,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const setNotificationDrawerOpen = useAppStore((s) => s.setNotificationDrawerOpen);
  const unreadCount = useAppStore((s) => s.notifications.filter((n) => !n.isRead).length);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const am = t.avatarMenu;

  const privateSessionActive = useMusicPreferencesStore((s) => s.isPrivateSessionActive());
  const togglePrivateSession = useMusicPreferencesStore((s) => s.togglePrivateSession);
  const clearPrivateSession = useMusicPreferencesStore((s) => s.clearPrivateSession);
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const setOfflineModeManual = useMusicPreferencesStore((s) => s.setOfflineModeManual);

  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false);
  const avatarMenuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!avatarMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (avatarMenuRef.current && !avatarMenuRef.current.contains(e.target as Node)) {
        setAvatarMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAvatarMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [avatarMenuOpen]);

  useEffect(() => {
    const onFocusSearch = () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener('imagex:music-focus-search', onFocusSearch);
    return () => window.removeEventListener('imagex:music-focus-search', onFocusSearch);
  }, []);

  return (
    <header className="music-hub-desktop-topbar relative z-40" role="banner">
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
          ref={searchInputRef}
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

        <div ref={avatarMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setAvatarMenuOpen((v) => !v)}
            aria-label={t.topBar.profileMenu}
            aria-expanded={avatarMenuOpen}
            aria-haspopup="menu"
            title={t.topBar.profileMenu}
            className={`w-9 h-9 rounded-full flex items-center justify-center border transition-colors ${
              avatarMenuOpen || route.screen === 'profile' || route.screen === 'preferences'
                ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
                : 'bg-[var(--tl-surface,#111827)] border-[var(--tl-border,rgba(148,163,184,0.16))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <UserRound size={17} />
          </button>

          {avatarMenuOpen && (
            <div
              role="menu"
              aria-label={t.topBar.profileMenu}
              className="absolute right-0 mt-2 w-64 rounded-2xl bg-[var(--tl-surface-elevated,#151e30)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] shadow-2xl p-1.5 z-50 space-y-0.5"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAvatarMenuOpen(false);
                  onNavigate({ screen: 'profile' });
                }}
                className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
              >
                <UserRound size={14} className="text-[var(--music-accent-strong)]" />
                {am.profile}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAvatarMenuOpen(false);
                  onNavigate({ screen: 'history' });
                }}
                className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
              >
                <Clock size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                {am.history}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAvatarMenuOpen(false);
                  onNavigate({ screen: 'recap' });
                }}
                className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
              >
                <Sparkles size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                {am.recap}
              </button>

              <div className="my-1 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={offlineModeManual}
                onClick={() => setOfflineModeManual(!offlineModeManual)}
                className="w-full px-3 py-2 rounded-xl text-left hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center justify-between gap-2"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <WifiOff
                    size={14}
                    className={offlineModeManual ? 'text-amber-300' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                      {am.offlineMode}
                    </span>
                    <span className="block text-[10px] text-[var(--tl-text-secondary,#94a3b8)] truncate">
                      {am.offlineModeHint}
                    </span>
                  </span>
                </span>
                <span
                  className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                    offlineModeManual ? 'bg-amber-400' : 'bg-slate-600'
                  }`}
                />
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={privateSessionActive}
                onClick={() => togglePrivateSession(6)}
                className="w-full px-3 py-2 rounded-xl text-left hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center justify-between gap-2"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <EyeOff
                    size={14}
                    className={privateSessionActive ? 'text-purple-300' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                      {am.privateSession}
                    </span>
                    <span className="block text-[10px] text-[var(--tl-text-secondary,#94a3b8)] truncate">
                      {am.privateSessionHint}
                    </span>
                  </span>
                </span>
                <span
                  className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                    privateSessionActive ? 'bg-purple-400' : 'bg-slate-600'
                  }`}
                />
              </button>

              <div className="my-1 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]" />

              {onOpenEqualizer && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAvatarMenuOpen(false);
                    onOpenEqualizer();
                  }}
                  className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
                >
                  <SlidersHorizontal size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                  {am.equalizer}
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAvatarMenuOpen(false);
                  onNavigate({ screen: 'preferences' });
                }}
                className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
              >
                <Settings size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                {am.preferences}
              </button>

              {onOpenShortcuts && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAvatarMenuOpen(false);
                    onOpenShortcuts();
                  }}
                  className="w-full px-3 py-2 rounded-xl text-left text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] flex items-center gap-2.5"
                >
                  <Keyboard size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                  {am.shortcuts}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
