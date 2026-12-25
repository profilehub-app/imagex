import React, { useEffect, useMemo, useState } from 'react';
import { X, CheckCheck, Trash2, Bell, AlertTriangle, Info, CheckCircle2, AlertCircle, FolderOpen, ExternalLink } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { NotificationMusicCard } from '../music/player/NotificationMusicCard';
import { NotificationActivitySection } from './NotificationActivitySection';
import { useBackgroundActivities } from '../../hooks/useBackgroundActivities';
import { useProfileHubStore } from '../../store/useProfileHubStore';
import { isNotificationVisibleInSafeMode } from '../../services/safeModeRuntime';
import { validatePublicHttpsUrl } from '../../services/communityConfig';
import { backendApi } from '../../services/realApi';
import { translations } from '../../i18n/translations';
import type { Album, AppSettings, NotificationCategory, NotificationItem, ViewId } from '../../types';
import {
  getDrawerAnimationClass,
  getSpeedClass,
  getDistanceClass
} from '../../services/motionConfig';

export interface NotificationDrawerPanelProps {
  open: boolean;
  safeModeEnabled: boolean;
  musicSafeModeLocked?: boolean;
  notifications: NotificationItem[];
  albums: Album[];
  settings: AppSettings;
  onClose: () => void;
  onMarkAllRead: () => void;
  onClearAll?: () => void;
  onNavigate: (viewId: ViewId, albumId?: string) => void;
  onRevealPath?: (path: string) => void;
  onOpenSettingsSection?: (section: string) => void;
  onOpenCreatorUrl?: (url: string) => void;
  onDismissNotification?: (id: string) => void;
}

function getCategoryLabel(category: NotificationCategory | undefined, t: Record<string, string>, isEn: boolean): string | null {
  if (!category || category === 'local') return null;
  if (category === 'creator') return t.categoryCreator || 'Timeline';
  if (category === 'announcement') return t.categoryAnnouncement || (isEn ? 'Notice' : 'Aviso');
  if (category === 'update') return t.categoryUpdate || (isEn ? 'Update' : 'Atualização');
  if (category === 'music') return t.categoryMusic || (isEn ? 'Music' : 'Música');
  return null;
}

type DrawerCategoryFilter = 'all' | 'creator' | 'music' | 'downloads';

export const NotificationDrawerPanel: React.FC<NotificationDrawerPanelProps> = ({
  open,
  safeModeEnabled,
  musicSafeModeLocked,
  notifications,
  albums,
  settings,
  onClose,
  onMarkAllRead,
  onClearAll,
  onNavigate,
  onRevealPath = (path) => {
    void backendApi.revealInFolder(path);
  },
  onOpenSettingsSection,
  onOpenCreatorUrl,
  onDismissNotification,
}) => {
  const t = translations[settings.language]?.notifications || translations['en-US'].notifications;
  const isEn = settings.language === 'en-US';
  const noAnim = Boolean(settings.disableAllAnimations);
  const speedClass = getSpeedClass(settings.animationSpeed || 'normal');

  const effectiveMusicLocked = musicSafeModeLocked ?? safeModeEnabled;
  const minimizedMusic = useMusicPlayerStore((s) => s.minimizedToNotificationCenter);
  const currentMusicEntry = useMusicPlayerStore((s) => s.currentEntry);
  const musicConnectMode = useMusicPlayerStore((s) => s.connectMode);
  const showMusicCard = Boolean(
    minimizedMusic && !effectiveMusicLocked && (currentMusicEntry || musicConnectMode === 'remote_controlling'),
  );

  const [activeFilter, setActiveFilter] = useState<DrawerCategoryFilter>('all');

  useEffect(() => {
    if (effectiveMusicLocked && activeFilter === 'music') {
      setActiveFilter('all');
    }
  }, [effectiveMusicLocked, activeFilter]);

  const visibleNotifications = useMemo(() => {
    if (!safeModeEnabled) return notifications;
    return notifications.filter((notif) =>
      isNotificationVisibleInSafeMode(notif, albums, effectiveMusicLocked),
    );
  }, [notifications, albums, safeModeEnabled, effectiveMusicLocked]);

  const filteredNotifications = useMemo(() => {
    if (activeFilter === 'all') return visibleNotifications;
    if (activeFilter === 'creator') return visibleNotifications.filter((n) => n.category === 'creator');
    if (activeFilter === 'music') return visibleNotifications.filter((n) => n.category === 'music');
    return visibleNotifications.filter((n) => !n.category || n.category === 'local');
  }, [visibleNotifications, activeFilter]);

  const filterPills = useMemo(() => {
    const tMap = t as Record<string, string>;
    const pills: Array<{ id: DrawerCategoryFilter; label: string }> = [
      { id: 'all', label: tMap.filterAll || (isEn ? 'All' : 'Todas') },
      { id: 'creator', label: tMap.filterTimeline || 'Timeline' },
    ];
    if (!effectiveMusicLocked) {
      pills.push({ id: 'music', label: tMap.filterMusic || (isEn ? 'Music' : 'Música') });
    }
    pills.push({ id: 'downloads', label: tMap.filterDownloads || 'Downloads' });
    return pills;
  }, [t, isEn, effectiveMusicLocked]);
  const clientActivities = useBackgroundActivities();
  const hasVisibleClientActivity = clientActivities.some((item) => {
    if (effectiveMusicLocked && item.kind === 'music_collection') return false;
    if (safeModeEnabled && item.isNsfw) return false;
    return true;
  });
  const jobs = useAppStore((s) => s.jobs);
  const sessionJobIds = useAppStore((s) => s.sessionJobIds);
  const dismissedDockJobIds = useAppStore((s) => s.dismissedDockJobIds);
  const hasVisibleJobActivity = jobs.some(
    (job) =>
      sessionJobIds.includes(job.id) &&
      !dismissedDockJobIds.includes(job.id) &&
      !(safeModeEnabled && Boolean((job as { contentSafety?: { isNsfw?: boolean } }).contentSafety?.isNsfw)),
  );
  const hasAnyActivity = hasVisibleClientActivity || hasVisibleJobActivity;
  const hasUnreadNotifications = visibleNotifications.some((n) => !n.isRead);
  const clearAllLabel = (t as Record<string, string>).clearAll || (isEn ? 'Clear all' : 'Limpar tudo');
  const dismissLabel = (t as Record<string, string>).dismiss || (isEn ? 'Dismiss' : 'Dispensar');

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      ></div>

      {/* Drawer Content */}
      <div className={`relative w-full max-w-sm h-full bg-surface border-l border-border shadow-2xl flex flex-col z-10 pt-[var(--safe-top-compact,env(safe-area-inset-top,0px))] pb-[env(safe-area-inset-bottom,0px)] pr-[env(safe-area-inset-right,0px)] ${getDrawerAnimationClass(settings.drawerAnimation || 'slide', settings.disableAllAnimations)} ${getSpeedClass(settings.animationSpeed || 'normal')} ${getDistanceClass(settings.animationDistance || 'normal')}`}>
        <div className="px-4 h-12 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bell size={18} className="text-brand-400 shrink-0" />
            <h3 className="font-bold text-sm text-slate-100 truncate">{t.centerTitle}</h3>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onMarkAllRead}
              disabled={!hasUnreadNotifications}
              className="w-10 h-10 rounded-lg border border-transparent text-slate-400 hover:text-slate-200 hover:bg-surface-elevated text-xs inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-400"
              title={t.markAllRead}
              aria-label={t.markAllRead}
            >
              <CheckCheck size={16} />
            </button>
            {onClearAll && (
              <button
                type="button"
                onClick={onClearAll}
                disabled={visibleNotifications.length === 0}
                data-testid="notification-drawer-clear-all"
                className="w-10 h-10 rounded-lg border border-transparent text-slate-400 hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/30 text-xs inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:border-transparent disabled:hover:text-slate-400"
                title={clearAllLabel}
                aria-label={clearAllLabel}
              >
                <Trash2 size={16} />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={isEn ? 'Close' : 'Fechar'}
              className="w-10 h-10 rounded-lg border border-transparent text-slate-400 hover:text-slate-200 hover:bg-surface-elevated inline-flex items-center justify-center transition-colors cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={t.centerTitle}
          className="px-4 py-2 border-b border-border flex items-center gap-1.5 overflow-x-auto shrink-0"
        >
          {filterPills.map((pill) => {
            const selected = activeFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`notification-filter-${pill.id}`}
                onClick={() => setActiveFilter(pill.id)}
                className={`inline-flex items-center justify-center h-8 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight transition-colors cursor-pointer shrink-0 ${
                  selected
                    ? 'bg-brand-600 border-brand-500 text-white'
                    : 'bg-surface-elevated/60 border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated'
                } ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {showMusicCard && <NotificationMusicCard isEn={isEn} onCloseDrawer={onClose} />}
          <NotificationActivitySection
            safeModeEnabled={safeModeEnabled}
            musicSafeModeLocked={effectiveMusicLocked}
            language={settings.language}
            onNavigate={onNavigate}
            onCloseDrawer={onClose}
          />
          {filteredNotifications.length === 0 ? (
            !showMusicCard && !hasAnyActivity && (
              <div className="text-center py-12 text-slate-500 text-xs">
                {activeFilter === 'all'
                  ? t.noNotifications
                  : (t as Record<string, string>).noFilteredNotifications || t.noNotifications}
              </div>
            )
          ) : (
            filteredNotifications.map(notif => {
              const categoryLabel = getCategoryLabel(notif.category, t as Record<string, string>, isEn);
              const safeActionUrl = validatePublicHttpsUrl(notif.actionUrl);
              const isInteractive = Boolean(
                notif.settingsSection ||
                  (notif.creatorUrl && notif.linkViewId === 'profile-hub') ||
                  (notif.musicRoute && !effectiveMusicLocked) ||
                  notif.linkViewId,
              );
              return (
              <div
                key={notif.id}
                onClick={
                  isInteractive
                    ? () => {
                        if (notif.settingsSection) {
                          onOpenSettingsSection?.(notif.settingsSection);
                          onNavigate('settings');
                          onClose();
                          return;
                        }
                        if (notif.creatorUrl && notif.linkViewId === 'profile-hub') {
                          onOpenCreatorUrl?.(notif.creatorUrl);
                          onNavigate('profile-hub');
                          onClose();
                          return;
                        }
                        if (notif.musicRoute && !effectiveMusicLocked) {
                          if (typeof window !== 'undefined' && notif.musicRoute.startsWith('#/music-lab')) {
                            window.location.hash = notif.musicRoute;
                          }
                          onNavigate('music-lab');
                          onClose();
                          return;
                        }
                        if (notif.linkViewId) {
                          onNavigate(notif.linkViewId, notif.linkAlbumId);
                          onClose();
                        }
                      }
                    : undefined
                }
                className={`p-3 rounded-xl border transition-all ${isInteractive ? 'cursor-pointer' : ''} ${
                  notif.isRead
                    ? 'bg-surface-elevated/40 border-border text-slate-400'
                    : 'bg-surface-elevated border-brand-500/30 text-slate-200 shadow-sm'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <div className="mt-0.5 shrink-0">
                    {notif.type === 'success' && <CheckCircle2 size={16} className="text-emerald-400" />}
                    {notif.type === 'warning' && <AlertTriangle size={16} className="text-amber-400" />}
                    {notif.type === 'error' && <AlertCircle size={16} className="text-rose-400" />}
                    {notif.type === 'info' && <Info size={16} className="text-brand-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <h4 className="text-xs font-semibold text-slate-100 truncate">{notif.title}</h4>
                        {categoryLabel && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-surface border border-border text-[9px] font-semibold uppercase tracking-wide text-brand-400">
                            {categoryLabel}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="text-[10px] font-mono leading-tight tabular-nums text-slate-500">{notif.timestamp}</span>
                        {onDismissNotification && (
                          <button
                            type="button"
                            data-testid={`dismiss-notification-${notif.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onDismissNotification(notif.id);
                            }}
                            className={`w-7 h-7 -mr-1 rounded-lg border border-transparent inline-flex items-center justify-center text-slate-500 hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/30 transition-colors cursor-pointer shrink-0 ${noAnim ? '' : `cute-press ${speedClass}`}`}
                            title={dismissLabel}
                            aria-label={dismissLabel}
                          >
                            <X size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-300 mt-1 leading-relaxed">{notif.message}</p>
                    {safeActionUrl && (
                      <div className="mt-2">
                        <a
                          href={safeActionUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand-500/15 hover:bg-brand-500/25 border border-brand-500/30 text-brand-300 text-[10.5px] font-semibold transition-colors ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`}
                        >
                          <ExternalLink size={11} />
                          <span>{notif.actionLabel || (t as Record<string, string>).openLink || (isEn ? 'Open link' : 'Abrir link')}</span>
                        </a>
                      </div>
                    )}
                    {notif.filePath && (
                      <div className="mt-2 space-y-1.5">
                        <div
                          className="px-2 py-1 rounded-lg bg-surface-elevated border border-border font-mono text-[10px] text-slate-300 truncate"
                          title={notif.filePath}
                        >
                          {notif.filePath}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRevealPath(notif.filePath!);
                          }}
                          className="cute-press cute-icon-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-[10.5px] font-semibold cursor-pointer"
                        >
                          <span className="cute-tilt-hop inline-flex">
                            <FolderOpen size={11} />
                          </span>
                          <span>{settings.language === 'en-US' ? 'Open folder' : 'Abrir pasta'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

export const NotificationDrawer: React.FC = () => {
  const {
    notificationDrawerOpen,
    setNotificationDrawerOpen,
    notifications,
    albums,
    markNotificationsAsRead,
    dismissServerNotification,
    clearAllNotifications,
    setSettingsFocusSection,
    navigateToView,
    settings
  } = useAppStore();

  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const musicSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  return (
    <NotificationDrawerPanel
      open={notificationDrawerOpen}
      safeModeEnabled={safeModeEnabled}
      musicSafeModeLocked={musicSafeModeLocked}
      notifications={notifications}
      albums={albums}
      settings={settings}
      onClose={() => setNotificationDrawerOpen(false)}
      onMarkAllRead={markNotificationsAsRead}
      onClearAll={() => void clearAllNotifications()}
      onNavigate={navigateToView}
      onOpenSettingsSection={(section) => setSettingsFocusSection(section)}
      onOpenCreatorUrl={(url) => useProfileHubStore.getState().requestProfileOpen(url)}
      onDismissNotification={(id) => void dismissServerNotification(id)}
    />
  );
};
