import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  X,
  CheckCircle2,
  AlertTriangle,
  Info,
  AlertCircle,
  FolderOpen,
  ExternalLink,
  Film,
  Clapperboard,
  Image as ImageIcon,
  MessageSquare,
  Pin,
  Music2,
  Headphones,
  FileText,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { backendApi } from '../../services/realApi';
import { resolveApiUrl } from '../../services/apiBase';
import { validatePublicHttpsUrl } from '../../services/communityConfig';
import { openNotificationDeepLink } from '../../services/notificationNavigation';
import { getSpeedClass } from '../../services/motionConfig';
import { translations } from '../../i18n/translations';
import type { NotificationItem } from '../../types';

function buildProxiedThumbUrl(rawUrl?: string | null): string | null {
  const cleaned = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!cleaned) return null;
  if (/^data:image\//i.test(cleaned)) return cleaned;
  if (cleaned.startsWith('/api/proxy-image')) return resolveApiUrl(cleaned);
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.pathname === '/api/proxy-image') {
      const apiBase = resolveApiUrl('/api/proxy-image');
      const expectedOrigin = /^https?:\/\//i.test(apiBase)
        ? new URL(apiBase).origin
        : typeof window !== 'undefined'
          ? window.location.origin
          : '';
      if (expectedOrigin && parsed.origin === expectedOrigin) return cleaned;
    }
  } catch {
    return null;
  }
  return resolveApiUrl('/api/proxy-image?url=' + encodeURIComponent(cleaned));
}

const ProxiedToastAvatar: React.FC<{
  name: string;
  rawUrl?: string | null;
  alt: string;
}> = ({ name, rawUrl, alt }) => {
  const [failed, setFailed] = useState(false);
  const proxiedUrl = buildProxiedThumbUrl(rawUrl);

  useEffect(() => {
    setFailed(false);
  }, [rawUrl]);

  if (!proxiedUrl || failed) {
    const initials = (name || 'C').trim().charAt(0).toUpperCase() || 'C';
    return (
      <span
        role="img"
        aria-label={alt}
        className="w-8 h-8 rounded-full bg-gradient-to-br from-brand-500 to-indigo-600 text-white text-xs font-bold inline-flex items-center justify-center ring-1 ring-white/15 shrink-0"
      >
        {initials}
      </span>
    );
  }

  return (
    <img
      src={proxiedUrl}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-8 h-8 rounded-full object-cover bg-slate-800 ring-1 ring-white/15"
    />
  );
};

function getKindMeta(
  kind: string | undefined,
  t: Record<string, string>,
  isEn: boolean,
): { label: string; classes: string; icon: React.ReactNode } | null {
  switch (kind) {
    case 'video':
      return {
        label: t.kindVideo || (isEn ? 'Video' : 'Vídeo'),
        classes: 'bg-rose-500/20 border-rose-400/35 text-rose-300',
        icon: <Film size={10} aria-hidden="true" />,
      };
    case 'short':
      return {
        label: t.kindShort || 'Short',
        classes: 'bg-rose-500/20 border-rose-400/35 text-rose-300',
        icon: <Clapperboard size={10} aria-hidden="true" />,
      };
    case 'album':
      return {
        label: t.kindAlbum || (isEn ? 'Album' : 'Álbum'),
        classes: 'bg-brand-500/20 border-brand-400/35 text-brand-300',
        icon: <ImageIcon size={10} aria-hidden="true" />,
      };
    case 'photo':
      return {
        label: t.kindPhoto || (isEn ? 'Photo' : 'Foto'),
        classes: 'bg-sky-500/20 border-sky-400/35 text-sky-300',
        icon: <ImageIcon size={10} aria-hidden="true" />,
      };
    case 'gif':
      return {
        label: t.kindGif || 'GIF',
        classes: 'bg-fuchsia-500/20 border-fuchsia-400/35 text-fuchsia-300',
        icon: <Film size={10} aria-hidden="true" />,
      };
    case 'pin':
      return {
        label: t.kindPin || 'Pin',
        classes: 'bg-rose-500/20 border-rose-400/35 text-rose-300',
        icon: <Pin size={10} aria-hidden="true" />,
      };
    case 'forum_thread':
      return {
        label: t.kindForumThread || (isEn ? 'Forum' : 'Fórum'),
        classes: 'bg-amber-500/20 border-amber-400/35 text-amber-300',
        icon: <MessageSquare size={10} aria-hidden="true" />,
      };
    case 'forum_post':
      return {
        label: t.kindForumPost || (isEn ? 'Reply' : 'Resposta'),
        classes: 'bg-amber-500/20 border-amber-400/35 text-amber-300',
        icon: <MessageSquare size={10} aria-hidden="true" />,
      };
    case 'music_release':
      return {
        label: t.kindMusicRelease || (isEn ? 'Music' : 'Música'),
        classes: 'bg-emerald-500/20 border-emerald-400/35 text-emerald-300',
        icon: <Music2 size={10} aria-hidden="true" />,
      };
    case 'podcast_episode':
      return {
        label: t.kindPodcastEpisode || 'Podcast',
        classes: 'bg-violet-500/20 border-violet-400/35 text-violet-300',
        icon: <Headphones size={10} aria-hidden="true" />,
      };
    case 'post':
      return {
        label: t.kindPost || 'Post',
        classes: 'bg-white/10 border-white/15 text-slate-300',
        icon: <FileText size={10} aria-hidden="true" />,
      };
    default:
      return null;
  }
}

function getContextualCta(toast: NotificationItem, t: Record<string, string>, isEn: boolean): string {
  if (toast.actionLabel) return toast.actionLabel;
  switch (toast.contentKind) {
    case 'video':
    case 'short':
      return t.ctaWatch || (isEn ? 'Watch' : 'Assistir');
    case 'album':
    case 'photo':
    case 'gif':
    case 'pin':
      return t.ctaViewAlbum || (isEn ? 'View album' : 'Ver álbum');
    case 'forum_thread':
    case 'forum_post':
      return t.ctaOpenThread || (isEn ? 'Open thread' : 'Abrir tópico');
    case 'post':
      return t.ctaOpenPost || (isEn ? 'View post' : 'Ver post');
    default:
      return t.ctaOpen || (isEn ? 'Open' : 'Abrir');
  }
}

const ToastCard: React.FC<{
  toast: NotificationItem;
  t: Record<string, string>;
  isEn: boolean;
  speedClass: string;
  disableAnimations?: boolean;
  onDismiss: (id: string) => void;
  onNavigate: (toast: NotificationItem) => void;
}> = ({ toast, t, isEn, speedClass, disableAnimations, onDismiss, onNavigate }) => {
  const [hovered, setHovered] = useState(false);
  const [closing, setClosing] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const safeActionUrl = validatePublicHttpsUrl(toast.actionUrl);
  const proxiedThumb = buildProxiedThumbUrl(toast.thumbnailUrl);
  const kindMeta = getKindMeta(toast.contentKind, t, isEn);
  const isRich =
    toast.category === 'creator' ||
    Boolean(toast.creatorName || toast.creatorAvatarUrl || toast.thumbnailUrl || toast.watchUrl || toast.contentKind);
  const ctaLabel = getContextualCta(toast, t, isEn);

  useEffect(() => {
    setThumbFailed(false);
  }, [toast.thumbnailUrl]);

  const durationMs =
    toast.type === 'error'
      ? 7500
      : toast.filePath || toast.linkViewId || toast.watchUrl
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

  const showPrimaryCta = Boolean(
    toast.linkViewId || toast.settingsSection || toast.watchUrl || toast.creatorUrl,
  );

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
        {isRich ? (
          <div className="shrink-0 mt-0.5">
            <ProxiedToastAvatar
              name={toast.creatorName || toast.title}
              rawUrl={toast.creatorAvatarUrl}
              alt={toast.creatorName || toast.title}
            />
          </div>
        ) : (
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
        )}

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              {isRich && (toast.creatorName || kindMeta) && (
                <div className="flex items-center gap-1.5 flex-wrap mb-0.5">
                  {toast.creatorName && (
                    <span className="text-[10.5px] font-semibold text-slate-300 truncate max-w-[140px]">
                      {toast.creatorName}
                    </span>
                  )}
                  {kindMeta && (
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[9px] font-semibold leading-tight shrink-0 ${kindMeta.classes}`}
                    >
                      {kindMeta.icon}
                      <span>{kindMeta.label}</span>
                    </span>
                  )}
                </div>
              )}
              <h4 className="text-xs font-bold text-slate-100 leading-snug line-clamp-2">
                {isRich && toast.itemTitle ? toast.itemTitle : toast.title}
              </h4>
            </div>
            <button
              type="button"
              onClick={triggerClose}
              className="cute-icon-btn p-0.5 -mr-1 -mt-0.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-surface-hover cursor-pointer shrink-0"
              aria-label={isEn ? 'Close notification' : 'Fechar notificação'}
            >
              <X size={14} />
            </button>
          </div>

          {(!isRich || !toast.itemTitle) && toast.message && (
            <p className="text-[11.5px] text-slate-300 mt-1 leading-relaxed break-words line-clamp-2">
              {toast.message}
            </p>
          )}

          {toast.filePath && (
            <div
              className="mt-2 px-2 py-1 rounded-lg bg-surface-elevated border border-border font-mono text-[10px] text-slate-300 truncate"
              title={toast.filePath}
            >
              {toast.filePath}
            </div>
          )}

          {(toast.filePath || showPrimaryCta || safeActionUrl) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {toast.filePath && (
                <button
                  type="button"
                  onClick={handleOpenFolder}
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-[11px] font-semibold leading-tight cursor-pointer"
                >
                  <span className="cute-tilt-hop inline-flex">
                    <FolderOpen size={12} />
                  </span>
                  <span>{isEn ? 'Open folder' : 'Abrir pasta'}</span>
                </button>
              )}
              {showPrimaryCta && (
                <button
                  type="button"
                  onClick={() => onNavigate(toast)}
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-brand-500/20 hover:bg-brand-500/30 border border-brand-400/40 text-brand-200 text-[11px] font-semibold leading-tight cursor-pointer"
                >
                  <span className="cute-nudge-ne inline-flex">
                    <ExternalLink size={12} />
                  </span>
                  <span>{ctaLabel}</span>
                </button>
              )}
              {!showPrimaryCta && safeActionUrl && (
                <a
                  href={safeActionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="cute-press cute-icon-btn inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-brand-500/20 hover:bg-brand-500/30 border border-brand-400/40 text-brand-200 text-[11px] font-semibold leading-tight cursor-pointer"
                >
                  <span className="cute-nudge-ne inline-flex">
                    <ExternalLink size={12} />
                  </span>
                  <span>{ctaLabel}</span>
                </a>
              )}
            </div>
          )}
        </div>

        {proxiedThumb && !thumbFailed && (
          <div className="relative w-[72px] h-[42px] rounded-lg overflow-hidden shrink-0 bg-slate-900 border border-white/10 mt-0.5">
            <img
              src={proxiedThumb}
              alt={toast.itemTitle || toast.title}
              referrerPolicy="no-referrer"
              onError={() => setThumbFailed(true)}
              className="w-full h-full object-cover"
            />
            {toast.qualityBadge && (
              <span className="pointer-events-none absolute bottom-0.5 right-0.5 px-1 py-0.5 rounded bg-black/75 text-[8.5px] font-bold font-mono leading-none text-white">
                {toast.qualityBadge}
              </span>
            )}
          </div>
        )}
      </div>

      {!disableAnimations && !closing && (
        <span
          aria-hidden="true"
          style={{
            ['--toast-duration' as any]: `${durationMs}ms`,
            animationPlayState: hovered ? 'paused' : 'running',
          }}
          className={`pointer-events-none absolute left-1 right-0 bottom-0 h-[2px] opacity-60 cute-toast-progress ${barClasses}`}
        />
      )}
    </div>
  );
};

export const NotificationToastStack: React.FC = () => {
  const activeToasts = useAppStore((state) => state.activeToasts);
  const notificationDrawerOpen = useAppStore((state) => state.notificationDrawerOpen);
  const dismissToast = useAppStore((state) => state.dismissToast);
  const navigateToView = useAppStore((state) => state.navigateToView);
  const setSettingsFocusSection = useAppStore((state) => state.setSettingsFocusSection);
  const language = useAppStore((state) => state.settings.language);
  const animationSpeed = useAppStore((state) => state.settings.animationSpeed);
  const disableAllAnimations = useAppStore((state) => state.settings.disableAllAnimations);

  if (notificationDrawerOpen || !activeToasts || activeToasts.length === 0) return null;

  const isEn = language === 'en-US';
  const t = (translations[language]?.notifications || translations['en-US'].notifications) as Record<string, string>;
  const speedClass = getSpeedClass(animationSpeed || 'normal');

  const handleNavigate = (toast: NotificationItem) => {
    const safeModeEnabled = useContentSafetyStore.getState().enabled;
    if (safeModeEnabled && toast.isNsfw) {
      dismissToast(toast.id);
      return;
    }
    if (toast.settingsSection) {
      setSettingsFocusSection(toast.settingsSection);
      navigateToView('settings');
    } else if (toast.musicRoute && !selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) {
      if (typeof window !== 'undefined' && toast.musicRoute.startsWith('#/music-lab')) {
        window.location.hash = toast.musicRoute;
      }
      navigateToView('music-lab');
    } else if (toast.category === 'creator' || toast.watchUrl || toast.creatorUrl) {
      openNotificationDeepLink(toast);
    } else if (toast.linkViewId) {
      navigateToView(toast.linkViewId, toast.linkAlbumId);
    }
    dismissToast(toast.id);
  };

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed left-3 right-3 sm:left-auto sm:right-4 sm:w-[400px] z-[120] flex flex-col gap-2.5"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 64px)' }}
    >
      {activeToasts.map((toast) => (
        <ToastCard
          key={toast.id}
          toast={toast}
          t={t}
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
