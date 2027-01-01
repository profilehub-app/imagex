import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  CheckCheck,
  Trash2,
  Bell,
  BellOff,
  AlertTriangle,
  Info,
  CheckCircle2,
  AlertCircle,
  FolderOpen,
  ExternalLink,
  Eraser,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  UserRound,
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
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { NotificationMusicCard } from '../music/player/NotificationMusicCard';
import { NotificationActivitySection } from './NotificationActivitySection';
import { useBackgroundActivities } from '../../hooks/useBackgroundActivities';
import { useProfileTimelineStore } from '../../store/useProfileTimelineStore';
import { isNotificationVisibleInSafeMode } from '../../services/safeModeRuntime';
import { registerOverlayBack } from '../../services/overlayBackStack';
import { validatePublicHttpsUrl } from '../../services/communityConfig';
import { resolveApiUrl } from '../../services/apiBase';
import { backendApi } from '../../services/realApi';
import { notificationsApi } from '../../services/notificationsApi';
import {
  openNotificationCreatorProfile,
  openNotificationDeepLink,
} from '../../services/notificationNavigation';
import { translations } from '../../i18n/translations';
import { formatMediaPublishDate, parseSafeCalendarDate } from '../../utils/formatMediaPublishDate';
import type { Album, AppSettings, NotificationCategory, NotificationItem, ViewId } from '../../types';
import {
  getDrawerAnimationClass,
  getSpeedClass,
  getDistanceClass,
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
  onMarkRead?: (id: string, isRead?: boolean) => void;
  onClearRead?: () => void;
  onClearAll?: () => void;
  onNavigate: (viewId: ViewId, albumId?: string) => void;
  onRevealPath?: (path: string) => void;
  onOpenSettingsSection?: (section: string) => void;
  onOpenCreatorUrl?: (url: string) => void;
  onDismissNotification?: (id: string) => void;
}

type DrawerCategoryFilter = 'all' | 'unread' | 'creator' | 'forum' | 'music' | 'downloads';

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

function isForumNotification(notif: NotificationItem): boolean {
  if (notif.contentKind === 'forum_thread' || notif.contentKind === 'forum_post') return true;
  if (notif.sourceId && /forum|simpcity|f95|xenforo|vbulletin/i.test(notif.sourceId)) return true;
  const url = `${notif.creatorUrl || ''} ${notif.watchUrl || ''}`;
  return /\/threads\/|\/forums?\/|showthread\.php/i.test(url);
}

function isRichCreatorNotification(notif: NotificationItem): boolean {
  return (
    notif.category === 'creator' ||
    Boolean(notif.creatorName || notif.creatorUrl || notif.watchUrl || notif.thumbnailUrl || notif.contentKind)
  );
}

function getCategoryLabel(
  category: NotificationCategory | undefined,
  t: Record<string, string>,
  isEn: boolean,
): string | null {
  if (!category || category === 'local') return null;
  if (category === 'creator') return t.categoryCreator || 'Timeline';
  if (category === 'announcement') return t.categoryAnnouncement || (isEn ? 'Notice' : 'Aviso');
  if (category === 'update') return t.categoryUpdate || (isEn ? 'Update' : 'Atualização');
  if (category === 'music') return t.categoryMusic || (isEn ? 'Music' : 'Música');
  return null;
}

interface ContentKindMeta {
  label: string;
  classes: string;
  icon: React.ReactNode;
}

function getContentKindMeta(
  kind: string | undefined,
  t: Record<string, string>,
  isEn: boolean,
): ContentKindMeta | null {
  switch (kind) {
    case 'video':
      return {
        label: t.kindVideo || (isEn ? 'Video' : 'Vídeo'),
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Film size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'short':
      return {
        label: t.kindShort || 'Short',
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Clapperboard size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'album':
      return {
        label: t.kindAlbum || (isEn ? 'Album' : 'Álbum'),
        classes: 'bg-brand-500/15 border-brand-500/35 text-brand-400',
        icon: <ImageIcon size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'photo':
      return {
        label: t.kindPhoto || (isEn ? 'Photo' : 'Foto'),
        classes: 'bg-sky-500/15 border-sky-500/35 text-sky-400',
        icon: <ImageIcon size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'gif':
      return {
        label: t.kindGif || 'GIF',
        classes: 'bg-fuchsia-500/15 border-fuchsia-500/35 text-fuchsia-400',
        icon: <Film size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'pin':
      return {
        label: t.kindPin || 'Pin',
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Pin size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'forum_thread':
      return {
        label: t.kindForumThread || (isEn ? 'Forum' : 'Fórum'),
        classes: 'bg-amber-500/15 border-amber-500/35 text-amber-400',
        icon: <MessageSquare size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'forum_post':
      return {
        label: t.kindForumPost || (isEn ? 'Reply' : 'Resposta'),
        classes: 'bg-amber-500/15 border-amber-500/35 text-amber-400',
        icon: <MessageSquare size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'music_release':
      return {
        label: t.kindMusicRelease || (isEn ? 'Music' : 'Música'),
        classes: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400',
        icon: <Music2 size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'podcast_episode':
      return {
        label: t.kindPodcastEpisode || 'Podcast',
        classes: 'bg-violet-500/15 border-violet-500/35 text-violet-400',
        icon: <Headphones size={10} className="shrink-0" aria-hidden="true" />,
      };
    case 'post':
      return {
        label: t.kindPost || 'Post',
        classes: 'bg-surface border-border text-[var(--text-secondary)]',
        icon: <FileText size={10} className="shrink-0" aria-hidden="true" />,
      };
    default:
      return null;
  }
}

function formatRelativeTime(
  isoDate: string | undefined,
  fallback: string,
  t: Record<string, string>,
  isEn: boolean,
): string {
  if (!isoDate) return fallback;
  const ms = Date.parse(isoDate);
  if (!Number.isFinite(ms)) return fallback;
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 60 && diffSec >= -30) {
    return t.relativeJustNow || (isEn ? 'just now' : 'agora');
  }
  const absMin = Math.floor(Math.max(1, Math.abs(diffSec)) / 60);
  if (diffSec >= 0) {
    if (absMin < 60) {
      return (t.relativeMinutesAgo || (isEn ? '{count}m ago' : 'há {count} min')).replace(
        '{count}',
        String(absMin),
      );
    }
    const hrs = Math.floor(absMin / 60);
    if (hrs < 24) {
      return (t.relativeHoursAgo || (isEn ? '{count}h ago' : 'há {count} h')).replace(
        '{count}',
        String(hrs),
      );
    }
    const days = Math.floor(hrs / 24);
    if (days < 30) {
      return (t.relativeDaysAgo || (isEn ? '{count}d ago' : 'há {count} d')).replace(
        '{count}',
        String(days),
      );
    }
  }
  return fallback;
}

const DAY_ONLY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIDNIGHT_UTC_ISO_RE = /T00:00:00(?:\.0+)?(?:Z|\+00:00)$/i;

function isDayOnlyTimestamp(
  isoDate: string | undefined,
  precision?: string,
  isCreator?: boolean,
): boolean {
  if (!isoDate) return false;
  if (precision === 'day') return true;
  const trimmed = isoDate.trim();
  if (DAY_ONLY_DATE_RE.test(trimmed)) return true;
  if (!precision && isCreator && MIDNIGHT_UTC_ISO_RE.test(trimmed)) return true;
  return false;
}

function formatNotificationTime(
  notif: NotificationItem,
  language: AppSettings['language'],
  t: Record<string, string>,
  isEn: boolean,
): string {
  const isCreator = notif.category === 'creator';
  if (notif.publishedAt) {
    if (!isDayOnlyTimestamp(notif.publishedAt, notif.publishedAtPrecision, isCreator)) {
      return formatRelativeTime(notif.publishedAt, notif.timestamp, t, isEn);
    }
    const datePart = notif.publishedAt.trim().slice(0, 10);
    const cal = parseSafeCalendarDate(datePart);
    if (cal) {
      const now = new Date();
      const dayDiff = Math.floor(
        (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
          Date.UTC(cal.getFullYear(), cal.getMonth(), cal.getDate())) /
          86_400_000,
      );
      if (dayDiff >= 2) {
        const formatted = formatMediaPublishDate(datePart, language);
        if (formatted?.relative || formatted?.short) {
          return formatted.relative || formatted.short;
        }
      }
    }
  }
  return formatRelativeTime(notif.createdAt, notif.timestamp, t, isEn);
}

const ProxiedAvatar: React.FC<{
  name: string;
  rawUrl?: string | null;
  alt: string;
  className: string;
  fallbackClassName: string;
}> = ({ name, rawUrl, alt, className, fallbackClassName }) => {
  const [failed, setFailed] = useState(false);
  const proxiedUrl = buildProxiedThumbUrl(rawUrl);

  useEffect(() => {
    setFailed(false);
  }, [rawUrl]);

  if (!proxiedUrl || failed) {
    const initials = (name || 'C').trim().charAt(0).toUpperCase() || 'C';
    return (
      <span role="img" aria-label={alt} className={fallbackClassName}>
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
      className={className}
    />
  );
};

const ProxiedThumbnail: React.FC<{
  rawUrl?: string | null;
  alt: string;
  className: string;
  overlayPill?: string | null;
  wrapperClassName?: string;
}> = ({ rawUrl, alt, className, overlayPill, wrapperClassName }) => {
  const [failed, setFailed] = useState(false);
  const proxiedUrl = buildProxiedThumbUrl(rawUrl);

  useEffect(() => {
    setFailed(false);
  }, [rawUrl]);

  if (!proxiedUrl || failed) return null;

  return (
    <div className={wrapperClassName || 'relative w-[76px] h-[44px] rounded-lg overflow-hidden shrink-0 bg-surface border border-border'}>
      <img
        src={proxiedUrl}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={className}
      />
      {overlayPill && (
        <span className="pointer-events-none absolute bottom-0.5 right-0.5 px-1 py-0.5 rounded bg-black/75 text-[9px] font-bold font-mono leading-none text-white tabular-nums">
          {overlayPill}
        </span>
      )}
    </div>
  );
};

export const NotificationDrawerPanel: React.FC<NotificationDrawerPanelProps> = ({
  open,
  safeModeEnabled,
  musicSafeModeLocked,
  notifications,
  albums,
  settings,
  onClose,
  onMarkAllRead,
  onMarkRead,
  onClearRead,
  onClearAll,
  onNavigate,
  onRevealPath = (path) => {
    void backendApi.revealInFolder(path);
  },
  onOpenSettingsSection,
  onOpenCreatorUrl,
  onDismissNotification,
}) => {
  const t = (translations[settings.language]?.notifications || translations['en-US'].notifications) as Record<string, string>;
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
  const [expandedDigests, setExpandedDigests] = useState<Record<string, boolean>>({});
  const [mutedMap, setMutedMap] = useState<Record<string, boolean>>({});
  const [muteBusyUrl, setMuteBusyUrl] = useState<string | null>(null);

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
    if (activeFilter === 'unread') return visibleNotifications.filter((n) => !n.isRead);
    if (activeFilter === 'creator') return visibleNotifications.filter((n) => n.category === 'creator');
    if (activeFilter === 'forum') return visibleNotifications.filter((n) => isForumNotification(n));
    if (activeFilter === 'music') return visibleNotifications.filter((n) => n.category === 'music');
    return visibleNotifications.filter((n) => !n.category || n.category === 'local');
  }, [visibleNotifications, activeFilter]);

  const filterPills = useMemo(() => {
    const pills: Array<{ id: DrawerCategoryFilter; label: string }> = [
      { id: 'all', label: t.filterAll || (isEn ? 'All' : 'Todas') },
      { id: 'unread', label: t.filterUnread || (isEn ? 'Unread' : 'Não lidas') },
      { id: 'creator', label: t.filterCreators || (isEn ? 'Creators' : 'Criadores') },
      { id: 'forum', label: t.filterForums || (isEn ? 'Forums' : 'Fóruns') },
    ];
    if (!effectiveMusicLocked) {
      pills.push({ id: 'music', label: t.filterMusic || (isEn ? 'Music' : 'Música') });
    }
    pills.push({ id: 'downloads', label: t.filterDownloads || 'Downloads' });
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
  const hasReadNotifications = visibleNotifications.some((n) => n.isRead);
  const clearAllLabel = t.clearAll || (isEn ? 'Clear all' : 'Limpar tudo');
  const clearReadLabel = t.clearRead || (isEn ? 'Clear read' : 'Limpar lidas');
  const watchedLabel = t.watchedShortcut || (isEn ? 'Watched' : 'Monitorados');
  const dismissLabel = t.dismiss || (isEn ? 'Dismiss' : 'Dispensar');

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    const unregisterBack = registerOverlayBack(onClose);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      unregisterBack();
    };
  }, [open, onClose]);

  if (!open) return null;

  const handleToggleMute = async (e: React.MouseEvent, creatorUrl: string) => {
    e.stopPropagation();
    if (!creatorUrl || muteBusyUrl === creatorUrl) return;
    const nextMuted = !mutedMap[creatorUrl];
    setMuteBusyUrl(creatorUrl);
    try {
      await notificationsApi.toggleCreatorMuted(creatorUrl, nextMuted);
      setMutedMap((prev) => ({ ...prev, [creatorUrl]: nextMuted }));
    } catch {
      // Keep UI honest if backend call fails
    } finally {
      setMuteBusyUrl(null);
    }
  };

  const handleOpenCard = (notif: NotificationItem) => {
    if (safeModeEnabled && notif.isNsfw) return;
    if (!notif.isRead) {
      onMarkRead?.(notif.id, true);
    }
    if (notif.settingsSection) {
      onOpenSettingsSection?.(notif.settingsSection);
      onNavigate('settings');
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
    if (notif.category === 'creator' || notif.watchUrl || notif.creatorUrl) {
      if (notif.watchUrl || notif.contentKind) {
        openNotificationDeepLink(notif);
        onClose();
        return;
      }
      if (notif.creatorUrl) {
        if (onOpenCreatorUrl) {
          onOpenCreatorUrl(notif.creatorUrl);
          onNavigate('timeline-preview');
        } else {
          openNotificationCreatorProfile(notif);
        }
        onClose();
        return;
      }
    }
    if (notif.linkViewId) {
      onNavigate(notif.linkViewId, notif.linkAlbumId);
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      {/* Drawer Content */}
      <div
        className={`relative w-full max-w-sm h-full bg-surface border-l border-border shadow-2xl flex flex-col z-10 pt-[var(--safe-top-compact,env(safe-area-inset-top,0px))] pb-[env(safe-area-inset-bottom,0px)] pr-[env(safe-area-inset-right,0px)] ${getDrawerAnimationClass(settings.drawerAnimation || 'slide', settings.disableAllAnimations)} ${getSpeedClass(settings.animationSpeed || 'normal')} ${getDistanceClass(settings.animationDistance || 'normal')}`}
      >
        <div className="px-3.5 h-12 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bell size={17} className="text-brand-400 shrink-0" />
            <h3 className="font-bold text-sm text-[var(--text-primary)] truncate">{t.centerTitle}</h3>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              data-testid="notification-drawer-watched-shortcut"
              onClick={() => {
                onOpenSettingsSection?.('notifications');
                onNavigate('settings');
                onClose();
              }}
              className="w-9 h-9 rounded-lg border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated text-xs inline-flex items-center justify-center transition-colors cursor-pointer"
              title={watchedLabel}
              aria-label={watchedLabel}
            >
              <SlidersHorizontal size={15} />
            </button>
            <button
              type="button"
              onClick={onMarkAllRead}
              disabled={!hasUnreadNotifications}
              className="w-9 h-9 rounded-lg border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated text-xs inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[var(--text-secondary)]"
              title={t.markAllRead}
              aria-label={t.markAllRead}
            >
              <CheckCheck size={16} />
            </button>
            {onClearRead && (
              <button
                type="button"
                onClick={onClearRead}
                disabled={!hasReadNotifications}
                data-testid="notification-drawer-clear-read"
                className="w-9 h-9 rounded-lg border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated text-xs inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-[var(--text-secondary)]"
                title={clearReadLabel}
                aria-label={clearReadLabel}
              >
                <Eraser size={15} />
              </button>
            )}
            {onClearAll && (
              <button
                type="button"
                onClick={onClearAll}
                disabled={visibleNotifications.length === 0}
                data-testid="notification-drawer-clear-all"
                className="w-9 h-9 rounded-lg border border-transparent text-[var(--text-secondary)] hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/30 text-xs inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:border-transparent disabled:hover:text-[var(--text-secondary)]"
                title={clearAllLabel}
                aria-label={clearAllLabel}
              >
                <Trash2 size={15} />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={isEn ? 'Close' : 'Fechar'}
              className="w-9 h-9 rounded-lg border border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface-elevated inline-flex items-center justify-center transition-colors cursor-pointer"
            >
              <X size={17} />
            </button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={t.centerTitle}
          className="px-3.5 py-2 border-b border-border flex items-center gap-1.5 overflow-x-auto shrink-0 no-scrollbar"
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

        <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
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
              <div className="text-center py-12 text-[var(--text-muted)] text-xs">
                {activeFilter === 'all'
                  ? t.noNotifications
                  : t.noFilteredNotifications || t.noNotifications}
              </div>
            )
          ) : (
            filteredNotifications.map((notif) => {
              const categoryLabel = getCategoryLabel(notif.category, t, isEn);
              const kindMeta = getContentKindMeta(notif.contentKind, t, isEn);
              const safeActionUrl = validatePublicHttpsUrl(notif.actionUrl);
              const isRich = isRichCreatorNotification(notif);
              const isInteractive = Boolean(
                notif.settingsSection ||
                  notif.watchUrl ||
                  notif.creatorUrl ||
                  (notif.musicRoute && !effectiveMusicLocked) ||
                  notif.linkViewId,
              );
              const relTime = formatNotificationTime(notif, settings.language, t, isEn);
              const groupedItems = Array.isArray(notif.groupedItems) ? notif.groupedItems : [];
              const hasDigest = groupedItems.length > 1;
              const isExpanded = Boolean(expandedDigests[notif.id]);
              const creatorLabel = notif.creatorName || notif.title;
              const headline = hasDigest
                ? notif.message || notif.title
                : notif.creatorName && notif.itemTitle
                  ? notif.itemTitle
                  : notif.title;
              const showSecondaryMessage = !hasDigest && Boolean(notif.message) && notif.message !== headline && !notif.creatorName;
              const thumbOverlay =
                notif.qualityBadge ||
                (notif.itemCount && notif.itemCount > 1
                  ? `+${notif.itemCount - 1}`
                  : notif.mediaCount && notif.mediaCount > 1
                    ? String(notif.mediaCount)
                    : null);
              const isMuted = Boolean(notif.creatorUrl && mutedMap[notif.creatorUrl]);

              if (isRich) {
                return (
                  <article
                    key={notif.id}
                    data-testid={`notification-card-${notif.id}`}
                    onClick={isInteractive ? () => handleOpenCard(notif) : undefined}
                    className={`p-3 rounded-xl border transition-all ${isInteractive ? 'cursor-pointer hover:border-brand-500/40' : ''} ${
                      notif.isRead
                        ? 'bg-surface-elevated/40 border-border text-[var(--text-secondary)]'
                        : 'bg-surface-elevated border-brand-500/35 text-[var(--text-primary)] shadow-sm'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <div className="shrink-0 mt-0.5">
                        <ProxiedAvatar
                          name={creatorLabel}
                          rawUrl={notif.creatorAvatarUrl}
                          alt={creatorLabel}
                          className="w-9 h-9 rounded-full object-cover bg-surface ring-1 ring-border"
                          fallbackClassName="w-9 h-9 rounded-full bg-gradient-to-br from-brand-500 to-indigo-600 text-white text-xs font-bold inline-flex items-center justify-center ring-1 ring-border shrink-0"
                        />
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[11px] font-semibold text-[var(--text-secondary)] truncate max-w-[140px]">
                            {creatorLabel}
                          </span>
                          {kindMeta ? (
                            <span
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[9.5px] font-semibold leading-tight shrink-0 ${kindMeta.classes}`}
                            >
                              {kindMeta.icon}
                              <span>{kindMeta.label}</span>
                            </span>
                          ) : categoryLabel ? (
                            <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-surface border border-border text-[9.5px] font-semibold uppercase tracking-wide text-brand-400">
                              {categoryLabel}
                            </span>
                          ) : null}
                          {notif.silent && (
                            <BellOff
                              size={11}
                              className="text-[var(--text-muted)] shrink-0"
                              aria-label={t.silentLabel || (isEn ? 'Silent' : 'Silenciosa')}
                            />
                          )}
                        </div>

                        <h4 className="text-xs font-bold leading-snug text-[var(--text-primary)] line-clamp-2 mt-1">
                          {headline}
                        </h4>

                        {showSecondaryMessage && (
                          <p className="text-[11px] text-[var(--text-secondary)] mt-0.5 line-clamp-2 leading-relaxed">
                            {notif.message}
                          </p>
                        )}

                        <div className="mt-1.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                          <span className="font-mono leading-tight tabular-nums">{relTime}</span>
                          {!notif.isRead && (
                            <span
                              aria-label={t.unreadDotLabel || (isEn ? 'Unread' : 'Não lida')}
                              className="w-2 h-2 rounded-full bg-brand-400 shrink-0"
                            />
                          )}
                        </div>
                      </div>

                      <ProxiedThumbnail
                        rawUrl={notif.thumbnailUrl}
                        alt={headline}
                        overlayPill={thumbOverlay}
                        className="w-full h-full object-cover"
                        wrapperClassName="relative w-[76px] h-[44px] rounded-lg overflow-hidden shrink-0 bg-surface border border-border mt-0.5"
                      />
                    </div>

                    {hasDigest && (
                      <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          data-testid={`digest-toggle-${notif.id}`}
                          onClick={() =>
                            setExpandedDigests((prev) => ({ ...prev, [notif.id]: !prev[notif.id] }))
                          }
                          className="inline-flex items-center gap-1.5 h-7 px-2 rounded-lg border border-transparent bg-surface/70 hover:bg-surface text-[11px] font-semibold text-brand-400 transition-colors cursor-pointer"
                        >
                          {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                          <span>
                            {isExpanded
                              ? t.hideExtraItems || (isEn ? 'Collapse items' : 'Recolher itens')
                              : (
                                  t.showAllItems ||
                                  (isEn ? 'Show all {count} items' : 'Ver todos os {count} itens')
                                ).replace('{count}', String(groupedItems.length))}
                          </span>
                        </button>

                        {isExpanded && (
                          <div className="mt-1.5 space-y-1 pl-1">
                            {groupedItems.map((gi) => {
                              const giKind = getContentKindMeta(gi.kind || notif.contentKind, t, isEn);
                              const giTime = isDayOnlyTimestamp(gi.publishedAt, gi.publishedAtPrecision, true)
                                ? (() => {
                                    const formatted = formatMediaPublishDate(
                                      gi.publishedAt!.trim().slice(0, 10),
                                      settings.language,
                                    );
                                    return formatted?.relative || formatted?.short || '';
                                  })()
                                : formatRelativeTime(gi.publishedAt, '', t, isEn);
                              return (
                                <button
                                  key={gi.id}
                                  type="button"
                                  data-testid={`digest-item-${gi.id}`}
                                  onClick={() => {
                                    if (!notif.isRead) onMarkRead?.(notif.id, true);
                                    openNotificationDeepLink(notif, gi);
                                    onClose();
                                  }}
                                  className="w-full flex items-center gap-2 p-1.5 rounded-lg bg-surface/60 hover:bg-surface border border-border/70 text-left transition-colors cursor-pointer"
                                >
                                  <ProxiedThumbnail
                                    rawUrl={gi.thumbnailUrl}
                                    alt={gi.title}
                                    className="w-full h-full object-cover"
                                    wrapperClassName="relative w-12 h-7 rounded overflow-hidden shrink-0 bg-surface border border-border/60"
                                  />
                                  <div className="flex-1 min-w-0">
                                    <p className="text-[11px] font-semibold text-[var(--text-primary)] line-clamp-1">
                                      {gi.title}
                                    </p>
                                    <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                                      {giKind && <span>{giKind.label}</span>}
                                      {giTime && <span className="font-mono tabular-nums">{giTime}</span>}
                                    </div>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Quick actions row */}
                    <div
                      className="mt-2 pt-2 border-t border-border/60 flex items-center justify-between gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex items-center gap-1 min-w-0">
                        {notif.creatorUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              if (!notif.isRead) onMarkRead?.(notif.id, true);
                              openNotificationCreatorProfile(notif);
                              onClose();
                            }}
                            className={`inline-flex items-center justify-center gap-1 h-7 px-2 rounded-lg border border-transparent text-[10.5px] font-semibold leading-tight text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-surface transition-colors cursor-pointer ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
                          >
                            <UserRound size={11} className="shrink-0" />
                            <span>{t.viewProfile || (isEn ? 'View profile' : 'Ver perfil')}</span>
                          </button>
                        )}
                        {notif.creatorUrl && (
                          <button
                            type="button"
                            disabled={muteBusyUrl === notif.creatorUrl}
                            onClick={(e) => void handleToggleMute(e, notif.creatorUrl!)}
                            className={`inline-flex items-center justify-center gap-1 h-7 px-2 rounded-lg border text-[10.5px] font-semibold leading-tight transition-colors cursor-pointer disabled:opacity-50 ${
                              isMuted
                                ? 'bg-amber-500/15 border-amber-500/35 text-amber-400'
                                : 'border-transparent text-[var(--text-secondary)] hover:text-amber-400 hover:bg-surface'
                            } ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
                          >
                            {isMuted ? <Bell size={11} className="shrink-0" /> : <BellOff size={11} className="shrink-0" />}
                            <span>
                              {isMuted
                                ? t.unmuteCreator || (isEn ? 'Unmute' : 'Reativar')
                                : t.muteCreator || (isEn ? 'Mute' : 'Silenciar')}
                            </span>
                          </button>
                        )}
                      </div>
                      {onDismissNotification && (
                        <button
                          type="button"
                          data-testid={`dismiss-notification-${notif.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDismissNotification(notif.id);
                          }}
                          className={`w-7 h-7 rounded-lg border border-transparent inline-flex items-center justify-center text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/30 transition-colors cursor-pointer shrink-0 ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
                          title={dismissLabel}
                          aria-label={dismissLabel}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </article>
                );
              }

              return (
                <div
                  key={notif.id}
                  onClick={isInteractive ? () => handleOpenCard(notif) : undefined}
                  className={`p-3 rounded-xl border transition-all ${isInteractive ? 'cursor-pointer' : ''} ${
                    notif.isRead
                      ? 'bg-surface-elevated/40 border-border text-[var(--text-secondary)]'
                      : 'bg-surface-elevated border-brand-500/30 text-[var(--text-primary)] shadow-sm'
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
                          <h4 className="text-xs font-semibold text-[var(--text-primary)] truncate">{notif.title}</h4>
                          {categoryLabel && (
                            <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-surface border border-border text-[9px] font-semibold uppercase tracking-wide text-brand-400">
                              {categoryLabel}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="text-[10px] font-mono leading-tight tabular-nums text-[var(--text-muted)]">
                            {notif.timestamp}
                          </span>
                          {onDismissNotification && (
                            <button
                              type="button"
                              data-testid={`dismiss-notification-${notif.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onDismissNotification(notif.id);
                              }}
                              className={`w-7 h-7 -mr-1 rounded-lg border border-transparent inline-flex items-center justify-center text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/15 hover:border-rose-500/30 transition-colors cursor-pointer shrink-0 ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
                              title={dismissLabel}
                              aria-label={dismissLabel}
                            >
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-[var(--text-secondary)] mt-1 leading-relaxed">{notif.message}</p>
                      {safeActionUrl && (
                        <div className="mt-2">
                          <a
                            href={safeActionUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand-500/15 hover:bg-brand-500/25 border border-brand-500/30 text-brand-300 text-[10.5px] font-semibold transition-colors ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`.trim()}
                          >
                            <ExternalLink size={11} />
                            <span>{notif.actionLabel || t.openLink || (isEn ? 'Open link' : 'Abrir link')}</span>
                          </a>
                        </div>
                      )}
                      {notif.filePath && (
                        <div className="mt-2 space-y-1.5">
                          <div
                            className="px-2 py-1 rounded-lg bg-surface-elevated border border-border font-mono text-[10px] text-[var(--text-secondary)] truncate"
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
                            <span>{isEn ? 'Open folder' : 'Abrir pasta'}</span>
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
    markNotificationRead,
    clearReadNotifications,
    dismissServerNotification,
    clearAllNotifications,
    syncServerNotifications,
    setSettingsFocusSection,
    navigateToView,
    settings,
  } = useAppStore();

  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const safetyHydrated = useContentSafetyStore((s) => s.hydrated);
  const musicSafeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  useEffect(() => {
    if (!notificationDrawerOpen || !safetyHydrated) return;
    void syncServerNotifications();
  }, [notificationDrawerOpen, safetyHydrated, syncServerNotifications]);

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
      onMarkRead={(id, isRead) => void markNotificationRead(id, isRead)}
      onClearRead={() => void clearReadNotifications()}
      onClearAll={() => void clearAllNotifications()}
      onNavigate={navigateToView}
      onOpenSettingsSection={(section) => setSettingsFocusSection(section)}
      onOpenCreatorUrl={(url) => useProfileTimelineStore.getState().setPendingCreatorProfileUrl(url)}
      onDismissNotification={(id) => void dismissServerNotification(id)}
    />
  );
};
