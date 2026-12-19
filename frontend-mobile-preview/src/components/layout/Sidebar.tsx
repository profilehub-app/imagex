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
          data-timeline-sidebar-overlay={currentView === 'timeline-preview' ? '' : undefined}
          className={`fixed inset-0 z-[45] md:hidden transition-all duration-300 ease-out ${
            isMobileOpen ? 'visible pointer-events-auto' : 'invisible pointer-events-none delay-200'
          }`}
          aria-hidden={!isMobileOpen}
        >
          <div
            className={`fixed inset-0 bg-black/75 backdrop-blur-sm transition-opacity duration-300 ease-out ${
              isMobileOpen ? 'opacity-100' : 'opacity-0'
            }`}
            onClick={onCloseMobile}
          />
          <div
            data-sidebar-panel=""
            className={`fixed inset-y-0 left-0 w-72 max-w-[85vw] bg-surface shadow-2xl border-r border-border z-[45] flex flex-col pt-[var(--safe-top-compact,env(safe-area-inset-top,0px))] pb-[env(safe-area-inset-bottom,0px)] transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
              isMobileOpen ? 'translate-x-0' : '-translate-x-full'
            }`}
          >
            {sidebarContent}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
