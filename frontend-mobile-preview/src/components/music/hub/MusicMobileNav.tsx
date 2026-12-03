/**
 * Mobile-First Header (`MusicMobileHeader`) + 4-tab Bottom Nav / Short-Landscape Rail (`MusicMobileNav`).
 * Plan 3 §1.1, §3.3, §3.4:
 * - Root tabs (home/explore/search/library) show [ImagexAppMark 28px + Label] to open IMAGEX drawer in 1 tap.
 * - Offline-only boot (onOpenMobileMenu === undefined) hides drawer button & shows compact Offline badge.
 * - Internal screens show [<- Back 44px].
 * - Touch targets >= 44x44px; labels scale down cleanly at 320px.
 */

import React from 'react';
import {
  ArrowLeft,
  Bell,
  Compass,
  Home,
  Library,
  Search,
  UserRound,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { SafeModeToggleButton } from '../../common/SafeModeToggleButton';
import { ImagexAppMark } from '../../profile-hub/timeline/ImagexAppMark';
import type { MusicRouteState, MusicScreenId } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { translations } from '../../../i18n/translations';

const ROOT_SCREENS = new Set<MusicScreenId>(['home', 'explore', 'search', 'library']);

export interface MusicMobileNavProps {
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onOpenMobileMenu?: () => void;
}

export const MusicMobileHeader: React.FC<MusicMobileNavProps> = ({
  route,
  onNavigate,
  onBack,
  onOpenMobileMenu,
}) => {
  const language = useAppStore((s) => s.settings.language);
  const setNotificationDrawerOpen = useAppStore((s) => s.setNotificationDrawerOpen);
  const unreadCount = useAppStore((s) => s.notifications.filter((n) => !n.isRead).length);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const isRoot = ROOT_SCREENS.has(route.screen);
  const isOfflineShell = !onOpenMobileMenu;

  const screenTitle =
    route.screen === 'explore' || route.screen === 'mood'
      ? t.nav.explore
      : route.screen === 'search'
        ? t.nav.search
        : route.screen === 'library'
          ? t.nav.library
          : route.screen === 'imports'
            ? t.nav.imports
            : route.screen === 'preferences'
              ? t.nav.preferences
              : t.appName;

  return (
    <header className="music-hub-mobile-header" role="banner">
      <div className="flex items-center gap-2 min-w-0">
        {isRoot ? (
          onOpenMobileMenu ? (
            <button
              type="button"
              onClick={onOpenMobileMenu}
              aria-label={t.openImagexMenu}
              className="min-h-[44px] pr-2 flex items-center gap-2 rounded-xl text-[var(--tl-text-primary,#f1f5f9)] active:scale-95 transition-transform"
            >
              <ImagexAppMark size={28} />
              <span className="text-base font-extrabold tracking-tight truncate">{screenTitle}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 min-h-[44px]">
              <ImagexAppMark size={28} />
              <span className="text-base font-extrabold tracking-tight truncate">{screenTitle}</span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-400/30">
                <WifiOff size={11} />
                {t.offlineBadge}
              </span>
            </div>
          )
        ) : (
          <button
            type="button"
            onClick={onBack}
            aria-label={t.back}
            className="min-w-[44px] min-h-[44px] -ml-1.5 flex items-center gap-2 rounded-full text-[var(--tl-text-primary,#f1f5f9)]"
          >
            <span className="w-10 h-10 rounded-full flex items-center justify-center hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]">
              <ArrowLeft size={20} />
            </span>
            <span className="text-base font-bold truncate">{screenTitle}</span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1 shrink-0">
        {!isOfflineShell && (
          <SafeModeToggleButton variant="mobile" className="min-w-[44px] min-h-[44px]" />
        )}
        {!isOfflineShell && (
          <button
            type="button"
            onClick={() => setNotificationDrawerOpen(true)}
            aria-label={t.topBar.notifications}
            className="relative min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)]"
          >
            <Bell size={19} />
            {unreadCount > 0 && (
              <span className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full bg-[var(--tl-accent,#38bdf8)]" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => onNavigate({ screen: 'profile' })}
          aria-label={t.topBar.profileMenu}
          className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)]"
        >
          <UserRound size={19} />
        </button>
      </div>
    </header>
  );
};

export const MusicMobileNav: React.FC<{
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState) => void;
}> = ({ route, onNavigate }) => {
  const language = useAppStore((s) => s.settings.language);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;

  const tabs: Array<{ id: MusicScreenId; label: string; icon: LucideIcon }> = [
    { id: 'home', label: t.nav.home, icon: Home },
    { id: 'explore', label: t.nav.explore, icon: Compass },
    { id: 'search', label: t.nav.search, icon: Search },
    { id: 'library', label: t.nav.library, icon: Library },
  ];

  return (
    <nav className="music-hub-mobile-nav" aria-label={t.appName}>
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const active =
          route.screen === tab.id || (tab.id === 'explore' && route.screen === 'mood');
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => onNavigate({ screen: tab.id })}
            aria-current={active ? 'page' : undefined}
            className={`min-w-[44px] min-h-[44px] flex-1 flex flex-col items-center justify-center gap-0.5 px-1 py-1 transition-colors ${
              active
                ? 'text-[var(--music-accent-strong)]'
                : 'text-[var(--tl-text-secondary,#94a3b8)]'
            }`}
          >
            <Icon size={20} />
            <span className="text-[10px] sm:text-[11px] font-semibold leading-tight truncate max-w-full">
              {tab.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
};
