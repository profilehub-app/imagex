/**
 * Mobile-First Header (`MusicMobileHeader`) + 4-tab Bottom Nav / Short-Landscape Rail (`MusicMobileNav`).
 * Plan 3 §1.1, §3.3, §3.4:
 * - Root tabs (home/explore/search/library) show [ImagexAppMark 28px + Label] to open IMAGEX drawer in 1 tap.
 * - Offline-only boot (onOpenMobileMenu === undefined) hides drawer button & shows compact Offline badge.
 * - Internal screens show [<- Back 44px].
 * - Touch targets >= 44x44px; labels scale down cleanly at 320px.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Clock,
  Compass,
  EyeOff,
  Home,
  Library,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Speaker,
  UserRound,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { SafeModeToggleButton } from '../../common/SafeModeToggleButton';
import { NotificationBellButton } from '../../common/NotificationBellButton';
import { ImagexAppMark } from '../../profile-hub/timeline/ImagexAppMark';
import type { MusicRouteState, MusicScreenId } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { findActiveRemotePlaybackDevice, musicConnectClient, type ConnectUiState } from '../../../services/musicDeviceHandoff';
import { translations } from '../../../i18n/translations';
import { MusicBottomSheet } from './parts/MusicBottomSheet';

const ROOT_SCREENS = new Set<MusicScreenId>(['home', 'explore', 'search', 'library']);

export interface MusicMobileNavProps {
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState) => void;
  onBack: () => void;
  onOpenMobileMenu?: () => void;
  onOpenEqualizer?: () => void;
}

export const MusicMobileHeader: React.FC<MusicMobileNavProps> = ({
  route,
  onNavigate,
  onBack,
  onOpenMobileMenu,
  onOpenEqualizer,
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

  const [avatarSheetOpen, setAvatarSheetOpen] = useState(false);

  const isRoot = ROOT_SCREENS.has(route.screen);
  const isOfflineShell = !onOpenMobileMenu;
  const safeModeLocked = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, isOfflineShell));
  const showDevicesButton = !isOfflineShell && !offlineModeManual && !safeModeLocked;
  const [connectUi, setConnectUi] = useState<ConnectUiState>(() => musicConnectClient.getState());

  useEffect(() => {
    if (!showDevicesButton) return;
    setConnectUi(musicConnectClient.getState());
    return musicConnectClient.subscribe(setConnectUi);
  }, [showDevicesButton]);

  const hasActiveRemote = Boolean(
    showDevicesButton && findActiveRemotePlaybackDevice(connectUi.devices, connectUi.selfDeviceId),
  );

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
              : route.screen === 'profile'
                ? t.nav.profile
                : route.screen === 'history'
                  ? t.nav.history
                  : route.screen === 'recap'
                    ? t.screens.recapTitle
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
              className="music-tier1 min-h-[44px] pr-2 flex items-center gap-2 rounded-xl text-[var(--tl-text-primary,#f1f5f9)]"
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

      <div className="flex items-center gap-2 shrink-0">
        {offlineModeManual && !isOfflineShell && (
          <button
            type="button"
            onClick={() => setOfflineModeManual(false)}
            aria-label={t.topBar.offlineModeBadge}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-400/30"
          >
            <WifiOff size={12} />
          </button>
        )}
        {privateSessionActive && (
          <button
            type="button"
            onClick={clearPrivateSession}
            aria-label={t.topBar.privateSessionBadge}
            title={t.topBar.privateSessionBadge}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-semibold bg-purple-500/20 text-purple-200 border border-purple-400/35"
          >
            <EyeOff size={13} />
            <span className="hidden min-[360px]:inline">{am.privateSession}</span>
          </button>
        )}
        {showDevicesButton && (
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
            aria-label={t.connect.title}
            title={t.connect.title}
            className="relative w-10 h-10 rounded-full flex items-center justify-center shrink-0 text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tl-accent,#38bdf8)]"
          >
            <Speaker size={20} />
            {hasActiveRemote && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent,#38bdf8)]"
              />
            )}
          </button>
        )}
        {!isOfflineShell && (
          <SafeModeToggleButton variant="mobile" className="!w-10 !h-10 !min-w-0 !min-h-0 shrink-0" />
        )}
        {!isOfflineShell && (
          <NotificationBellButton
            onClick={() => setNotificationDrawerOpen(true)}
            unreadCount={unreadCount}
            ariaLabel={t.topBar.notifications}
            title={t.topBar.notifications}
            className="relative w-10 h-10 rounded-full flex items-center justify-center shrink-0 text-[var(--tl-text-secondary,#94a3b8)]"
            iconSize={20}
          />
        )}
        <button
          type="button"
          onClick={() => setAvatarSheetOpen(true)}
          aria-label={t.topBar.profileMenu}
          className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 text-[var(--tl-text-primary,#f1f5f9)]"
        >
          <UserRound size={20} />
        </button>
      </div>

      <MusicBottomSheet
        open={avatarSheetOpen}
        onClose={() => setAvatarSheetOpen(false)}
        title={t.topBar.profileMenu}
        closeLabel={t.close}
        dragHandleLabel={t.sheet.dragHandle}
      >
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => {
              setAvatarSheetOpen(false);
              onNavigate({ screen: 'profile' });
            }}
            className="w-full min-h-[44px] px-3 rounded-xl text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] flex items-center gap-3 hover:bg-white/5"
          >
            <UserRound size={17} className="text-[var(--music-accent-strong)]" />
            {am.profile}
          </button>
          <button
            type="button"
            onClick={() => {
              setAvatarSheetOpen(false);
              onNavigate({ screen: 'history' });
            }}
            className="w-full min-h-[44px] px-3 rounded-xl text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] flex items-center gap-3 hover:bg-white/5"
          >
            <Clock size={17} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            {am.history}
          </button>
          <button
            type="button"
            onClick={() => {
              setAvatarSheetOpen(false);
              onNavigate({ screen: 'recap' });
            }}
            className="w-full min-h-[44px] px-3 rounded-xl text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] flex items-center gap-3 hover:bg-white/5"
          >
            <Sparkles size={17} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            {am.recap}
          </button>

          <div className="my-1.5 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]" />

          <button
            type="button"
            onClick={() => setOfflineModeManual(!offlineModeManual)}
            className="w-full min-h-[48px] px-3 rounded-xl text-left flex items-center justify-between gap-3 hover:bg-white/5"
          >
            <span className="flex items-center gap-3 min-w-0">
              <WifiOff size={17} className={offlineModeManual ? 'text-amber-300' : 'text-[var(--tl-text-secondary,#94a3b8)]'} />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{am.offlineMode}</span>
                <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">{am.offlineModeHint}</span>
              </span>
            </span>
            <span className={`w-3 h-3 rounded-full shrink-0 ${offlineModeManual ? 'bg-amber-400' : 'bg-slate-600'}`} />
          </button>

          <button
            type="button"
            onClick={() => togglePrivateSession(6)}
            className="w-full min-h-[48px] px-3 rounded-xl text-left flex items-center justify-between gap-3 hover:bg-white/5"
          >
            <span className="flex items-center gap-3 min-w-0">
              <EyeOff size={17} className={privateSessionActive ? 'text-purple-300' : 'text-[var(--tl-text-secondary,#94a3b8)]'} />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{am.privateSession}</span>
                <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">{am.privateSessionHint}</span>
              </span>
            </span>
            <span className={`w-3 h-3 rounded-full shrink-0 ${privateSessionActive ? 'bg-purple-400' : 'bg-slate-600'}`} />
          </button>

          <div className="my-1.5 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]" />

          {onOpenEqualizer && (
            <button
              type="button"
              onClick={() => {
                setAvatarSheetOpen(false);
                onOpenEqualizer();
              }}
              className="w-full min-h-[44px] px-3 rounded-xl text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] flex items-center gap-3 hover:bg-white/5"
            >
              <SlidersHorizontal size={17} className="text-[var(--tl-text-secondary,#94a3b8)]" />
              {am.equalizer}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setAvatarSheetOpen(false);
              onNavigate({ screen: 'preferences' });
            }}
            className="w-full min-h-[44px] px-3 rounded-xl text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] flex items-center gap-3 hover:bg-white/5"
          >
            <Settings size={17} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            {am.preferences}
          </button>
        </div>
      </MusicBottomSheet>
    </header>
  );
};

export const MusicMobileNav: React.FC<{
  route: MusicRouteState;
  onNavigate: (next: MusicRouteState) => void;
  showOfflineStrip?: boolean;
}> = ({ route, onNavigate, showOfflineStrip = false }) => {
  const language = useAppStore((s) => s.settings.language);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const navRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const hub = navRef.current?.closest('.music-hub');
    const viewport = window.visualViewport;
    if (!hub || !viewport) return;

    const rootStyle = document.documentElement.style;
    let lastInset = -1;
    let rafId = 0;
    const update = () => {
      // The fixed layout viewport can be larger than both the app and the visible page.
      const visibleBottom = viewport.offsetTop + viewport.height;
      const inset = Math.abs(viewport.scale - 1) < 0.01
        ? Math.max(0, hub.getBoundingClientRect().bottom - visibleBottom)
        : 0;
      if (inset !== lastInset) {
        lastInset = inset;
        rootStyle.setProperty('--music-visual-footer-inset', `${inset}px`);
      }
    };
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };

    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleUpdate);
    observer?.observe(hub);
    viewport.addEventListener('resize', scheduleUpdate);
    viewport.addEventListener('scroll', scheduleUpdate);
    window.addEventListener('resize', scheduleUpdate);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      viewport.removeEventListener('resize', scheduleUpdate);
      viewport.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      rootStyle.removeProperty('--music-visual-footer-inset');
    };
  }, []);

  const tabs: Array<{ id: MusicScreenId; label: string; icon: LucideIcon }> = [
    { id: 'home', label: t.nav.home, icon: Home },
    { id: 'explore', label: t.nav.explore, icon: Compass },
    { id: 'search', label: t.nav.search, icon: Search },
    { id: 'library', label: t.nav.library, icon: Library },
  ];

  return (
    <nav
      ref={navRef}
      className="music-hub-mobile-nav"
      data-offline-strip={showOfflineStrip ? 'true' : undefined}
      aria-label={t.appName}
    >
      <div className="music-hub-mobile-nav-tabs">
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
      </div>
      {showOfflineStrip && (
        <div
          role="status"
          aria-live="polite"
          data-testid="music-offline-strip"
          className="music-hub-mobile-nav-offline"
        >
          <span className="text-[11px] font-medium tracking-wide text-[var(--tl-text-secondary,#94a3b8)]/90 leading-tight">
            {t.player.offlineStatusStrip}
          </span>
        </div>
      )}
    </nav>
  );
};
