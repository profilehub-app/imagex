import { useShallow } from 'zustand/react/shallow';
import { toggleDesktopFullscreen, restoreDesktopWindow, isDesktopApp } from './services/desktopService';
import React, { useCallback, useEffect, useLayoutEffect, useState, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useAppStore } from './store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from './store/useContentSafetyStore';
import { useMusicPlayerStore } from './store/useMusicPlayerStore';
import { soundEffects } from './services/soundEffects';
import {
  registerActivityLanguageGetter,
  registerBackgroundNotificationSink,
} from './services/backgroundActivityStore';
import { registerMusicPlaybackStatusGetter } from './services/notificationArrival';
import { sanitizeOverlaySettings } from './services/notificationPrivacy';
import { useScrollRestoration } from './hooks/useScrollRestoration';
import { useProfileHubStore } from './store/useProfileHubStore';
import { useProfileTimelineStore } from './store/useProfileTimelineStore';
import { restoreProfileHubLocation } from './services/profileHubRuntime';
import { resolveNotificationOpenKind } from './services/notificationNavigation';
import { Sidebar } from './components/layout/Sidebar';
import { TopHeader } from './components/layout/TopHeader';
import { InteractiveMeshBackground } from './components/layout/InteractiveMeshBackground';
import { BrowserSetupNotice } from './components/layout/BrowserSetupNotice';
import { TopTabBar } from './components/layout/TopTabBar';
import { MiniTaskDock } from './components/layout/MiniTaskDock';
import { NotificationDrawer } from './components/layout/NotificationDrawer';
import { NotificationToastStack } from './components/layout/NotificationToastStack';
import { AppShellCacheToast } from './components/common/AppShellCacheToast';
import { AiChatDrawer } from './components/layout/AiChatDrawer';

import { CommandPalette } from './components/common/CommandPalette';
import { LightboxModal } from './components/common/LightboxModal';
import { SlideshowModal } from './components/common/SlideshowModal';
import { ContactSheetModal } from './components/common/ContactSheetModal';
import { CoPilotModal } from './components/common/CoPilotModal';
import { ExportModal } from './components/common/ExportModal';
import { KeybindingsModal } from './components/common/KeybindingsModal';
import { UpdateModal } from './components/common/UpdateModal';
import { VideoPlayerModal } from './components/common/VideoPlayerModal';
import { FloatingMiniPlayer } from './components/video-player/FloatingMiniPlayer';
import { PersistentPlayerHost } from './components/video-player/engine/PersistentPlayerHost';
import { FolderModal } from './components/common/FolderModal';
import { SafeModePinModal } from './components/common/SafeModePinModal';
import { CloseBehaviorModal } from './components/common/CloseBehaviorModal';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { translations } from './i18n/translations';
import {
  getViewTransitionClass,
  getSpeedClass,
  getDistanceClass
} from './services/motionConfig';

// Dedicated Views
import { HomeView } from './components/views/HomeView';
import { ExtractorView } from './components/views/ExtractorView';
import { MultiAlbumView } from './components/views/MultiAlbumView';
import { WebVideoScraperView } from './components/views/WebVideoScraperView';
import { ProfileHubView } from './components/views/ProfileHubView';
import { BatchQueueView } from './components/views/BatchQueueView';
import { GalleryView } from './components/views/GalleryView';
import { VideosView } from './components/views/VideosView';
import { ShortsView } from './components/views/ShortsView';
import { TrashView } from './components/views/TrashView';
import { DuplicatesView } from './components/views/DuplicatesView';
import { AlbumDetailView } from './components/views/AlbumDetailView';
import { DomainPatternsView } from './components/views/DomainPatternsView';
import { JobHistoryView } from './components/views/JobHistoryView';
import { RealtimeLogsView } from './components/views/RealtimeLogsView';
import { PerformanceMetricsView } from './components/views/PerformanceMetricsView';
import { SettingsView } from './components/views/SettingsView';
import { TimelinePreviewView } from './components/views/TimelinePreviewView';
import { ProfileHubLibraryView } from './components/profile-hub/library/ProfileHubLibraryView';
import { MusicLabView } from './components/music/MusicLabView';
import { MusicAudioEngine } from './components/music/MusicAudioEngine';
import { MusicPlayerBar } from './components/music/player/MusicPlayerBar';
import { MusicConnectHost } from './components/music/player/MusicConnectHost';
import { MusicNowPlaying } from './components/music/player/MusicNowPlaying';
import { MusicYoutubeEmbedHost } from './components/music/player/MusicYoutubeEmbedHost';
import { YoutubeSessionHint } from './components/music/YoutubeSessionHint';
import { MusicGlobalAddToPlaylistHost } from './components/music/player/MusicGlobalAddToPlaylistHost';
import { MusicPopoutMiniPlayer } from './components/music/player/MusicPopoutMiniPlayer';
import { MusicDriveMode } from './components/music/player/MusicDriveMode';
import { isOfflineAuthorizationExplicitlyDenied, SAFETY_HYDRATION_OFFLINE_GRACE_MS, resolveBootSurface, type SafetyConnection } from './services/offlineBootPolicy';
import { canReadOfflineMusic, musicAccessChanged } from './services/musicApi';
import { ANDROID_SERVER_CHANGED_EVENT, isAndroidEmbeddedApp, isIosStandalonePwa, isServerConfigured } from './services/apiBase';
import { useClientPlatform } from './services/clientPlatform';
import { AndroidServerStatusBanner } from './components/layout/AndroidServerStatusBanner';
import { IosSecureContextNotice } from './components/layout/IosSecureContextNotice';
import { OverlayNotificationsShell } from './components/layout/OverlayNotificationsShell';
import { OverlaySyncHost } from './components/layout/OverlaySyncHost';
import { AddToPlaylistModal } from './components/profile-hub/library/AddToPlaylistModal';
import { claimDiagnosticsNotice, initializeFeedback, setDiagnosticScreen } from './services/feedbackService';
import { pingClientTelemetryOncePerDay, recordOfflineUsageToday } from './services/clientTelemetry';
import { initOfflineAutoResume } from './services/videoOfflineDb';
import { initTimelinePlaylistAutoResume } from './services/timelinePlaylistOffline';
import { initOfflinePhotoAutoResume } from './services/photoOfflineDb';

// Match the backend update-check cache so a long-running session discovers releases.
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;

interface AppShellProps {
  safetyHydrated: boolean;
  safetyConnection: SafetyConnection;
  offlineAuthorized: boolean;
  allowUnifiedOfflineShell: boolean;
  isOnline: boolean;
  safetyTimeoutElapsed: boolean;
  safetyHydrate: (force?: boolean) => Promise<void>;
}

export const App: React.FC = () => {
  const [isOverlayRoute, setIsOverlayRoute] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.location.hash.startsWith('#/overlay-notifications'),
  );

  useEffect(() => {
    const syncRoute = () => {
      setIsOverlayRoute(window.location.hash.startsWith('#/overlay-notifications'));
    };
    window.addEventListener('hashchange', syncRoute);
    return () => window.removeEventListener('hashchange', syncRoute);
  }, []);

  if (isOverlayRoute) {
    return <OverlayNotificationsShell />;
  }
  return <MainApp />;
};

const MainApp: React.FC = () => {
  const safetyHydrated = useContentSafetyStore(state => state.hydrated);
  const safetyConnection = useContentSafetyStore(state => state.connection);
  const offlineAuthorized = useContentSafetyStore(state => state.offlineAuthorized);
  const safetyHydrate = useContentSafetyStore(state => state.hydrate);
  const connectSafetyRealtime = useContentSafetyStore(state => state.connectRealtimeSync);
  const [isOnline, setIsOnline] = useState<boolean>(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [safetyTimeoutElapsed, setSafetyTimeoutElapsed] = useState<boolean>(false);
  const [offlineMusicAllowed, setOfflineMusicAllowed] = useState<boolean>(() => canReadOfflineMusic());

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void useContentSafetyStore.getState().hydrate(true);
      void pingClientTelemetryOncePerDay();
    };
    const handleOffline = () => {
      setIsOnline(false);
      recordOfflineUsageToday();
      void useContentSafetyStore.getState().hydrate(true);
    };
    const handleMusicAccessChanged = () => { setOfflineMusicAllowed(canReadOfflineMusic()); };
    const handleAndroidServerChanged = () => { void pingClientTelemetryOncePerDay(); };
    const handlePyWebViewReady = () => { void pingClientTelemetryOncePerDay(); };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      recordOfflineUsageToday();
    } else {
      void pingClientTelemetryOncePerDay();
    }
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(musicAccessChanged, handleMusicAccessChanged);
    window.addEventListener(ANDROID_SERVER_CHANGED_EVENT, handleAndroidServerChanged);
    window.addEventListener('pywebviewready', handlePyWebViewReady);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(musicAccessChanged, handleMusicAccessChanged);
      window.removeEventListener(ANDROID_SERVER_CHANGED_EVENT, handleAndroidServerChanged);
      window.removeEventListener('pywebviewready', handlePyWebViewReady);
    };
  }, []);

  useEffect(() => {
    setOfflineMusicAllowed(canReadOfflineMusic());
  }, [safetyHydrated, safetyConnection]);

  useEffect(() => {
    if (safetyHydrated) {
      setSafetyTimeoutElapsed(false);
      return;
    }
    const timer = window.setTimeout(() => setSafetyTimeoutElapsed(true), SAFETY_HYDRATION_OFFLINE_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [safetyHydrated]);

  // Boot-first gate: hydrate Content Safety lock & connect cross-tab/SSE realtime sync
  useEffect(() => {
    void safetyHydrate();
    return connectSafetyRealtime();
  }, [safetyHydrate, connectSafetyRealtime]);

  // Register idempotent auto-resume listeners for interrupted offline video, playlist & photo downloads
  useEffect(() => {
    const cleanupOfflineVideos = initOfflineAutoResume();
    const cleanupOfflinePlaylists = initTimelinePlaylistAutoResume();
    const cleanupOfflinePhotos = initOfflinePhotoAutoResume();
    return () => {
      cleanupOfflineVideos();
      cleanupOfflinePlaylists();
      cleanupOfflinePhotos();
    };
  }, []);

  // Request persistent storage for embedded Android APK and iOS Standalone PWA.
  // Android-only OTA watchdog & server URL listener stay strictly gated.
  useEffect(() => {
    const isAndroid = isAndroidEmbeddedApp();
    if (isAndroid || isIosStandalonePwa()) {
      void navigator.storage?.persist?.().catch(() => false);
    }
    if (!isAndroid) return;
    try {
      window.ImageXAndroidBridge?.markBootHealthy?.();
    } catch {
      // Ignore bridge error in simulation environments.
    }
    const handleServerChanged = () => {
      if (isServerConfigured()) {
        void useContentSafetyStore.getState().hydrate(true).then(() => {
          void useAppStore.getState().syncBackendData();
        });
      } else {
        void useContentSafetyStore.getState().hydrate(true);
      }
    };
    window.addEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
    return () => window.removeEventListener(ANDROID_SERVER_CHANGED_EVENT, handleServerChanged);
  }, []);

  const bootSurface = safetyHydrated
    ? 'app'
    : resolveBootSurface(safetyConnection, isOnline, safetyTimeoutElapsed);
  // Unified offline UI across ALL platforms (Windows/Desktop, Android APK, iOS PWA):
  // whenever Safe Mode was not explicitly denied, keep the exact same online interface
  // even when the server is unreachable (never swap to a reduced legacy fallback shell).
  const allowUnifiedOfflineShell =
    (bootSurface === 'offline' || bootSurface === 'checking-local') &&
    !isOfflineAuthorizationExplicitlyDenied();
  const canMountAudioEngine =
    safetyHydrated ||
    allowUnifiedOfflineShell ||
    (bootSurface === 'offline' && offlineAuthorized && offlineMusicAllowed);

  return (
    <>
      {canMountAudioEngine && <MusicAudioEngine localOnly={!safetyHydrated} />}
      <OverlaySyncHost />
      <AppShell
        safetyHydrated={safetyHydrated}
        safetyConnection={safetyConnection}
        offlineAuthorized={offlineAuthorized}
        allowUnifiedOfflineShell={allowUnifiedOfflineShell}
        isOnline={isOnline}
        safetyTimeoutElapsed={safetyTimeoutElapsed}
        safetyHydrate={safetyHydrate}
      />
    </>
  );
};

const AppShell: React.FC<AppShellProps> = ({
  safetyHydrated,
  safetyConnection,
  offlineAuthorized,
  allowUnifiedOfflineShell,
  isOnline,
  safetyTimeoutElapsed,
  safetyHydrate,
}) => {
  const clientPlatform = useClientPlatform();
  const {
    currentView,
    navigateToView,
    settings,
    syncBackendData,
    activeTabId,
    activeAlbumId
  } = useAppStore(useShallow(state => ({
    currentView: state.currentView,
    navigateToView: state.navigateToView,
    settings: state.settings,
    syncBackendData: state.syncBackendData,
    activeTabId: state.activeTabId,
    activeAlbumId: state.activeAlbumId,
  })));
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const profileHubVisited = useRef(false);
  if (currentView === 'profile-hub') profileHubVisited.current = true;
  const mainContainerRef = useRef<HTMLElement | null>(null);
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null);
  const setMainRef = useCallback((node: HTMLElement | null) => {
    mainContainerRef.current = node;
    setMainEl(node);
  }, []);
  const hubRouteToken = useProfileHubStore(state => state.routeToken);

  // Unified scroll position retention & seamless restoration across views and tabs
  useScrollRestoration({
    containerRef: mainContainerRef,
    currentView,
    activeTabId,
    activeAlbumId,
    contextKey: currentView === 'profile-hub' && hubRouteToken ? `profile-hub:${hubRouteToken}` : undefined,
  });

  // Publish live <main> vertical scrollbar width so TopHeader, TopTabBar, and fixed MusicPlayerBar
  // align to the exact 0.0px vertical ruler with scrollable views on Windows/Linux.
  useLayoutEffect(() => {
    if (!mainEl || typeof window === 'undefined') return;
    let rafId = 0;
    let lastSw = -1;
    const syncScrollbarWidth = () => {
      const style = window.getComputedStyle(mainEl);
      const borderX = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
      const sw = Math.max(0, Math.round(mainEl.offsetWidth - mainEl.clientWidth - borderX));
      if (sw !== lastSw) {
        lastSw = sw;
        document.documentElement.style.setProperty('--app-main-scrollbar-width', `${sw}px`);
      }
    };
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncScrollbarWidth();
      });
    };
    syncScrollbarWidth();
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(mainEl);
    const mo = new MutationObserver(scheduleSync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ambient-mesh', 'class'] });
    window.addEventListener('resize', scheduleSync);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [mainEl, currentView, activeTabId, settings.interactiveMeshBackground, settings.disableAllAnimations, settings.theme]);

  // Global safety keyboard listener for Ctrl/Cmd+Shift+L (Quick Lock), F11 and Escape
  useEffect(() => {
    registerActivityLanguageGetter(() =>
      useAppStore.getState().settings?.language === 'en-US' ? 'en-US' : 'pt-BR',
    );
    registerMusicPlaybackStatusGetter(() => {
      const musicStatus = useMusicPlayerStore.getState().status;
      return musicStatus === 'playing' || musicStatus === 'buffering' || musicStatus === 'resolving';
    });
    registerBackgroundNotificationSink((event) => {
      useAppStore.getState().addNotification({
        type: event.type,
        title: event.title,
        message: event.message,
        linkViewId: event.linkViewId,
        linkAlbumId: event.linkAlbumId,
        musicRoute: event.musicRoute,
        isNsfw: event.isNsfw,
        category: event.category,
        silent: event.silent,
      });
    });
    const onSettingsStorage = (e: StorageEvent) => {
      if (e.key !== 'imagex_settings' || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const sanitized = sanitizeOverlaySettings(parsed);
        const rawObj = parsed as Record<string, unknown>;
        useAppStore.setState((prev) => {
          const nextSettings = {
            ...prev.settings,
            ...sanitized,
            ...(typeof rawObj.soundEnabled === 'boolean' ? { soundEnabled: rawObj.soundEnabled } : {}),
          };
          if (sanitized.inAppOverlayMode === 'off') {
            return { settings: nextSettings, activeToasts: [], previewToast: null };
          }
          return { settings: nextSettings };
        });
      } catch {
        // Ignore malformed cross-tab storage payloads
      }
    };
    window.addEventListener('storage', onSettingsStorage);
    return () => {
      window.removeEventListener('storage', onSettingsStorage);
      registerActivityLanguageGetter(null);
      registerMusicPlaybackStatusGetter(null);
      registerBackgroundNotificationSink(null);
    };
  }, []);

  useEffect(() => {
    const isEditableElement = (el: EventTarget | null): boolean => {
      if (!el || typeof el !== 'object') return false;
      const node = el as HTMLElement;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable) return true;
      if (typeof node.closest === 'function' && node.closest('[contenteditable="true"]')) return true;
      return false;
    };

    const handleGlobalKeys = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l' && !e.repeat) {
        if (isEditableElement(e.target)) return;
        const safety = useContentSafetyStore.getState();
        if (!safety.policies.quickLockShortcutEnabled) return;
        e.preventDefault();
        const appState = useAppStore.getState();
        const lang = appState.settings?.language || 'pt-BR';
        const copy = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
        if (!safety.enabled) {
          soundEffects.click(appState.settings?.soundEnabled);
          void safety.toggleSafeMode(true).then(res => {
            if (res.ok) {
              appState.addNotification({
                type: 'info',
                title: copy.lockedToastTitle,
                message: copy.lockedToastDesc,
              });
            }
          });
        } else if (safety.pinEnabled) {
          soundEffects.click(appState.settings?.soundEnabled);
          safety.openPinModal('unlock');
        } else {
          soundEffects.click(appState.settings?.soundEnabled);
          void safety.toggleSafeMode(false).then(res => {
            if (res.ok) {
              appState.addNotification({
                type: 'success',
                title: copy.unlockedToastTitle,
                message: copy.unlockedToastDesc,
              });
            }
          });
        }
        return;
      }

      if (e.key === 'F11' && isDesktopApp()) {
        e.preventDefault();
        toggleDesktopFullscreen();
      } else if (e.key === 'Escape') {
        const state = useAppStore.getState();
        if (e.defaultPrevented || state.currentView === 'shorts' || state.lightboxImage || state.slideshowOpen || state.activePlayingVideo ||
            state.contactSheetOpen || state.coPilotOpen || state.exportModalOpen || state.keybindingsModalOpen ||
            state.webhookModalOpen || state.commandPaletteOpen || state.notificationDrawerOpen || state.albumDiffModalOpen ||
            state.colorHarmonyOpen || state.aiChatOpen || state.activeFolderModal || state.activeAlbumFolderModal || state.updateModalOpen ||
            document.fullscreenElement || document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"]):not([inert])')) return;
        if (isDesktopApp()) void restoreDesktopWindow();
      }
    };
    window.addEventListener('keydown', handleGlobalKeys);
    return () => window.removeEventListener('keydown', handleGlobalKeys);
  }, []);

  // Global mouse-wheel horizontal scroll for any horizontal overflow-x-auto bar
  useEffect(() => {
    const handleGlobalWheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const hScrollEl = target.closest('.overflow-x-auto') as HTMLElement | null;
      if (!hScrollEl || hScrollEl.closest('[data-preserve-vertical-wheel="true"]')) return;
      // Only hijack vertical wheel if this container overflows horizontally and does NOT overflow vertically
      const canScrollHorizontally = hScrollEl.scrollWidth > hScrollEl.clientWidth + 2;
      const canScrollVertically = hScrollEl.scrollHeight > hScrollEl.clientHeight + 8;
      if (canScrollHorizontally && !canScrollVertically) {
        e.preventDefault();
        hScrollEl.scrollLeft += e.deltaY;
      }
    };
    window.addEventListener('wheel', handleGlobalWheel, { passive: false });
    return () => window.removeEventListener('wheel', handleGlobalWheel);
  }, []);

  // Sync initial tab from URL hash ONLY after Safe Mode state is hydrated
  useEffect(() => {
    if (!safetyHydrated) return;

    const parseHash = () => {
      const safetyLocked = useContentSafetyStore.getState().enabled;
      const rawHash = window.location.hash.replace('#/', '').replace('#', '').trim();
      const [viewPath, queryString] = rawHash.split('?');
      const hash = (viewPath || '').toLowerCase();
      const params = new URLSearchParams(queryString || '');
      const albumIdParam = params.get('id');

      if (hash === 'profile-hub') {
        const state = useAppStore.getState();
        const activeTab = state.openTabs.find(tab => tab.id === state.activeTabId);
        if (state.currentView !== 'profile-hub' || activeTab?.viewId !== 'profile-hub') navigateToView('profile-hub');
        const targetUrlParam = params.get('url');
        if (!safetyLocked) {
          if (targetUrlParam && /^https?:\/\//i.test(targetUrlParam.trim())) {
            useProfileHubStore.getState().requestProfileOpen(targetUrlParam.trim());
            window.history.replaceState(null, '', '#/profile-hub');
          } else {
            restoreProfileHubLocation(window.location.hash);
          }
        } else {
          window.history.replaceState(null, '', '#/profile-hub');
        }
        return;
      }

      if (hash === 'timeline-preview') {
        const openParam = params.get('open') || '';
        const targetUrlParam = (params.get('url') || '').trim();
        const creatorParam = (params.get('creator') || '').trim();
        const titleParam = (params.get('title') || '').trim();
        const sourceParam = (params.get('source') || '').trim();
        const hasHttpTarget = /^https?:\/\//i.test(targetUrlParam);
        const hasHttpCreator = /^https?:\/\//i.test(creatorParam);

        if (safetyLocked && (hasHttpTarget || hasHttpCreator)) {
          navigateToView('home');
          return;
        }
        if (!safetyLocked && hasHttpTarget) {
          const allowedOpen = ['video', 'album', 'forum_thread', 'profile'];
          const openKind = (allowedOpen.includes(openParam) ? openParam : resolveNotificationOpenKind(openParam)) as
            | 'video'
            | 'album'
            | 'forum_thread'
            | 'profile';
          useProfileTimelineStore.getState().setPendingTimelineDeepLink({
            open: openKind,
            url: targetUrlParam,
            creatorUrl: hasHttpCreator ? creatorParam : undefined,
            title: titleParam || undefined,
            source: sourceParam || undefined,
          });
          navigateToView('timeline-preview');
          window.history.replaceState(null, '', '#/timeline-preview');
          return;
        }
        if (!safetyLocked && hasHttpCreator) {
          useProfileTimelineStore.getState().setPendingCreatorProfileUrl(creatorParam);
          navigateToView('timeline-preview');
          window.history.replaceState(null, '', '#/timeline-preview');
          return;
        }
        navigateToView('timeline-preview');
        return;
      }

      if (hash === 'watch') {
        const watchUrlParam = (params.get('url') || '').trim();
        const creatorParam = (params.get('creator') || '').trim();
        const titleParam = (params.get('title') || '').trim();
        const sourceParam = (params.get('source') || '').trim();
        if (!safetyLocked && /^https?:\/\//i.test(watchUrlParam)) {
          useProfileTimelineStore.getState().setPendingTimelineDeepLink({
            open: 'video',
            url: watchUrlParam,
            creatorUrl: /^https?:\/\//i.test(creatorParam) ? creatorParam : undefined,
            title: titleParam || undefined,
            source: sourceParam || undefined,
          });
          navigateToView('timeline-preview');
          window.history.replaceState(null, '', '#/timeline-preview');
        } else if (safetyLocked) {
          navigateToView('home');
        } else {
          navigateToView('timeline-preview');
        }
        return;
      }

      if (hash === 'music-lab') {
        const musicLocked = selectIsMusicLockedBySafeMode(useContentSafetyStore.getState());
        if (!musicLocked) {
          navigateToView('music-lab');
        } else {
          navigateToView('home');
        }
        return;
      }

      if (hash === 'settings') {
        const sectionParam = params.get('section');
        if (sectionParam) {
          useAppStore.getState().setSettingsFocusSection(sectionParam);
          window.history.replaceState(null, '', '#/settings');
        }
        navigateToView('settings');
        return;
      }

      if (hash === 'album-detail' && albumIdParam) {
        navigateToView('album-detail', albumIdParam);
        return;
      }

      const validViews = [
        'home', 'extractor', 'profile-hub', 'multi-album', 'web-video-scraper', 'batch-queue', 'gallery',
        'videos', 'music-lab', 'shorts', 'trash', 'duplicates', 'domain-patterns', 'job-history',
        'realtime-logs', 'performance-metrics', 'settings', 'timeline-preview',
        'timeline-history', 'timeline-playlists', 'timeline-favorites', 'timeline-liked'
      ];
      if (validViews.includes(hash)) {
        navigateToView(hash as any);
      }
    };

    parseHash();
    window.addEventListener('hashchange', parseHash);
    window.addEventListener('popstate', parseHash);
    return () => {
      window.removeEventListener('hashchange', parseHash);
      window.removeEventListener('popstate', parseHash);
    };
  }, [safetyHydrated, navigateToView]);

  // Update URL hash whenever currentView changes (after Safe Mode hydration settles)
  useEffect(() => {
    if (!safetyHydrated) return;
    // Parsing a deep link can synchronously navigate before this render's
    // effects finish. Never publish that render's outgoing view over the link.
    if (useAppStore.getState().currentView !== currentView) return;
    if (currentView && currentView !== 'album-detail') {
      const expectedHash = `#/${currentView}`;
      if ((currentView === 'profile-hub' || currentView === 'music-lab' || currentView === 'timeline-preview') && window.location.hash.split('?')[0] === expectedHash) return;
      if (window.location.hash !== expectedHash) {
        if (window.location.hash.startsWith('#/profile-hub?') || window.location.hash.startsWith('#/music-lab?') || window.location.hash.startsWith('#/timeline-preview?')) window.history.pushState(null, '', expectedHash);
        else window.history.replaceState(null, '', expectedHash);
      }
    }
  }, [safetyHydrated, currentView]);

  useEffect(() => {
    setDiagnosticScreen(String(currentView || 'unknown'));
  }, [currentView]);

  // Sync with real backend data ONLY after Safe Mode hydration settles
  useEffect(() => {
    if (!safetyHydrated) return;
    syncBackendData();
  }, [safetyHydrated, syncBackendData]);

  useEffect(() => {
    let active = true;
    void initializeFeedback(() => useAppStore.getState().settings.automaticErrorReports !== false).then(ready => {
      if (!ready || !active) return;
      const state = useAppStore.getState();
      if (state.settings.automaticErrorReports === false || !claimDiagnosticsNotice()) return;
      const isEn = state.settings.language === 'en-US';
      state.addNotification({
        type: 'info',
        title: isEn ? 'Automatic error reports' : 'Relatórios automáticos de erro',
        message: isEn
          ? 'Limited error details are sent to Sentry. You can turn this off in Settings.'
          : 'Dados limitados de erros são enviados ao Sentry. Você pode desativar em Configurações.',
        linkViewId: 'settings',
      });
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!safetyHydrated) return;
    const startupTimer = window.setTimeout(() => {
      const state = useAppStore.getState();
      if (!state.isCheckingUpdate) {
        void state.checkForUpdates(true, false);
      }
    }, 2500);
    return () => window.clearTimeout(startupTimer);
  }, [safetyHydrated]);

  useEffect(() => {
    const checkWhileVisible = () => {
      const state = useAppStore.getState();
      if (document.visibilityState === 'visible' && useContentSafetyStore.getState().hydrated) {
        void state.syncServerNotifications();
        if (!state.isCheckingUpdate) {
          void state.checkForUpdates(true, false);
        }
      }
    };
    const timer = window.setInterval(checkWhileVisible, UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', checkWhileVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkWhileVisible);
    };
  }, []);

  // Live Notification Engine v2 SSE client with exponential reconnect backoff & Safe Mode teardown
  const safeModeEnabledForSse = useContentSafetyStore((s) => s.enabled);
  useEffect(() => {
    if (!safetyHydrated || typeof EventSource === 'undefined') return;
    let closed = false;
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1500;
    const MAX_BACKOFF_MS = 30000;

    const handleNotificationPayload = (rawData: string) => {
      if (!rawData) return;
      try {
        const parsed = JSON.parse(rawData);
        if (!parsed || typeof parsed !== 'object') return;
        const kind = String(parsed.event || parsed.action || parsed.type || '');
        if (kind === 'mark_read' || kind === 'dismiss' || kind === 'clear' || kind === 'feed_sync') {
          void useAppStore.getState().syncServerNotifications();
          return;
        }
        const candidate =
          parsed.notification && typeof parsed.notification === 'object'
            ? parsed.notification
            : parsed.item && typeof parsed.item === 'object'
              ? parsed.item
              : parsed;
        if (candidate && typeof candidate.id === 'string' && typeof candidate.title === 'string') {
          useAppStore.getState().ingestServerNotification(candidate);
        }
      } catch {
        // Ignore malformed SSE frames or heartbeat comments
      }
    };

    const connect = () => {
      if (closed) return;
      try {
        es = new EventSource('/api/notifications/stream');
      } catch {
        return;
      }
      es.onopen = () => {
        backoffMs = 1500;
        void useAppStore.getState().syncServerNotifications();
      };
      es.onmessage = (ev) => {
        backoffMs = 1500;
        handleNotificationPayload(ev.data);
      };
      es.addEventListener('notification', (ev: Event) => {
        backoffMs = 1500;
        handleNotificationPayload((ev as MessageEvent).data);
      });
      const onFeedMutation = () => {
        backoffMs = 1500;
        void useAppStore.getState().syncServerNotifications();
      };
      es.addEventListener('mark_read', onFeedMutation);
      es.addEventListener('dismiss', onFeedMutation);
      es.addEventListener('clear', onFeedMutation);
      es.onerror = () => {
        if (es) {
          es.close();
          es = null;
        }
        if (closed) return;
        const waitMs = backoffMs;
        backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
        reconnectTimer = window.setTimeout(connect, waitMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (es) {
        es.close();
        es = null;
      }
    };
  }, [safetyHydrated, safeModeEnabledForSse]);

  // Listen for Service Worker notification click deep-link messages (IMAGEX_NOTIFICATION_NAVIGATE)
  useEffect(() => {
    if (!safetyHydrated || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || data.type !== 'IMAGEX_NOTIFICATION_NAVIGATE') return;
      const safetyState = useContentSafetyStore.getState();
      const safetyLocked = safetyState.enabled;
      const musicLocked = selectIsMusicLockedBySafeMode(safetyState);

      const musicRoute = typeof data.musicRoute === 'string' ? data.musicRoute.trim() : '';
      const creatorUrl = typeof data.creatorUrl === 'string' ? data.creatorUrl.trim() : '';
      const watchUrl = typeof data.watchUrl === 'string' ? data.watchUrl.trim() : '';
      const creatorName = typeof data.creatorName === 'string' ? data.creatorName.trim() : '';
      const creatorAvatarUrl = typeof data.creatorAvatarUrl === 'string' ? data.creatorAvatarUrl.trim() : '';
      const thumbnailUrl = typeof data.thumbnailUrl === 'string' ? data.thumbnailUrl.trim() : '';
      const contentKind = typeof data.contentKind === 'string' ? data.contentKind.trim() : '';
      const sourceId = typeof data.sourceId === 'string' ? data.sourceId.trim() : '';
      const itemTitle = typeof data.itemTitle === 'string'
        ? data.itemTitle.trim()
        : typeof data.title === 'string'
          ? data.title.trim()
          : '';
      const settingsSection = typeof data.settingsSection === 'string' ? data.settingsSection.trim() : '';
      const rawUrl = typeof data.url === 'string' ? data.url.trim() : '';

      if (settingsSection) {
        useAppStore.getState().setSettingsFocusSection(settingsSection);
        navigateToView('settings');
        return;
      }
      if (musicRoute && !musicLocked) {
        const normalized = musicRoute.startsWith('#/') ? musicRoute : `#/${musicRoute.replace(/^\/?#?\/?/, '')}`;
        window.location.hash = normalized;
        navigateToView('music-lab');
        return;
      }
      if (watchUrl && !safetyLocked && /^https?:\/\//i.test(watchUrl)) {
        const openKind = resolveNotificationOpenKind(contentKind);
        useProfileTimelineStore.getState().setPendingTimelineDeepLink({
          open: openKind,
          url: watchUrl,
          creatorUrl: /^https?:\/\//i.test(creatorUrl) ? creatorUrl : undefined,
          title: itemTitle || undefined,
          source: sourceId || undefined,
          thumbnailUrl: thumbnailUrl || undefined,
          creatorName: creatorName || undefined,
          creatorAvatarUrl: creatorAvatarUrl || undefined,
          contentKind: contentKind || undefined,
        });
        navigateToView('timeline-preview');
        return;
      }
      if (creatorUrl && !safetyLocked && /^https?:\/\//i.test(creatorUrl)) {
        useProfileTimelineStore.getState().setPendingCreatorProfileUrl(creatorUrl, {
          name: creatorName || undefined,
          avatar: creatorAvatarUrl || null,
        });
        navigateToView('timeline-preview');
        return;
      }
      if (rawUrl) {
        const hashIdx = rawUrl.indexOf('#/');
        const normalizedHash = hashIdx >= 0
          ? rawUrl.slice(hashIdx)
          : rawUrl.startsWith('/')
            ? `#${rawUrl}`
            : `#/${rawUrl}`;
        if (safetyLocked && (normalizedHash.startsWith('#/profile-hub') || normalizedHash.startsWith('#/watch') || normalizedHash.startsWith('#/timeline-preview?'))) {
          navigateToView('home');
          return;
        }
        if (musicLocked && normalizedHash.startsWith('#/music-lab')) {
          navigateToView('home');
          return;
        }
        if (window.location.hash === normalizedHash) {
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } else {
          window.location.hash = normalizedHash;
        }
      }
    };
    navigator.serviceWorker.addEventListener('message', handleSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
    };
  }, [safetyHydrated, navigateToView]);

  // Apply Theme class + iOS standalone marker to document element & sync browser chrome theme-color
  useEffect(() => {
    const root = document.documentElement;
    if (isIosStandalonePwa()) {
      root.setAttribute('data-ios-standalone', 'true');
    } else {
      root.removeAttribute('data-ios-standalone');
    }
    root.classList.remove('theme-dark-slate', 'theme-deep-oled', 'theme-clean-light', 'theme-cyber-studio', 'theme-hub-violet');
    root.classList.add(`theme-${settings.theme}`);
    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      const themeColors: Record<string, string> = {
        'clean-light': '#f8fafc',
        'deep-oled': '#000000',
        'cyber-studio': '#080614',
        'hub-violet': '#0c0a13',
        'dark-slate': '#090b11',
      };
      themeColorMeta.setAttribute('content', themeColors[settings.theme] || '#090b11');
    }
  }, [settings.theme]);

  const ambientMeshEnabled = settings.interactiveMeshBackground === true && !settings.disableAllAnimations;
  const ambientMeshStyle = settings.interactiveMeshStyle || 'fluid-hd';
  const ambientMeshBrightness = typeof settings.interactiveMeshBrightness === 'number' ? settings.interactiveMeshBrightness : 0.85;
  const ambientMeshMouseStrength = typeof settings.interactiveMeshMouseStrength === 'number' ? settings.interactiveMeshMouseStrength : 1.0;
  const frostedGlassOpacity = typeof settings.frostedGlassOpacity === 'number' ? settings.frostedGlassOpacity : 0.58;

  useLayoutEffect(() => {
    const root = document.documentElement;
    const clamped = Math.min(0.85, Math.max(0.25, frostedGlassOpacity));
    const cardPct = Math.round(clamped * 100);
    const elevPct = Math.min(88, cardPct + 10);
    const chromePct = Math.min(86, cardPct + 8);
    root.dataset.ambientMesh = ambientMeshEnabled ? 'on' : 'off';
    root.style.setProperty('--fg-opacity', clamped.toFixed(2));
    root.style.setProperty('--fg-opacity-pct', `${cardPct}%`);
    root.style.setProperty('--fg-elevated-pct', `${elevPct}%`);
    root.style.setProperty('--fg-chrome-pct', `${chromePct}%`);
  }, [ambientMeshEnabled, frostedGlassOpacity]);

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (settings.disableAllAnimations) {
      root.setAttribute('data-disable-animations', 'true');
      root.setAttribute('data-music-motion', 'off');
    } else {
      root.removeAttribute('data-disable-animations');
      root.removeAttribute('data-music-motion');
    }
  }, [settings.disableAllAnimations]);

  // Subtle pointer-reactive specular glint on 3D frosted glass cards (inspired by Liquid Glass Recorder)
  useEffect(() => {
    if (!ambientMeshEnabled) return;
    let raf = 0;
    let lastCard: HTMLElement | null = null;
    let lastX = 0;
    let lastY = 0;
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const target = e.target as HTMLElement | null;
      const card = target?.closest?.(
        '.glass-panel, .glass-panel-elevated, .pd-profile-card, .pd-hero, .tl-x-profile-card, .music-shelf-card-slot > *, .music-quick-access-grid > *'
      ) as HTMLElement | null;
      if (!card) return;
      lastCard = card;
      lastX = e.clientX;
      lastY = e.clientY;
      if (!raf) {
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          if (!lastCard || !lastCard.isConnected) return;
          const r = lastCard.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            lastCard.style.setProperty('--mx', `${(((lastX - r.left) / r.width) * 100).toFixed(1)}%`);
            lastCard.style.setProperty('--my', `${(((lastY - r.top) / r.height) * 100).toFixed(1)}%`);
          }
        });
      }
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [ambientMeshEnabled]);

  const renderActiveView = () => {
    switch (currentView) {
      case 'home':
        return <HomeView />;
      case 'extractor':
        return <ExtractorView />;
      case 'profile-hub':
        return null;
      case 'multi-album':
        return <MultiAlbumView />;
      case 'web-video-scraper':
        return <WebVideoScraperView />;
      case 'batch-queue':
        return <BatchQueueView />;
      case 'gallery':
        return <GalleryView />;
      case 'videos':
        return <VideosView />;
      case 'music-lab':
        return <MusicLabView onOpenMobileMenu={() => setMobileMenuOpen(true)} offlineShell={!safetyHydrated} />;
      case 'shorts':
        return <ShortsView />;
      case 'trash':
        return <TrashView />;
      case 'duplicates':
        return <DuplicatesView />;
      case 'album-detail':
        return <AlbumDetailView />;
      case 'domain-patterns':
        return <DomainPatternsView />;
      case 'job-history':
        return <JobHistoryView />;
      case 'realtime-logs':
        return <RealtimeLogsView />;
      case 'performance-metrics':
        return <PerformanceMetricsView />;
      case 'settings':
        return <SettingsView />;
      case 'timeline-preview':
        return <TimelinePreviewView onOpenMobileMenu={() => setMobileMenuOpen(true)} />;
      case 'timeline-history':
        return <ProfileHubLibraryView mode="history" onOpenMobileMenu={() => setMobileMenuOpen(true)} />;
      case 'timeline-playlists':
        return <ProfileHubLibraryView mode="playlists" onOpenMobileMenu={() => setMobileMenuOpen(true)} />;
      case 'timeline-favorites':
        return <ProfileHubLibraryView mode="favorites" onOpenMobileMenu={() => setMobileMenuOpen(true)} />;
      case 'timeline-liked':
        return <ProfileHubLibraryView mode="liked" onOpenMobileMenu={() => setMobileMenuOpen(true)} />;
      default:
        return <HomeView />;
    }
  };

  const isTimelineLibraryView =
    currentView === 'timeline-history' ||
    currentView === 'timeline-playlists' ||
    currentView === 'timeline-favorites' ||
    currentView === 'timeline-liked';

  if (!safetyHydrated) {
    const surface = resolveBootSurface(safetyConnection, isOnline, safetyTimeoutElapsed);
    if (!allowUnifiedOfflineShell) {
      if (surface === 'denied' || ((surface === 'offline' || surface === 'checking-local') && !offlineAuthorized)) {
        const localCopy = translations[settings.language]?.localLibrary;
        return (
          <div className="flex h-[100dvh] w-full max-w-full bg-background text-slate-100 items-center justify-center p-6 overflow-hidden select-none">
            <div className="max-w-md w-full rounded-2xl bg-surface border border-border p-6 space-y-4 text-center shadow-2xl">
              <p role="status" className="text-sm text-slate-200">
                {localCopy?.denied || 'Offline access unavailable until connected.'}
              </p>
              <button
                type="button"
                onClick={() => { void safetyHydrate(true); }}
                className="h-10 px-4 rounded-xl bg-brand-600 hover:bg-brand-500 text-xs font-semibold text-white transition-colors"
              >
                {localCopy?.retry || 'Try again'}
              </button>
            </div>
          </div>
        );
      }
      return (
        <div className="flex h-[100dvh] w-full max-w-full bg-background text-slate-100 items-center justify-center overflow-hidden select-none">
          <div className="w-8 h-8 rounded-full border-2 border-brand-500/30 border-t-brand-500 animate-spin" />
        </div>
      );
    }
  }

  return (
    <div
      data-music-app={currentView === 'music-lab' || undefined}
      data-music-motion={settings.disableAllAnimations ? 'off' : undefined}
      data-ambient-mesh={ambientMeshEnabled ? 'on' : 'off'}
      className={`relative flex h-[100dvh] w-full max-w-full ${ambientMeshEnabled ? 'bg-transparent' : 'bg-background'} text-slate-100 overflow-hidden select-none`}
    >
      {/* App-Wide Interactive WebGL Fluid Background */}
      <InteractiveMeshBackground
        enabled={ambientMeshEnabled}
        theme={settings.theme}
        style={ambientMeshStyle}
        brightness={ambientMeshBrightness}
        mouseStrength={ambientMeshMouseStrength}
      />

      {/* Sidebar Navigation with Mobile Drawer Support */}
      <div className="relative z-20 flex shrink-0">
        <Sidebar isMobileOpen={mobileMenuOpen} onCloseMobile={() => setMobileMenuOpen(false)} />
      </div>

      {/* Main Layout Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden relative z-10">
        {/* Top Header (Hidden in Shorts, Timeline Preview, and Music Hub; desktop-only for Profile Hub Library views) */}
        {currentView !== 'shorts' && currentView !== 'timeline-preview' && currentView !== 'music-lab' && (
          <div className={isTimelineLibraryView ? 'hidden md:block shrink-0' : 'shrink-0'}>
            <TopHeader onOpenMobileMenu={() => setMobileMenuOpen(true)} />
          </div>
        )}

        {/* Multi-Tab Session Bar with Smooth Touch Scroll */}
        {currentView !== 'shorts' && currentView !== 'profile-hub' && currentView !== 'timeline-preview' && currentView !== 'music-lab' && !isTimelineLibraryView && (
          <div className="shrink-0">
            <TopTabBar />
          </div>
        )}

        {currentView !== 'shorts' && <BrowserSetupNotice />}

        {/* Android-ONLY dismissible notice when PC server is disconnected */}
        {isAndroidEmbeddedApp() && <AndroidServerStatusBanner />}

        {/* iOS-ONLY dismissible notice when opened over non-secure HTTP (LAN IP) */}
        {currentView !== 'shorts' && <IosSecureContextNotice />}

        {/* Active View Container with Unified Safe Viewport Scroll */}
        <main
          ref={setMainRef}
          className={`flex-1 relative ${
            currentView === 'shorts' || currentView === 'music-lab'
              ? 'overflow-hidden flex flex-col pb-0'
              : currentView === 'timeline-preview'
                ? 'profile-hub-scroll timeline-scroll-surface flex flex-col overflow-y-auto overflow-x-clip touch-scroll timeline-safe-viewport lg:overflow-hidden lg:pb-0'
                : isTimelineLibraryView
                  ? 'imagex-main-scroll profile-hub-scroll timeline-scroll-surface flex flex-col overflow-y-auto overflow-x-clip touch-scroll pb-0'
                  : currentView === 'profile-hub'
                    ? 'imagex-main-scroll profile-hub-scroll overflow-y-auto overflow-x-clip touch-scroll pb-0'
                    : 'imagex-main-scroll overflow-y-auto touch-scroll pb-[max(1.5rem,env(safe-area-inset-bottom,0px))]'
          }`}
        >
          {currentView !== 'profile-hub' && <ErrorBoundary>
            <div
              key={`${currentView}-${activeTabId}`}
              className={`${getViewTransitionClass(settings.viewTransitionAnimation || 'fade', settings.disableAllAnimations)} ${getSpeedClass(settings.animationSpeed || 'normal')} ${getDistanceClass(settings.animationDistance || 'normal')} ${
                currentView === 'shorts' || currentView === 'music-lab'
                  ? 'h-full'
                  : currentView === 'timeline-preview'
                    ? 'flex-1 shrink-0 flex flex-col lg:h-full lg:min-h-0'
                    : isTimelineLibraryView
                      ? 'flex-1 shrink-0 flex flex-col'
                      : 'min-h-full'
              } w-full`}
            >
              {renderActiveView()}
            </div>
          </ErrorBoundary>}
          {profileHubVisited.current && <div hidden={currentView !== 'profile-hub'} style={{ display: currentView === 'profile-hub' ? 'flex' : 'none' }} className="min-h-full w-full flex-col"><ErrorBoundary><ProfileHubView active={currentView === 'profile-hub'} /></ErrorBoundary></div>}
        </main>

        {/* Spotify-style Mini-Dock for background extractions (Hidden in Shorts to prevent overlay collision) */}
        {currentView !== 'shorts' && <MiniTaskDock />}
      </div>

      {/* Global Modals & Drawers */}
      <NotificationToastStack />
      <NotificationDrawer />
      <CommandPalette />
      <LightboxModal />
      <SlideshowModal />
      <ContactSheetModal />
      <CoPilotModal />
      <ExportModal />
      <KeybindingsModal />
      <UpdateModal />
      <PersistentPlayerHost />
      <FloatingMiniPlayer />
      <MusicConnectHost />
      <MusicPlayerBar />
      <MusicNowPlaying />
      <MusicYoutubeEmbedHost />
      <YoutubeSessionHint />
      <MusicGlobalAddToPlaylistHost />
      <MusicPopoutMiniPlayer />
      <MusicDriveMode />
      <ErrorBoundary
        fallback={(_error, reset) => (
          <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-rose-500/40 rounded-3xl p-6 sm:p-8 max-w-md w-full text-center space-y-4 shadow-2xl">
              <div className="w-14 h-14 rounded-2xl bg-rose-500/20 text-rose-400 border border-rose-500/30 flex items-center justify-center mx-auto shadow-glow-rose">
                <AlertTriangle size={32} />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-base sm:text-lg font-bold text-white">{useAppStore.getState().settings.language === "en-US" ? "Video Player Error" : "Falha no Reprodutor de Vídeo"}</h3>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {useAppStore.getState().settings.language === "en-US" ? "An unexpected error occurred in the video player. App navigation remains active and functional." : "Ocorreu um erro inesperado no reprodutor de vídeo. A navegação do app permanece ativa e funcional."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  useAppStore.getState().setActivePlayingVideo(null);
                  reset();
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-brand-600 hover:bg-brand-500 text-white text-xs font-bold shadow-lg shadow-brand-600/30 transition-colors cursor-pointer"
              >
                {translations[useAppStore.getState().settings.language || 'pt-BR']?.player?.closePlayer || translations['pt-BR']?.player?.closePlayer}
              </button>
            </div>
          </div>
        )}
      >
        <VideoPlayerModal />
      </ErrorBoundary>
      <FolderModal />
      <SafeModePinModal />
      {clientPlatform.isDesktopApp && clientPlatform.desktopWindowRole !== 'overlay' && (
        <CloseBehaviorModal />
      )}
      <AiChatDrawer />
      <AddToPlaylistModal />
      <AppShellCacheToast />
    </div>
  );
};
