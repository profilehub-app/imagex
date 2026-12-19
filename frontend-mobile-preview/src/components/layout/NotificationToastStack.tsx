import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  X,
  CheckCircle2,
  AlertTriangle,
  Info,
  AlertCircle,
  FolderOpen,
  ExternalLink
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { useProfileHubStore } from '../../store/useProfileHubStore';
import { backendApi } from '../../services/realApi';
import { validatePublicHttpsUrl } from '../../services/communityConfig';
import { getSpeedClass } from '../../services/motionConfig';
import type { NotificationItem } from '../../types';

const ToastCard: React.FC<{
  toast: NotificationItem;
  isEn: boolean;
  speedClass: string;
  disableAnimations?: boolean;
  onDismiss: (id: string) => void;
  onNavigate: (toast: NotificationItem) => void;
}> = ({ toast, isEn, speedClass, disableAnimations, onDismiss, onNavigate }) => {
  const [hovered, setHovered] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const safeActionUrl = validatePublicHttpsUrl(toast.actionUrl);

  const durationMs =
    toast.type === 'error'
      ? 7500
      : toast.filePath || toast.linkViewId
      ? 7000
      : toast.type === 'info'
      ? 4200
      : 5500;

  const triggerClose = useCallback(() => {
    if (closing) return;
    if (disableAnimations) {
      onDismiss(toast.id);
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      onDismiss(toast.id);
    }, 200);
  }, [closing, disableAnimations, onDismiss, toast.id]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (hovered || closing) return;
    const timer = window.setTimeout(() => {
      triggerClose();
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [toast.id, durationMs, hovered, closing, triggerClose]);

  const accentClasses =
    toast.type === 'success'
      ? 'border-emerald-500/40 bg-slate-950/95 shadow-emerald-950/40'
      : toast.type === 'error'
      ? 'border-rose-500/45 bg-slate-950/95 shadow-rose-950/40'
      : toast.type === 'warning'
      ? 'border-amber-500/45 bg-slate-950/95 shadow-amber-950/40'
      : 'border-brand-500/40 bg-slate-950/95 shadow-brand-950/40';

  const barClasses =
    toast.type === 'success'
      ? 'bg-emerald-400'
      : toast.type === 'error'
      ? 'bg-rose-400'
      : toast.type === 'warning'
      ? 'bg-amber-400'
      : 'bg-brand-400';

  const haloClasses =
    toast.type === 'success'
      ? 'bg-emerald-400/30 border-emerald-400/50'
      : toast.type === 'error'
      ? 'bg-rose-400/30 border-rose-400/50'
      : toast.type === 'warning'
      ? 'bg-amber-400/30 border-amber-400/50'
      : 'bg-brand-400/30 border-brand-400/50';

  const iconMotionClass = disableAnimations
    ? ''
    : toast.type === 'success'
    ? 'bookmark-boing'
    : toast.type === 'error'
    ? 'cute-toast-wiggle'
    : toast.type === 'warning'
    ? 'follow-spring'
    : 'cute-badge-pop';

  const handleOpenFolder = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!toast.filePath) return;
    await backendApi.revealInFolder(toast.filePath);
  };

  return (
    <div
      role={toast.type === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`pointer-events-auto relative overflow-hidden rounded-2xl border backdrop-blur-xl shadow-2xl p-3.5 pl-4 text-slate-100 ${speedClass} ${accentClasses} ${
        disableAnimations ? '' : closing ? 'animate-toast-out' : 'animate-toast-in'
      }`}
    >
      <span className={`absolute left-0 top-0 bottom-0 w-1 ${barClasses}`} />

      <div className="flex items-start gap-2.5">
        <div className="relative mt-0.5 shrink-0 flex items-center justify-center w-6 h-6">
          {!disableAnimations && (
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 rounded-full border cute-halo-pulse ${haloClasses}`}
            />
          )}
          <span className={`relative inline-flex items-center justify-center ${iconMotionClass}`}>
            {toast.type === 'success' && <CheckCircle2 size={17} className="text-emerald-400" />}
            {toast.type === 'warning' && <AlertTriangle size={17} className="text-amber-400" />}
            {toast.type === 'error' && <AlertCircle size={17} className="text-rose-400" />}
            {toast.type === 'info' && <Info size={17} className="text-brand-400" />}
          </span>
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <h4 className="text-xs font-bold text-slate-100 leading-snug">{toast.title}</h4>
            <button
              type="button"
              onClick={triggerClose}
              className="cute-icon-btn p-0.5 -mr-1 -mt-0.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-surface-hover cursor-pointer shrink-0"
              aria-label={isEn ? 'Close notification' : 'Fechar notificação'}
            >
              <X size={14} />
            </button>
          </div>

          <p className="text-[11.5px] text-slate-300 mt-1 leading-relaxed break-words">
            {toast.message}
          </p>

          {toast.filePath && (
            <div
              className="mt-2 px-2 py-1 rounded-lg bg-surface-elevated border border-border font-mono text-[10px] text-slate-300 truncate"
              title={toast.filePath}
            >
              {toast.filePath}
            </div>
          )}

          {(toast.filePath || toast.linkViewId || toast.settingsSection || safeActionUrl) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {toast.filePath && (
                <button
                  type="button"
                  onClick={handleOpenFolder}
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-[11px] font-semibold cursor-pointer"
                >
                  <span className="cute-tilt-hop inline-flex">
                    <FolderOpen size={12} />
                  </span>
                  <span>{isEn ? 'Open folder' : 'Abrir pasta'}</span>
                </button>
              )}
              {(toast.linkViewId || toast.settingsSection) && (
                <button
                  type="button"
                  onClick={() => onNavigate(toast)}
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand-500/20 hover:bg-brand-500/30 border border-brand-400/40 text-brand-200 text-[11px] font-semibold cursor-pointer"
                >
                  <span className="cute-nudge-ne inline-flex">
                    <ExternalLink size={12} />
                  </span>
                  <span>{toast.actionLabel || (isEn ? 'Open' : 'Abrir')}</span>
                </button>
              )}
              {!toast.linkViewId && !toast.settingsSection && safeActionUrl && (
                <a
                  href={safeActionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand-500/20 hover:bg-brand-500/30 border border-brand-400/40 text-brand-200 text-[11px] font-semibold cursor-pointer"
                >
                  <span className="cute-nudge-ne inline-flex">
                    <ExternalLink size={12} />
                  </span>
                  <span>{toast.actionLabel || (isEn ? 'Open' : 'Abrir')}</span>
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {!disableAnimations && !closing && (
        <span
          aria-hidden="true"
          style={{
            ['--toast-duration' as any]: `${durationMs}ms`,
            animationPlayState: hovered ? 'paused' : 'running'
          }}
          className={`pointer-events-none absolute left-1 right-0 bottom-0 h-[2px] opacity-60 cute-toast-progress ${barClasses}`}
        />
      )}
    </div>
  );
};

export const NotificationToastStack: React.FC = () => {
  const activeToasts = useAppStore(state => state.activeToasts);
  const notificationDrawerOpen = useAppStore(state => state.notificationDrawerOpen);
  const dismissToast = useAppStore(state => state.dismissToast);
  const navigateToView = useAppStore(state => state.navigateToView);
  const setSettingsFocusSection = useAppStore(state => state.setSettingsFocusSection);
  const language = useAppStore(state => state.settings.language);
  const animationSpeed = useAppStore(state => state.settings.animationSpeed);
  const disableAllAnimations = useAppStore(state => state.settings.disableAllAnimations);

  if (notificationDrawerOpen || !activeToasts || activeToasts.length === 0) return null;

  const isEn = language === 'en-US';
  const speedClass = getSpeedClass(animationSpeed || 'normal');

  const handleNavigate = (toast: NotificationItem) => {
    if (toast.settingsSection) {
      setSettingsFocusSection(toast.settingsSection);
      navigateToView('settings');
    } else if (toast.musicRoute && !selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      if (typeof window !== 'undefined' && toast.musicRoute.startsWith('#/music-lab')) {
        window.location.hash = toast.musicRoute;
      }
      navigateToView('music-lab');
    } else if (toast.creatorUrl && toast.linkViewId === 'profile-hub') {
      useProfileHubStore.getState().requestProfileOpen(toast.creatorUrl);
      navigateToView('profile-hub');
    } else if (toast.linkViewId) {
      navigateToView(toast.linkViewId, toast.linkAlbumId);
    }
    dismissToast(toast.id);
  };

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed left-3 right-3 sm:left-auto sm:right-4 sm:w-[380px] z-[120] flex flex-col gap-2.5"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 64px)' }}
    >
      {activeToasts.map(toast => (
        <ToastCard
          key={toast.id}
          toast={toast}
          isEn={isEn}
          speedClass={speedClass}
          disableAnimations={disableAllAnimations}
          onDismiss={dismissToast}
          onNavigate={handleNavigate}
        />
      ))}
    </div>
  );
};
