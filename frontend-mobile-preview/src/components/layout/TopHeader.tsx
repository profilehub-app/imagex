import React, { useState, useEffect } from 'react';
import { Search, Menu, Command, Bot, Folder, X, Languages, Maximize2, Minimize2 } from 'lucide-react';
import { NotificationBellButton } from '../common/NotificationBellButton';
import { toggleAppFullscreen, isAppFullscreen, isDesktopApp, getDesktopFullscreen, toggleDesktopFullscreen, desktopFullscreenEvent } from '../../services/desktopService';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { updateNeedsAttention } from '../../services/updateAlerts';
import { SafeModeToggleButton } from '../common/SafeModeToggleButton';

interface TopHeaderProps {
  onOpenMobileMenu?: () => void;
}

export const TopHeader: React.FC<TopHeaderProps> = ({ onOpenMobileMenu }) => {
  const {
    settings,
    updateInfo,
    dismissedUpdateVersion,
    updateSettings,
    notifications,
    setNotificationDrawerOpen,
    setCommandPaletteOpen,
    setAiChatOpen,
    currentView,
    activeAlbumId,
    albums,
    activeAlbumFolder,
    setActiveAlbumFolder,
    navigateToView
  } = useAppStore();

  const t = translations[settings.language].header;
  const isEn = settings.language === 'en-US';
  const updateAttention = updateNeedsAttention(updateInfo, dismissedUpdateVersion);
  const unreadCount = notifications.filter(n => !n.isRead).length;
  const currentAlbum = currentView === 'album-detail' ? albums.find(a => a.id === activeAlbumId) : null;
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    let mounted = true;
    const syncFullscreenState = async () => {
      const native = await getDesktopFullscreen();
      if (mounted) setIsFullscreen(native === null ? isAppFullscreen() : native);
    };

    syncFullscreenState();
    document.addEventListener('fullscreenchange', syncFullscreenState);
    document.addEventListener('webkitfullscreenchange', syncFullscreenState);
    document.addEventListener('mozfullscreenchange', syncFullscreenState);
    document.addEventListener('MSFullscreenChange', syncFullscreenState);
    window.addEventListener(desktopFullscreenEvent, syncFullscreenState);
    window.addEventListener('pywebviewready', syncFullscreenState);

    return () => {
      mounted = false;
      document.removeEventListener('fullscreenchange', syncFullscreenState);
      document.removeEventListener('webkitfullscreenchange', syncFullscreenState);
      document.removeEventListener('mozfullscreenchange', syncFullscreenState);
      document.removeEventListener('MSFullscreenChange', syncFullscreenState);
      window.removeEventListener(desktopFullscreenEvent, syncFullscreenState);
      window.removeEventListener('pywebviewready', syncFullscreenState);
    };
  }, []);

  return (
    <div className="imagex-top-header-outer select-none relative z-20">
      <header className="imagex-top-header-inner glass-panel min-h-[calc(54px+var(--safe-top-compact,env(safe-area-inset-top,0px)))] md:h-[calc(3.5rem+env(safe-area-inset-top,0px))] md:min-h-0 pt-[calc(6px+var(--safe-top-compact,env(safe-area-inset-top,0px)))] pb-2 md:pt-[env(safe-area-inset-top,0px)] md:pb-0 pl-[max(14px,env(safe-area-inset-left,0px))] pr-[max(14px,env(safe-area-inset-right,0px))] sm:pl-[max(1rem,env(safe-area-inset-left,0px))] sm:pr-[max(1rem,env(safe-area-inset-right,0px))] flex items-center justify-between gap-2 sm:gap-3">
      {/* Left: Mobile Menu & Active Folder Breadcrumb */}
      <div className="flex items-center gap-2 shrink-0">
        {onOpenMobileMenu && (
          <button
            onClick={onOpenMobileMenu}
            className="md:hidden relative w-10 h-10 rounded-full bg-surface-elevated border border-border text-slate-300 hover:text-slate-100 shrink-0 active:scale-95 transition-transform inline-flex items-center justify-center"
            title={t.navigationMenu || (isEn ? 'Navigation Menu' : 'Menu de Navegação')}
            aria-label={`${t.openMenu || (isEn ? 'Open Menu' : 'Abrir Menu')}${updateAttention ? `: ${translations[settings.language].updater.modalTitle}` : ''}`}
          >
            <Menu size={20} />
            {updateAttention && <span aria-hidden="true" className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-amber-400 ring-2 ring-slate-900" />}
          </button>
        )}

        {/* Top Bar Folder Breadcrumb if viewing an album or filtered gallery folder */}
        {currentAlbum ? (
          <div className="hidden md:flex items-center gap-1.5 text-xs text-slate-400 bg-surface-elevated/70 px-2.5 py-1 rounded-xl border border-border">
            <button
              onClick={() => {
                setActiveAlbumFolder(null);
                navigateToView('gallery');
              }}
              className="hover:text-brand-300 transition-colors"
              title={t.goToAllAlbums || (isEn ? 'Go to all albums' : 'Ir para todos os álbuns')}
            >
              {t.allAlbums || (isEn ? 'Albums' : 'Álbuns')}
            </button>
            <span className="text-slate-600">/</span>
            <button
              onClick={() => {
                setActiveAlbumFolder(currentAlbum.folder || (isEn ? 'General' : 'Geral'));
                navigateToView('gallery');
              }}
              className="text-violet-400 hover:text-violet-200 font-semibold flex items-center gap-1 cursor-pointer"
              title={(t.viewFolderAlbums || (isEn ? 'View all albums in folder "{folder}"' : 'Ver todos os álbuns da pasta "{folder}"')).replace('{folder}', currentAlbum.folder || (isEn ? 'General' : 'Geral'))}
            >
              <Folder size={12} />
              <span>{currentAlbum.folder || (isEn ? 'General' : 'Geral')}</span>
            </button>
          </div>
        ) : activeAlbumFolder && currentView === 'gallery' ? (
          <div className="hidden md:flex items-center gap-1.5 text-xs text-slate-400 bg-surface-elevated/70 pl-2.5 pr-1.5 py-1 rounded-xl border border-border">
            <span>{t.folder || 'Folder:'}</span>
            <span className="text-violet-400 font-semibold flex items-center gap-1">
              <Folder size={12} />
              {activeAlbumFolder}
            </span>
            <button
              onClick={() => setActiveAlbumFolder(null)}
              className="p-0.5 rounded-md hover:bg-surface-hover text-slate-400 hover:text-rose-400 transition-colors cursor-pointer ml-0.5"
              title={t.clearFolderFilter || 'Limpar filtro de pasta'}
            >
              <X size={12} />
            </button>
          </div>
        ) : null}
      </div>

      {/* Center: Search & Raycast Trigger (Fluid responsive sizing) */}
      <div className="flex-1 min-w-0 max-w-2xl">
        <button
          onClick={() => setCommandPaletteOpen(true)}
          className="w-full h-10 flex items-center justify-between px-3 sm:px-3.5 rounded-full sm:rounded-xl bg-surface-elevated/80 border border-border text-slate-400 hover:text-slate-200 hover:border-slate-700 text-xs transition-all shadow-inner truncate group"
        >
          <div className="flex items-center gap-2 min-w-0 truncate">
            <Search size={17} className="text-slate-400 group-hover:text-brand-400 transition-colors shrink-0" />
            <span className="truncate text-xs">{t.searchPlaceholder}</span>
          </div>
          <kbd className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-border text-[10px] font-mono text-slate-400 shrink-0">
            <Command size={10} /> K
          </kbd>
        </button>
      </div>

      {/* Right: Safe Mode + Language switch + Fullscreen Toggle + AI Chat & Notification Bell */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        <span className="sm:hidden">
          <SafeModeToggleButton variant="mobile" className="!w-10 !h-10 !min-w-0 !min-h-0 shrink-0" />
        </span>
        <span className="hidden sm:inline-flex">
          <SafeModeToggleButton variant="header" />
        </span>
        {/* Toggle Window Fullscreen / Restore Button (hidden on mobile phones where PWA is already fullscreen) */}
        <button
          onClick={() => isDesktopApp() ? toggleDesktopFullscreen() : toggleAppFullscreen(isFullscreen, setIsFullscreen)}
          className="hidden sm:flex h-10 px-2.5 rounded-xl bg-surface-elevated border border-border text-slate-300 hover:text-slate-100 hover:border-brand-500/40 transition-all items-center gap-1.5 active:scale-95 shadow-sm cursor-pointer"
          title={
            isFullscreen
              ? (isEn ? "Exit Fullscreen (Esc / F11)" : "Sair da Tela Cheia (Esc / F11)")
              : (isEn ? "Toggle Fullscreen / Normal Window (F11)" : "Alternar Tela Cheia / Janela Normal (F11)")
          }
          aria-label={isEn ? "Toggle Fullscreen" : "Alternar Tela Cheia"}
        >
          {isFullscreen ? (
            <Minimize2 size={15} className="text-amber-400" />
          ) : (
            <Maximize2 size={15} className="text-brand-400" />
          )}
          <span className="hidden xl:inline text-[11px] font-semibold text-slate-300">
            {isFullscreen
              ? (isEn ? "Exit Fullscreen" : "Sair Tela Cheia")
              : (isEn ? "Fullscreen" : "Tela Cheia")}
          </span>
        </button>
        {/* Language Toggle Button */}
        <button
          onClick={() => updateSettings({ language: settings.language === 'en-US' ? 'pt-BR' : 'en-US' })}
          className="h-10 px-2.5 rounded-full sm:rounded-xl bg-surface-elevated border border-border text-xs font-mono font-bold text-slate-300 hover:text-slate-100 hover:border-brand-500/40 transition-all flex items-center gap-1.5 active:scale-95 shadow-sm"
          title={settings.language === 'en-US' ? t.switchToPt : t.switchToEn}
          aria-label={t.languageToggle}
        >
          <Languages size={16} className="text-brand-400" />
          <span className="uppercase text-[11px] font-bold">{settings.language === 'en-US' ? 'EN' : 'PT'}</span>
        </button>

        {/* AI Co-Pilot Chat Drawer Trigger */}
        <button
          onClick={() => setAiChatOpen(true)}
          className="w-10 h-10 sm:w-auto sm:px-3 rounded-full sm:rounded-xl bg-surface-elevated border border-border text-slate-300 hover:text-slate-100 hover:border-brand-500/40 relative transition-all shrink-0 active:scale-95 flex items-center justify-center gap-1.5 group"
          title={t.openAiChat || 'Abrir AI Chat Co-Pilot'}
          aria-label={t.openAiChat || 'Abrir AI Chat Co-Pilot'}
        >
          <Bot size={19} className="text-brand-400 group-hover:scale-110 transition-transform" />
          <span className="hidden md:inline text-xs font-semibold text-slate-200">AI Chat</span>
        </button>

        <NotificationBellButton
          onClick={() => setNotificationDrawerOpen(true)}
          unreadCount={unreadCount}
          className="w-10 h-10 rounded-full bg-surface-elevated border border-border text-slate-400 hover:text-slate-200 hover:border-slate-700 relative transition-all shrink-0 active:scale-95 inline-flex items-center justify-center"
          title={t.notifications}
          ariaLabel={t.notifications}
          iconSize={20}
          unreadDotClassName="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--tl-accent,var(--accent-color))] ring-2 ring-[var(--bg-surface)]"
        />
      </div>
      </header>
    </div>
  );
};
