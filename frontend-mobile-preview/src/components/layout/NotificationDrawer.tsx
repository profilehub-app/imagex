import React, { useEffect, useMemo } from 'react';
import { X, CheckCheck, Bell, AlertTriangle, Info, CheckCircle2, AlertCircle, FolderOpen } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useContentSafetyStore } from '../../store/useContentSafetyStore';
import { isNotificationVisibleInSafeMode } from '../../services/safeModeRuntime';
import { backendApi } from '../../services/realApi';
import { translations } from '../../i18n/translations';
import type { Album, AppSettings, NotificationItem, ViewId } from '../../types';
import {
  getDrawerAnimationClass,
  getSpeedClass,
  getDistanceClass
} from '../../services/motionConfig';

export interface NotificationDrawerPanelProps {
  open: boolean;
  safeModeEnabled: boolean;
  notifications: NotificationItem[];
  albums: Album[];
  settings: AppSettings;
  onClose: () => void;
  onMarkAllRead: () => void;
  onNavigate: (viewId: ViewId, albumId?: string) => void;
  onRevealPath?: (path: string) => void;
}

export const NotificationDrawerPanel: React.FC<NotificationDrawerPanelProps> = ({
  open,
  safeModeEnabled,
  notifications,
  albums,
  settings,
  onClose,
  onMarkAllRead,
  onNavigate,
  onRevealPath = (path) => {
    void backendApi.revealInFolder(path);
  },
}) => {
  const t = translations[settings.language]?.notifications || translations['en-US'].notifications;

  const visibleNotifications = useMemo(() => {
    if (!safeModeEnabled) return notifications;
    return notifications.filter((notif) => isNotificationVisibleInSafeMode(notif, albums));
  }, [notifications, albums, safeModeEnabled]);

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
      <div className={`relative w-full max-w-sm h-full bg-surface border-l border-border shadow-2xl flex flex-col z-10 ${getDrawerAnimationClass(settings.drawerAnimation || 'slide', settings.disableAllAnimations)} ${getSpeedClass(settings.animationSpeed || 'normal')} ${getDistanceClass(settings.animationDistance || 'normal')}`}>
        <div className="p-4 border-b border-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bell size={18} className="text-brand-400" />
            <h3 className="font-bold text-sm text-slate-100">{t.centerTitle}</h3>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onMarkAllRead}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-surface-elevated text-xs flex items-center gap-1 transition-colors"
              title={t.markAllRead}
            >
              <CheckCheck size={14} />
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-surface-elevated transition-colors"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {visibleNotifications.length === 0 ? (
            <div className="text-center py-12 text-slate-500 text-xs">
              {t.noNotifications}
            </div>
          ) : (
            visibleNotifications.map(notif => (
              <div
                key={notif.id}
                onClick={() => {
                  if (notif.linkViewId) {
                    onNavigate(notif.linkViewId, notif.linkAlbumId);
                    onClose();
                  }
                }}
                className={`p-3 rounded-xl border transition-all cursor-pointer ${
                  notif.isRead
                    ? 'bg-surface-elevated/40 border-border text-slate-400'
                    : 'bg-surface-elevated border-brand-500/30 text-slate-200 shadow-sm'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <div className="mt-0.5">
                    {notif.type === 'success' && <CheckCircle2 size={16} className="text-emerald-400" />}
                    {notif.type === 'warning' && <AlertTriangle size={16} className="text-amber-400" />}
                    {notif.type === 'error' && <AlertCircle size={16} className="text-rose-400" />}
                    {notif.type === 'info' && <Info size={16} className="text-brand-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-slate-100 truncate">{notif.title}</h4>
                      <span className="text-[10px] font-mono text-slate-500">{notif.timestamp}</span>
                    </div>
                    <p className="text-[11px] text-slate-300 mt-1 leading-relaxed">{notif.message}</p>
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
            ))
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
    navigateToView,
    settings
  } = useAppStore();

  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);

  return (
    <NotificationDrawerPanel
      open={notificationDrawerOpen}
      safeModeEnabled={safeModeEnabled}
      notifications={notifications}
      albums={albums}
      settings={settings}
      onClose={() => setNotificationDrawerOpen(false)}
      onMarkAllRead={markNotificationsAsRead}
      onNavigate={navigateToView}
    />
  );
};
