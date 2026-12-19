import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { version as appVersion } from '../../../package.json';
import {
  Zap,
  Compass,
  Layers,
  Activity,
  GraduationCap,
  FolderHeart,
  Copy,
  ListTodo,
  Terminal,
  BarChart3,
  Settings,
  ChevronLeft,
  ChevronRight,
  Film, Music,
  Trash2,
  X,
  Home,
  Flame,
  UserRound,
  History,
  ListVideo,
  Heart,
  ThumbsUp,
  Download
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useProfileHubLibraryStore } from '../../store/useProfileHubLibraryStore';
import { translations } from '../../i18n/translations';
import { updateNeedsAttention } from '../../services/updateAlerts';
import { FeedbackButton } from '../common/FeedbackButton';
import { SupportButton } from '../common/SupportButton';
import { ViewId } from '../../types';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  shouldYieldToNestedGesture,
} from '../../services/motionGestures';
import { triggerHaptic } from '../../services/haptics';
import { registerOverlayBack } from '../../services/overlayBackStack';

interface SidebarProps {
  isMobileOpen?: boolean;
  onCloseMobile?: () => void;
}

type NavItem = {
  label: string;
  icon: any;
  badge: string | null;
  badgeColor?: string;
} & ({ id: ViewId; disabled?: false } | { id?: never; disabled: true });

interface NavSection {
  title: string;
  items: NavItem[];
}

export const Sidebar: React.FC<SidebarProps> = ({ isMobileOpen = false, onCloseMobile }) => {
  const [collapsed, setCollapsed] = useState(false);
  const desktopAsideRef = useRef<HTMLElement | null>(null);
  const mobileOverlayRef = useRef<HTMLDivElement | null>(null);
  const mobileScrimRef = useRef<HTMLDivElement | null>(null);
  const mobilePanelRef = useRef<HTMLDivElement | null>(null);
  const mobileSpringRef = useRef<SpringController | null>(null);
  const mobileOffsetRef = useRef<number | null>(null);
  const mobileWasOpenRef = useRef(false);
  const onCloseMobileRef = useRef(onCloseMobile);
  onCloseMobileRef.current = onCloseMobile;

  // Auto-close mobile drawer when crossing into desktop / unfolded width (>= 768px).
  useEffect(() => {
    if (!isMobileOpen || typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const handleChange = () => {
      if (mq.matches) onCloseMobileRef.current?.();
    };
    handleChange();
    mq.addEventListener?.('change', handleChange);
    return () => mq.removeEventListener?.('change', handleChange);
  }, [isMobileOpen]);

  // Keep closed mobile drawer genuinely inert for keyboard/focus safety,
  // and register Android system Back dismissal while open.
  useEffect(() => {
    const overlay = mobileOverlayRef.current;
    if (overlay) {
      overlay.inert = !isMobileOpen;
    }
    if (!isMobileOpen || !onCloseMobile) return;
    if (typeof window !== 'undefined' && window.innerWidth >= 768) return;
    return registerOverlayBack(() => {
      onCloseMobileRef.current?.();
      return true;
    });
  }, [isMobileOpen, onCloseMobile]);

  // Continuous 1:1 right-to-left drag-to-close with spring physics & mid-flight interruption.
  // Opening remains button-only (never hijacks left edge or mid-screen vertical scrolling).
  useEffect(() => {
    const panel = mobilePanelRef.current;
    const scrim = mobileScrimRef.current;
    const overlay = mobileOverlayRef.current;
    if (!panel || !scrim || !overlay) return;

    const getPanelWidth = () => Math.max(220, panel.getBoundingClientRect().width || Math.min(288, (window.innerWidth || 360) * 0.85));

    const applyProgress = (offsetX: number) => {
      const width = getPanelWidth();
      const clampedX = Math.min(0, Math.max(-width, offsetX));
      mobileOffsetRef.current = clampedX;
      const progress = 1 + clampedX / width; // 1 = open, 0 = closed
      panel.style.transform = `translate3d(${clampedX.toFixed(2)}px, 0, 0)`;
      scrim.style.opacity = String(Math.max(0, Math.min(1, progress)));
    };

    const initialWidth = getPanelWidth();
    const startOffset =
      mobileOffsetRef.current !== null && mobileWasOpenRef.current
        ? mobileOffsetRef.current
        : -initialWidth;
    const spring = new SpringController(startOffset, (value) => {
      applyProgress(value);
    });
    mobileSpringRef.current = spring;

    if (isMobileOpen) {
      mobileWasOpenRef.current = true;
      overlay.style.visibility = 'visible';
      overlay.style.pointerEvents = 'auto';
      panel.style.transition = 'none';
      scrim.style.transition = 'none';
      spring.animateTo(0, { config: SPRING_PRESETS.drawer });
    } else if (mobileWasOpenRef.current) {
      mobileWasOpenRef.current = false;
      panel.style.transition = 'none';
      scrim.style.transition = 'none';
      spring.animateTo(-initialWidth, {
        config: SPRING_PRESETS.drawer,
        onRest: () => {
          if (!panel.dataset.open || panel.dataset.open === 'false') {
            mobileOffsetRef.current = null;
            overlay.style.visibility = 'hidden';
            overlay.style.pointerEvents = 'none';
          }
        },
      });
    } else {
      applyProgress(-initialWidth);
      overlay.style.visibility = 'hidden';
      overlay.style.pointerEvents = 'none';
    }

    if (!isMobileOpen) {
      return () => {
        spring.stop();
        mobileSpringRef.current = null;
      };
    }

    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let dragStartOffset = 0;
    let dragging = false;
    let axisRejected = false;
    const velocity = new VelocityTracker(100, 80);

    const onPointerDown = (e: PointerEvent) => {
      if (!e.isPrimary || e.button !== 0) return;
      if (e.pointerType === 'mouse') return;
      if (shouldYieldToNestedGesture(e.target, overlay, 'x')) return;
      if (spring.isAnimating()) spring.stop();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      dragStartOffset = Math.min(0, spring.getValue());
      dragging = false;
      axisRejected = false;
      velocity.reset();
      velocity.add(e.clientX, e.timeStamp);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!dragging) {
        if (axisRejected) return;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (dx >= 0 || Math.abs(dy) >= Math.abs(dx) * 1.15) {
          axisRejected = true;
          return;
        }
        dragging = true;
        try {
          panel.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore unsupported capture
        }
      }
      velocity.add(e.clientX, e.timeStamp);
      const width = getPanelWidth();
      spring.set(Math.min(0, Math.max(-width, dragStartOffset + dx)));
    };

    const finishDrag = (releaseTs: number, cancelled = false) => {
      if (activePointerId === null) return;
      const wasDragging = dragging;
      const pid = activePointerId;
      activePointerId = null;
      dragging = false;
      axisRejected = false;
      if (panel.hasPointerCapture?.(pid)) {
        try {
          panel.releasePointerCapture(pid);
        } catch {
          // Ignore already released capture
        }
      }
      if (!wasDragging) {
        if (spring.getValue() < -1) {
          spring.animateTo(0, { config: SPRING_PRESETS.drawer });
        }
        return;
      }

      const width = getPanelWidth();
      const currentX = spring.getValue();
      const vx = cancelled ? 0 : velocity.getVelocity(releaseTs);
      const shouldClose = !cancelled && decideDragCommit({
        distancePx: Math.max(0, -currentX),
        velocityPxPerMs: Math.max(0, -vx),
        distanceThresholdPx: width * 0.3,
        flickDistancePx: 28,
        flickVelocityPxPerMs: 0.42,
      });

      if (shouldClose) {
        triggerHaptic('gesture_end');
        spring.animateTo(-width, {
          velocity: vx,
          config: SPRING_PRESETS.drawer,
          onRest: () => {
            onCloseMobileRef.current?.();
          },
        });
      } else {
        spring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.drawer });
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e.timeStamp, false);
    const onPointerCancel = (e: PointerEvent) => finishDrag(e.timeStamp, true);

    overlay.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });

    return () => {
      spring.stop();
      mobileSpringRef.current = null;
      overlay.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [isMobileOpen]);

  // Publish exact desktop Sidebar width so desktop MusicPlayerBar stays outside the Sidebar
  // and smoothly adapts whenever the user expands or collapses the menu.
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const root = document.documentElement;
    let lastWidth = -1;
    let rafId = 0;
    const syncWidth = () => {
      const isDesktop = window.innerWidth >= 768;
      const el = desktopAsideRef.current;
      const isVisible = isDesktop && Boolean(el && window.getComputedStyle(el).display !== 'none');
      const targetWidth = isVisible ? (collapsed ? 80 : 256) : 0;
      if (targetWidth !== lastWidth) {
        lastWidth = targetWidth;
        root.style.setProperty('--app-sidebar-width', `${targetWidth}px`);
      }
    };
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncWidth();
      });
    };
    syncWidth();
    window.addEventListener('resize', scheduleSync);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleSync);
      root.style.setProperty('--app-sidebar-width', '0px');
    };
  }, [collapsed]);
  const { currentView, navigateToView, albums, videos, trashItems, logs, settings, updateInfo, dismissedUpdateVersion, setUpdateModalOpen } = useAppStore();
  const libraryHistoryCount = useProfileHubLibraryStore((state) => state.history.length);
  const libraryPlaylistsCount = useProfileHubLibraryStore((state) => state.playlists.length);
  const libraryFavoritesCount = useProfileHubLibraryStore((state) => state.favorites.length);
  const libraryLikedCount = useProfileHubLibraryStore((state) => state.liked.length);
  const hydrateLibrary = useProfileHubLibraryStore((state) => state.hydrateLibrary);
  const t = translations[settings.language].sidebar;
  const updateAttention = updateNeedsAttention(updateInfo, dismissedUpdateVersion);
  const updateLabel = translations[settings.language].updater.modalTitle;

  useEffect(() => {
    void hydrateLibrary();
  }, [hydrateLibrary]);

  const errorLogsCount = logs.filter(l => l.level === 'error').length;

  const navSections: NavSection[] = [
    {
      title: t.coreEngine,
      items: [
        { id: 'home' as ViewId, label: t.home || (settings.language === 'en-US' ? 'Home' : 'Início'), icon: Home, badge: null },
        { id: 'extractor' as ViewId, label: t.imageExtractor, icon: Zap, badge: null },
        { id: 'multi-album' as ViewId, label: t.multiAlbum, icon: Compass, badge: null },
        { id: 'web-video-scraper' as ViewId, label: t.webVideoScraper, icon: Film, badge: null },
        { id: 'batch-queue' as ViewId, label: t.batchProcessor, icon: Layers, badge: null },
      ]
    },
    {
      title: t.profileHub,
      items: [
        { id: 'timeline-preview', label: t.hubTimeline, icon: Activity, badge: null },
        { id: 'profile-hub', label: t.hubExplore, icon: UserRound, badge: null },
        { id: 'music-lab' as ViewId, label: t.music || 'Música', icon: Music, badge: null },
        { id: 'timeline-history' as ViewId, label: t.hubHistory, icon: History, badge: libraryHistoryCount > 0 ? String(libraryHistoryCount) : null },
        { id: 'timeline-playlists' as ViewId, label: t.hubPlaylists, icon: ListVideo, badge: libraryPlaylistsCount > 0 ? String(libraryPlaylistsCount) : null },
        { id: 'timeline-favorites' as ViewId, label: t.hubFavorites, icon: Heart, badge: libraryFavoritesCount > 0 ? String(libraryFavoritesCount) : null },
        { id: 'timeline-liked' as ViewId, label: t.hubLiked, icon: ThumbsUp, badge: libraryLikedCount > 0 ? String(libraryLikedCount) : null },
      ]
    },
    {
      title: t.libraryExplorer,
      items: [
        { id: 'gallery' as ViewId, label: t.albumLibrary, icon: FolderHeart, badge: albums.length.toString() },
        { id: 'videos' as ViewId, label: t.videoGallery, icon: Film, badge: videos.length > 0 ? videos.length.toString() : null },
        { id: 'shorts' as ViewId, label: t.shortsFeed || 'Shorts', icon: Flame, badge: 'HOT', badgeColor: 'bg-purple-500/20 text-purple-300 border border-purple-500/30' },
        { id: 'duplicates' as ViewId, label: t.duplicatesFinder, icon: Copy, badge: null },
        { id: 'trash' as ViewId, label: t.trash || 'Trash', icon: Trash2, badge: trashItems.length > 0 ? trashItems.length.toString() : null },
      ]
    },
    {
      title: t.observability,
      items: [
        { id: 'job-history' as ViewId, label: t.jobManagement, icon: ListTodo, badge: null },
        { id: 'realtime-logs' as ViewId, label: t.realtimeLogs, icon: Terminal, badge: errorLogsCount > 0 ? `${errorLogsCount} ERR` : null, badgeColor: 'bg-rose-500/20 text-rose-400 border border-rose-500/30' },
        { id: 'performance-metrics' as ViewId, label: t.performanceStorage, icon: BarChart3, badge: null },
      ]
    },
    {
      title: t.systemConfig,
      items: [
        { id: 'settings' as ViewId, label: t.systemSettings, icon: Settings, badge: null },
      ]
    }
  ];

  const handleItemClick = (id: ViewId) => {
    navigateToView(id);
    if (onCloseMobile) onCloseMobile();
  };

  const sidebarContent = (
    <div className="h-full flex flex-col">
      {/* Brand Header */}
      <div className="px-4 py-2 md:p-4 border-b border-border flex items-center justify-between">
        {!collapsed || isMobileOpen ? (
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl overflow-hidden shadow-glow-brand border border-border shrink-0 bg-surface-elevated flex items-center justify-center">
              <img
                src="/app-icon.png"
                alt="IMAGEX"
                className="w-full h-full object-cover"
              />
            </div>
            <div>
              <div className="font-extrabold text-sm tracking-wider text-slate-100 flex items-center gap-1.5">
                IMAGEX
                <button
                  type="button"
                  onClick={() => setUpdateModalOpen(true)}
                  className="text-[10px] px-1.5 py-0.5 rounded bg-brand-500/20 hover:bg-brand-500/30 text-brand-400 font-mono font-semibold transition-colors cursor-pointer flex items-center gap-1"
                  title={settings.language === 'en-US' ? 'Check for updates' : 'Verificar atualizações do app'}
                >
                  v{appVersion}
                  {updateAttention && (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping" />
                  )}
                </button>
              </div>
              {updateAttention ? (
                <button
                  type="button"
                  onClick={() => setUpdateModalOpen(true)}
                  className="mt-0.5 flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:text-amber-200 transition-colors text-left"
                >
                  <Download size={12} aria-hidden="true" className="shrink-0" />
                  {updateLabel}
                </button>
              ) : (
                <p className="text-[11px] text-slate-400 font-medium tracking-wide">Media Suite</p>
              )}
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setUpdateModalOpen(true)}
            className="w-10 h-10 mx-auto rounded-xl overflow-hidden shadow-glow-brand border border-border relative cursor-pointer block p-0 bg-surface-elevated"
            title={updateAttention ? updateLabel : `IMAGEX v${appVersion}`}
            aria-label={updateAttention ? updateLabel : `IMAGEX v${appVersion}`}
          >
            <img
              src="/app-icon.png"
              alt="IMAGEX"
              className="w-full h-full object-cover"
            />
            {updateAttention && (
              <span className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-amber-400 border-2 border-slate-950 animate-pulse" />
            )}
          </button>
        )}

        {/* Mobile Close Button */}
        {isMobileOpen ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label={t.closeMenu}
            data-sidebar-close=""
            className="md:hidden min-h-[44px] min-w-[44px] grid place-items-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-surface-elevated"
          >
            <X size={20} />
          </button>
        ) : (
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="hidden md:flex p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-surface-elevated transition-colors"
          >
            {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          </button>
        )}
      </div>

      {/* Navigation Sections */}
      <div className="flex-1 overflow-y-auto px-3 py-4 space-y-6 touch-scroll">
        {navSections.map((section, idx) => (
          <div key={idx}>
            {(!collapsed || isMobileOpen) && (
              <h3 className="text-[11px] font-bold text-slate-400 uppercase tracking-wider px-3 mb-2">
                {section.title}
              </h3>
            )}
            <div className="space-y-1">
              {section.items.map(item => {
                const Icon = item.icon;
                const isActive = !item.disabled && currentView === item.id;
                const isUpdateItem = !item.disabled && item.id === 'settings' && updateAttention;
                const accessibleLabel = item.disabled ? `${item.label}: ${t.comingSoon}` : isUpdateItem ? `${item.label}: ${updateLabel}` : item.label;
                return (
                  <button
                    key={item.id ?? item.label}
                    type="button"
                    disabled={item.disabled}
                    aria-label={accessibleLabel}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => { if (!item.disabled) handleItemClick(item.id); }}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium transition-all group border ${
                      item.disabled
                        ? 'border-transparent text-slate-400 cursor-not-allowed'
                        : isActive
                        ? 'bg-brand-600/20 text-brand-300 border-brand-500/30 shadow-glow-brand'
                        : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-surface-elevated'
                    }`}
                    title={collapsed && !isMobileOpen ? accessibleLabel : undefined}
                  >
                    <div className="flex items-center gap-3">
                      <span className="relative shrink-0">
                        <Icon
                          size={18}
                          className={`transition-colors ${
                            item.disabled ? 'text-slate-400' : isActive ? 'text-brand-400' : 'text-slate-400 group-hover:text-slate-200'
                          }`}
                        />
                        {isUpdateItem && collapsed && !isMobileOpen && <span aria-hidden="true" className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-amber-400" />}
                      </span>
                      {(!collapsed || isMobileOpen) && (
                        <span className="text-left">
                          <span className="block">{item.label}</span>
                          {isUpdateItem && <span className="block text-[11px] font-semibold text-amber-300">{updateLabel}</span>}
                        </span>
                      )}
                    </div>

                    {(!collapsed || isMobileOpen) && item.badge && (
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full font-mono ${
                          item.badgeColor || 'bg-surface-elevated text-slate-400 border border-border'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Community support and feedback entries */}
      <div className="px-3 pb-2 space-y-2">
        <SupportButton compact={collapsed && !isMobileOpen} onOpen={onCloseMobile} />
        <FeedbackButton compact={collapsed && !isMobileOpen} onOpen={onCloseMobile} />
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Sidebar */}
      <aside
        ref={desktopAsideRef}
        data-timeline-sidebar-rail={currentView === 'timeline-preview' ? '' : undefined}
        className={`hidden md:flex h-[100dvh] flex-col glass-panel border-r border-border transition-all duration-300 relative z-30 ${
          collapsed ? 'w-20' : 'w-64'
        }`}
      >
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Overlay portaled to document.body (z-45 > MusicPlayerBar z-30, < z-50 modals) */}
      {typeof document !== 'undefined' && createPortal(
        <div
          ref={mobileOverlayRef}
          data-timeline-sidebar-overlay={currentView === 'timeline-preview' ? '' : undefined}
          className="fixed inset-0 z-[46] md:hidden"
          style={{
            visibility: isMobileOpen ? 'visible' : 'hidden',
            pointerEvents: isMobileOpen ? 'auto' : 'none',
          }}
          aria-hidden={!isMobileOpen}
        >
          <div
            ref={mobileScrimRef}
            className="fixed inset-0 bg-black/75 backdrop-blur-sm"
            style={{ opacity: isMobileOpen ? 1 : 0 }}
            onClick={onCloseMobile}
          />
          <div
            ref={mobilePanelRef}
            data-sidebar-panel=""
            data-open={isMobileOpen ? 'true' : 'false'}
            className="fixed inset-y-0 left-0 w-72 max-w-[85vw] bg-surface shadow-2xl border-r border-border z-[46] flex flex-col pt-[var(--safe-top-compact,env(safe-area-inset-top,0px))] pb-[env(safe-area-inset-bottom,0px)] touch-pan-y"
            style={{ transform: isMobileOpen ? 'translate3d(0px, 0, 0)' : 'translate3d(-100%, 0, 0)' }}
          >
            {sidebarContent}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
