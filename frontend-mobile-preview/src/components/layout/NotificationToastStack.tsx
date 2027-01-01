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
  EyeOff,
  Bell,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { backendApi } from '../../services/realApi';
import { resolveApiUrl } from '../../services/apiBase';
import { validatePublicHttpsUrl } from '../../services/communityConfig';
import { openNotificationDeepLink } from '../../services/notificationNavigation';
import { getSpeedClass } from '../../services/motionConfig';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  getEdgeBackGuardPx,
  isGlobalMotionDisabled,
  rubberBand,
  shouldYieldToNestedGesture,
} from '../../services/motionGestures';
import { triggerHaptic } from '../../services/haptics';
import {
  NOTIFICATION_ARRIVAL_EVENT,
  hasVisibleNotificationBell,
  type NotificationArrivalDetail,
  type NotificationArrivalTone,
} from '../../services/notificationArrival';
import {
  buildDiscreetToastPresentation,
  shouldRedactOverlayNotification,
} from '../../services/notificationPrivacy';
import { translations } from '../../i18n/translations';
import type {
  Album,
  InAppNotificationOverlayMode,
  InAppNotificationPrivacyScope,
  Language,
  NotificationItem,
} from '../../types';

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
        className="w-8 h-8 rounded-full text-xs font-bold inline-flex items-center justify-center shrink-0"
        style={{
          background: 'linear-gradient(135deg, var(--toast-accent), color-mix(in srgb, var(--toast-accent) 65%, #1e1b4b))',
          color: '#ffffff',
          boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--toast-fg) 14%, transparent)',
        }}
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
      className="w-8 h-8 rounded-full object-cover shrink-0"
      style={{
        backgroundColor: 'var(--toast-media-bg)',
        boxShadow: 'inset 0 0 0 1px var(--toast-media-border)',
      }}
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
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Film size={10} aria-hidden="true" />,
      };
    case 'short':
      return {
        label: t.kindShort || 'Short',
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Clapperboard size={10} aria-hidden="true" />,
      };
    case 'album':
      return {
        label: t.kindAlbum || (isEn ? 'Album' : 'Álbum'),
        classes: 'border text-[var(--toast-accent-text)]',
        icon: <ImageIcon size={10} aria-hidden="true" />,
      };
    case 'photo':
      return {
        label: t.kindPhoto || (isEn ? 'Photo' : 'Foto'),
        classes: 'bg-sky-500/15 border-sky-500/35 text-sky-400',
        icon: <ImageIcon size={10} aria-hidden="true" />,
      };
    case 'gif':
      return {
        label: t.kindGif || 'GIF',
        classes: 'bg-fuchsia-500/15 border-fuchsia-500/35 text-fuchsia-400',
        icon: <Film size={10} aria-hidden="true" />,
      };
    case 'pin':
      return {
        label: t.kindPin || 'Pin',
        classes: 'bg-rose-500/15 border-rose-500/35 text-rose-400',
        icon: <Pin size={10} aria-hidden="true" />,
      };
    case 'forum_thread':
      return {
        label: t.kindForumThread || (isEn ? 'Forum' : 'Fórum'),
        classes: 'bg-amber-500/15 border-amber-500/35 text-amber-400',
        icon: <MessageSquare size={10} aria-hidden="true" />,
      };
    case 'forum_post':
      return {
        label: t.kindForumPost || (isEn ? 'Reply' : 'Resposta'),
        classes: 'bg-amber-500/15 border-amber-500/35 text-amber-400',
        icon: <MessageSquare size={10} aria-hidden="true" />,
      };
    case 'music_release':
      return {
        label: t.kindMusicRelease || (isEn ? 'Music' : 'Música'),
        classes: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400',
        icon: <Music2 size={10} aria-hidden="true" />,
      };
    case 'podcast_episode':
      return {
        label: t.kindPodcastEpisode || 'Podcast',
        classes: 'bg-violet-500/15 border-violet-500/35 text-violet-400',
        icon: <Headphones size={10} aria-hidden="true" />,
      };
    case 'post':
      return {
        label: t.kindPost || 'Post',
        classes: 'border text-[var(--toast-fg-muted)]',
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

function getToastDurationMs(toast: NotificationItem, redacted: boolean): number {
  if (redacted) return 5000; // Fixed duration prevents timing leaks about content/severity
  if (toast.type === 'error') return 7500;
  if (toast.filePath || toast.linkViewId || toast.watchUrl) return 7000;
  if (toast.type === 'info') return 4200;
  return 5500;
}

const DISCREET_DISMISS_MS = 200;

interface ToastCardProps {
  toast: NotificationItem;
  redacted: boolean;
  isPreview?: boolean;
  t: Record<string, string>;
  language: 'pt-BR' | 'en-US';
  isEn: boolean;
  speedClass: string;
  disableAnimations?: boolean;
  onDismiss: (id: string) => void;
  onNavigate: (toast: NotificationItem) => void;
  onOpenDrawer: () => void;
}

const ToastCard: React.FC<ToastCardProps> = ({
  toast,
  redacted,
  isPreview = false,
  t,
  language,
  isEn,
  speedClass,
  disableAnimations,
  onDismiss,
  onNavigate,
  onOpenDrawer,
}) => {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [closing, setClosing] = useState(false);
  const [swipeClosing, setSwipeClosing] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const autoTimerRef = useRef<number | null>(null);
  const remainingMsRef = useRef<number>(
    redacted
      ? 5000
      : typeof toast.expiresAt === 'number' && Number.isFinite(toast.expiresAt)
        ? Math.max(800, toast.expiresAt - Date.now())
        : getToastDurationMs(toast, false),
  );
  const timerStartedAtRef = useRef<number>(0);

  // Horizontal right-only swipe-to-dismiss state (compatible with touch-action: pan-y)
  const pointerIdRef = useRef<number | null>(null);
  const startXRef = useRef<number>(0);
  const startYRef = useRef<number>(0);
  const lockedAxisRef = useRef<'x' | 'y' | null>(null);
  const offsetXRef = useRef<number>(0);
  const movedPxRef = useRef<number>(0);
  const crossedThresholdRef = useRef<boolean>(false);
  const suppressClickRef = useRef<boolean>(false);
  const trackerRef = useRef<VelocityTracker>(new VelocityTracker());
  const springRef = useRef<SpringController | null>(null);

  const effectiveDurationMs = getToastDurationMs(toast, redacted);

  useEffect(() => {
    setThumbFailed(false);
  }, [toast.thumbnailUrl]);

  // Keep remaining time aligned with absolute expiresAt when switching full <-> discreet
  useEffect(() => {
    if (typeof toast.expiresAt === 'number' && Number.isFinite(toast.expiresAt)) {
      const left = toast.expiresAt - Date.now();
      remainingMsRef.current = redacted
        ? Math.min(5000, Math.max(800, left))
        : Math.max(800, left);
    } else {
      remainingMsRef.current = Math.min(remainingMsRef.current, effectiveDurationMs);
    }
  }, [toast.id, toast.expiresAt, redacted, effectiveDurationMs]);

  const applySwipeTransform = useCallback((x: number, fadeWithWidth?: number) => {
    const el = cardRef.current;
    if (!el) return;
    offsetXRef.current = x;
    if (x === 0) {
      el.style.transform = '';
      el.style.opacity = '';
      return;
    }
    el.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
    if (fadeWithWidth && x > 0) {
      const ratio = Math.min(1, x / Math.max(120, fadeWithWidth * 0.9));
      el.style.opacity = String(Math.max(0.15, 1 - ratio * 0.85));
    } else {
      el.style.opacity = '';
    }
  }, []);

  const ensureSpring = useCallback(() => {
    if (!springRef.current) {
      springRef.current = new SpringController(
        0,
        (pos) => {
          const width = cardRef.current?.getBoundingClientRect().width || 320;
          applySwipeTransform(pos, pos > 0 ? width : undefined);
        },
        isGlobalMotionDisabled,
      );
    }
    return springRef.current;
  }, [applySwipeTransform]);

  const clearTimers = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
  }, []);

  const triggerClose = useCallback(
    (fromSwipe = false) => {
      if (closing) return;
      clearTimers();
      if (disableAnimations || isGlobalMotionDisabled()) {
        onDismiss(toast.id);
        return;
      }
      setClosing(true);
      if (fromSwipe) {
        setSwipeClosing(true);
        const width = cardRef.current?.getBoundingClientRect().width || 360;
        const el = cardRef.current;
        if (el) {
          el.style.transition = `transform ${DISCREET_DISMISS_MS}ms ease-out, opacity ${DISCREET_DISMISS_MS}ms ease-out`;
          el.style.transform = `translate3d(${(width + 48).toFixed(0)}px, 0, 0)`;
          el.style.opacity = '0';
        }
      }
      closeTimerRef.current = window.setTimeout(() => {
        onDismiss(toast.id);
      }, DISCREET_DISMISS_MS);
    },
    [closing, clearTimers, disableAnimations, onDismiss, toast.id],
  );

  useEffect(() => {
    return () => {
      clearTimers();
      springRef.current?.stop();
    };
  }, [clearTimers]);

  const paused = hovered || focused || dragging;

  useEffect(() => {
    if (closing) return;
    if (paused) {
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
        const elapsed = Math.max(0, Date.now() - timerStartedAtRef.current);
        remainingMsRef.current = Math.max(1200, remainingMsRef.current - elapsed);
      }
      return;
    }
    timerStartedAtRef.current = Date.now();
    const waitMs = Math.max(800, remainingMsRef.current);
    autoTimerRef.current = window.setTimeout(() => {
      autoTimerRef.current = null;
      triggerClose(false);
    }, waitMs);
    return () => {
      if (autoTimerRef.current !== null) {
        window.clearTimeout(autoTimerRef.current);
        autoTimerRef.current = null;
        const elapsed = Math.max(0, Date.now() - timerStartedAtRef.current);
        remainingMsRef.current = Math.max(800, remainingMsRef.current - elapsed);
      }
    };
  }, [toast.id, paused, closing, triggerClose]);

  const snapBack = useCallback(() => {
    pointerIdRef.current = null;
    lockedAxisRef.current = null;
    crossedThresholdRef.current = false;
    setDragging(false);
    const current = offsetXRef.current;
    if (Math.abs(current) < 0.5) {
      applySwipeTransform(0);
      return;
    }
    if (disableAnimations || isGlobalMotionDisabled()) {
      applySwipeTransform(0);
      return;
    }
    const spring = ensureSpring();
    spring.animateTo(0, {
      from: current,
      config: SPRING_PRESETS.sheet,
      onRest: () => applySwipeTransform(0),
    });
  }, [applySwipeTransform, disableAnimations, ensureSpring]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (closing || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    // Never capture clicks on interactive buttons, links, or nested action controls
    if (target && typeof target.closest === 'function' && target.closest('button, a, [data-toast-action]')) {
      return;
    }
    if (shouldYieldToNestedGesture(e.target, cardRef.current, 'x')) return;
    // Guard ONLY the left edge so iOS Safari edge-back works while right-side X/thumb stays draggable
    if (e.clientX < getEdgeBackGuardPx()) return;

    springRef.current?.stop();
    if (cardRef.current) cardRef.current.style.transition = '';
    pointerIdRef.current = e.pointerId;
    startXRef.current = e.clientX;
    startYRef.current = e.clientY;
    lockedAxisRef.current = null;
    movedPxRef.current = 0;
    crossedThresholdRef.current = false;
    suppressClickRef.current = false;
    trackerRef.current.reset();
    trackerRef.current.add(e.clientX, e.timeStamp);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId || closing) return;
    const dx = e.clientX - startXRef.current;
    const dy = e.clientY - startYRef.current;
    movedPxRef.current = Math.max(movedPxRef.current, Math.hypot(dx, dy));

    if (!lockedAxisRef.current) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
        lockedAxisRef.current = 'x';
        setDragging(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Pointer capture may fail in synthetic events
        }
      } else {
        lockedAxisRef.current = 'y';
        pointerIdRef.current = null;
        return;
      }
    }

    if (lockedAxisRef.current !== 'x') return;
    trackerRef.current.add(e.clientX, e.timeStamp);
    const width = cardRef.current?.getBoundingClientRect().width || 320;
    const threshold = Math.min(110, Math.max(72, width * 0.32));
    const tx = dx >= 0 ? dx : rubberBand(dx, width, 0.35);
    applySwipeTransform(tx, dx >= 0 ? width : undefined);

    if (dx >= threshold && !crossedThresholdRef.current) {
      crossedThresholdRef.current = true;
      triggerHaptic('tick');
    } else if (dx < threshold && crossedThresholdRef.current) {
      crossedThresholdRef.current = false;
    }
  };

  const finishSwipe = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (pointerIdRef.current !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic release errors
    }
    const lockedX = lockedAxisRef.current === 'x';
    const dx = e.clientX - startXRef.current;
    const vx = trackerRef.current.getVelocity();
    const width = cardRef.current?.getBoundingClientRect().width || 320;
    const threshold = Math.min(110, Math.max(72, width * 0.32));
    const shouldDismiss =
      !cancelled &&
      lockedX &&
      dx > 0 &&
      decideDragCommit({
        distancePx: dx,
        velocityPxPerMs: vx,
        distanceThresholdPx: threshold,
        flickDistancePx: 28,
        flickVelocityPxPerMs: 0.45,
      });

    if (shouldDismiss) {
      suppressClickRef.current = true;
      pointerIdRef.current = null;
      lockedAxisRef.current = null;
      setDragging(false);
      triggerClose(true);
      return;
    }
    if (lockedX && movedPxRef.current >= 8) {
      suppressClickRef.current = true;
    }
    snapBack();
  };

  const tone: NotificationArrivalTone = redacted
    ? 'info'
    : toast.type === 'success' || toast.type === 'warning' || toast.type === 'error'
      ? toast.type
      : 'info';

  const iconMotionClass = disableAnimations
    ? ''
    : redacted
      ? 'cute-badge-pop'
      : toast.type === 'success'
        ? 'bookmark-boing'
        : toast.type === 'error'
          ? 'cute-toast-wiggle'
          : toast.type === 'warning'
            ? 'follow-spring'
            : 'cute-badge-pop';

  // Fail-closed discreet presentation: ZERO original strings, ZERO proxy image requests, ZERO URLs
  if (redacted) {
    const discreet = buildDiscreetToastPresentation(toast, language);
    return (
      <div
        ref={cardRef}
        role="status"
        data-testid={`notification-toast-card-${toast.id}`}
        data-redacted="true"
        data-tone="info"
        data-preview={isPreview ? 'true' : undefined}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishSwipe(e, false)}
        onPointerCancel={(e) => finishSwipe(e, true)}
        onLostPointerCapture={() => {
          if (pointerIdRef.current !== null) snapBack();
        }}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          onOpenDrawer();
          triggerClose(false);
        }}
        className={`pointer-events-auto relative overflow-hidden rounded-2xl border backdrop-blur-xl p-3.5 pl-4 cursor-pointer touch-pan-y select-none imagex-toast-card ${speedClass} ${
          disableAnimations || swipeClosing ? '' : closing ? 'animate-toast-out' : 'animate-toast-in'
        }`.trim()}
      >
        <span
          aria-hidden="true"
          className="absolute left-0 top-0 bottom-0 w-1"
          style={{ backgroundColor: 'var(--toast-accent)' }}
        />

        <div className="flex items-center gap-3">
          <div className="relative shrink-0 flex items-center justify-center w-8 h-8 rounded-full" style={{ backgroundColor: 'var(--toast-chip-bg)', boxShadow: 'inset 0 0 0 1px var(--toast-chip-border)' }}>
            {!disableAnimations && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full border cute-halo-pulse"
                style={{ borderColor: 'var(--toast-accent)' }}
              />
            )}
            <span className={`relative inline-flex items-center justify-center ${iconMotionClass}`} style={{ color: 'var(--toast-accent-text)' }}>
              <EyeOff size={15} aria-hidden="true" />
            </span>
          </div>

          <div className="flex-1 min-w-0">
            <h4 className="text-xs font-bold leading-snug truncate" style={{ color: 'var(--toast-fg)' }}>
              {discreet.title}
            </h4>
            <p className="text-[11px] leading-snug truncate mt-0.5" style={{ color: 'var(--toast-fg-muted)' }}>
              {discreet.message}
            </p>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-toast-action="open-drawer"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDrawer();
                triggerClose(false);
              }}
              className="cute-press cute-icon-btn imagex-toast-touch-target inline-flex items-center justify-center h-8 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer"
              style={{
                backgroundColor: 'var(--toast-chip-bg)',
                borderColor: 'var(--toast-chip-border)',
                color: 'var(--toast-accent-text)',
              }}
            >
              {discreet.ctaLabel}
            </button>
            <button
              type="button"
              data-toast-action="dismiss"
              onClick={(e) => {
                e.stopPropagation();
                triggerClose(false);
              }}
              className="cute-icon-btn imagex-toast-touch-target w-8 h-8 rounded-lg inline-flex items-center justify-center cursor-pointer"
              style={{ color: 'var(--toast-fg-muted)' }}
              aria-label={isEn ? 'Close notification' : 'Fechar notificação'}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        {!disableAnimations && !closing && (
          <span
            aria-hidden="true"
            style={{
              ['--toast-duration' as string]: '5000ms',
              animationPlayState: paused ? 'paused' : 'running',
              backgroundColor: 'var(--toast-accent)',
            }}
            className="pointer-events-none absolute left-1 right-0 bottom-0 h-[2px] opacity-60 cute-toast-progress"
          />
        )}
      </div>
    );
  }

  const safeActionUrl = validatePublicHttpsUrl(toast.actionUrl);
  const proxiedThumb = buildProxiedThumbUrl(toast.thumbnailUrl);
  const kindMeta = getKindMeta(toast.contentKind, t, isEn);
  const isRich =
    toast.category === 'creator' ||
    Boolean(toast.creatorName || toast.creatorAvatarUrl || toast.thumbnailUrl || toast.watchUrl || toast.contentKind);
  const ctaLabel = getContextualCta(toast, t, isEn);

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
      ref={cardRef}
      role={toast.type === 'error' ? 'alert' : 'status'}
      data-testid={`notification-toast-card-${toast.id}`}
      data-redacted="false"
      data-tone={tone}
      data-preview={isPreview ? 'true' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishSwipe(e, false)}
      onPointerCancel={(e) => finishSwipe(e, true)}
      onLostPointerCapture={() => {
        if (pointerIdRef.current !== null) snapBack();
      }}
      className={`pointer-events-auto relative overflow-hidden rounded-2xl border backdrop-blur-xl p-3.5 pl-4 touch-pan-y select-none imagex-toast-card ${speedClass} ${
        disableAnimations || swipeClosing ? '' : closing ? 'animate-toast-out' : 'animate-toast-in'
      }`.trim()}
    >
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 bottom-0 w-1"
        style={{ backgroundColor: 'var(--toast-accent)' }}
      />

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
                className="pointer-events-none absolute inset-0 rounded-full border cute-halo-pulse"
                style={{
                  borderColor: 'var(--toast-accent)',
                  backgroundColor: 'var(--toast-chip-bg)',
                }}
              />
            )}
            <span
              className={`relative inline-flex items-center justify-center ${iconMotionClass}`}
              style={{ color: 'var(--toast-accent-text)' }}
            >
              {toast.type === 'success' && <CheckCircle2 size={17} />}
              {toast.type === 'warning' && <AlertTriangle size={17} />}
              {toast.type === 'error' && <AlertCircle size={17} />}
              {toast.type === 'info' && <Info size={17} />}
            </span>
          </div>
        )}

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              {isRich && (toast.creatorName || kindMeta) && (
                <div className="flex items-center gap-1.5 flex-wrap mb-0.5">
                  {toast.creatorName && (
                    <span className="text-[10.5px] font-semibold truncate max-w-[140px]" style={{ color: 'var(--toast-fg-muted)' }}>
                      {toast.creatorName}
                    </span>
                  )}
                  {kindMeta && (
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[9px] font-semibold leading-tight shrink-0 ${kindMeta.classes}`}
                      style={
                        toast.contentKind === 'album'
                          ? { backgroundColor: 'var(--toast-chip-bg)', borderColor: 'var(--toast-chip-border)', color: 'var(--toast-accent-text)' }
                          : toast.contentKind === 'post'
                            ? { backgroundColor: 'var(--toast-media-bg)', borderColor: 'var(--toast-media-border)' }
                            : undefined
                      }
                    >
                      {kindMeta.icon}
                      <span>{kindMeta.label}</span>
                    </span>
                  )}
                </div>
              )}
              <h4 className="text-xs font-bold leading-snug line-clamp-2" style={{ color: 'var(--toast-fg)' }}>
                {isRich && toast.itemTitle ? toast.itemTitle : toast.title}
              </h4>
            </div>
            <button
              type="button"
              data-toast-action="dismiss"
              onClick={(e) => {
                e.stopPropagation();
                triggerClose(false);
              }}
              className="cute-icon-btn imagex-toast-touch-target p-1 -mr-1 -mt-0.5 rounded-md cursor-pointer shrink-0 inline-flex items-center justify-center"
              style={{ color: 'var(--toast-fg-muted)' }}
              aria-label={isEn ? 'Close notification' : 'Fechar notificação'}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          {(!isRich || !toast.itemTitle) && toast.message && (
            <p className="text-[11.5px] mt-1 leading-relaxed break-words line-clamp-2" style={{ color: 'var(--toast-fg-muted)' }}>
              {toast.message}
            </p>
          )}

          {toast.filePath && (
            <div
              className="mt-2 px-2 py-1 rounded-lg border font-mono text-[10px] truncate"
              style={{
                backgroundColor: 'var(--toast-media-bg)',
                borderColor: 'var(--toast-media-border)',
                color: 'var(--toast-fg-muted)',
              }}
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
                  data-toast-action="open-folder"
                  onClick={handleOpenFolder}
                  className="cute-press cute-icon-btn imagex-toast-touch-target inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/35 text-emerald-400"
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
                  data-toast-action="navigate"
                  onClick={() => onNavigate(toast)}
                  className="cute-press cute-icon-btn imagex-toast-touch-target inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer"
                  style={{
                    backgroundColor: 'var(--toast-chip-bg)',
                    borderColor: 'var(--toast-chip-border)',
                    color: 'var(--toast-accent-text)',
                  }}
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
                  data-toast-action="external-link"
                  className="cute-press cute-icon-btn imagex-toast-touch-target inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-[11px] font-semibold leading-tight cursor-pointer"
                  style={{
                    backgroundColor: 'var(--toast-chip-bg)',
                    borderColor: 'var(--toast-chip-border)',
                    color: 'var(--toast-accent-text)',
                  }}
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
          <div
            className="relative w-[72px] h-[42px] rounded-lg overflow-hidden shrink-0 border mt-0.5"
            style={{
              backgroundColor: 'var(--toast-media-bg)',
              borderColor: 'var(--toast-media-border)',
            }}
          >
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
            ['--toast-duration' as string]: `${effectiveDurationMs}ms`,
            animationPlayState: paused ? 'paused' : 'running',
            backgroundColor: 'var(--toast-accent)',
          }}
          className="pointer-events-none absolute left-1 right-0 bottom-0 h-[2px] opacity-60 cute-toast-progress"
        />
      )}
    </div>
  );
};

export interface NotificationToastStackViewProps {
  toasts: NotificationItem[];
  previewToast?: NotificationItem | null;
  mode: InAppNotificationOverlayMode;
  scope: InAppNotificationPrivacyScope;
  albums: ReadonlyArray<Album>;
  language: Language;
  notificationDrawerOpen: boolean;
  pinModalOpen?: boolean;
  microPillCount?: number;
  microPillTone?: NotificationArrivalTone;
  bellVisible?: boolean;
  disableAnimations?: boolean;
  speedClass: string;
  onDismiss: (id: string) => void;
  onDismissPreview?: () => void;
  onDismissMicroPill?: () => void;
  onHoverMicroPill?: (hovering: boolean) => void;
  onNavigate: (toast: NotificationItem) => void;
  onOpenDrawer: () => void;
}

export const NotificationToastStackView: React.FC<NotificationToastStackViewProps> = ({
  toasts,
  previewToast = null,
  mode,
  scope,
  albums,
  language,
  notificationDrawerOpen,
  pinModalOpen = false,
  microPillCount = 0,
  microPillTone = 'info',
  bellVisible = true,
  disableAnimations = false,
  speedClass,
  onDismiss,
  onDismissPreview,
  onDismissMicroPill,
  onHoverMicroPill,
  onNavigate,
  onOpenDrawer,
}) => {
  if (notificationDrawerOpen || pinModalOpen) return null;

  const lang: 'pt-BR' | 'en-US' = language === 'en-US' ? 'en-US' : 'pt-BR';
  const isEn = lang === 'en-US';
  const t = (translations[lang]?.notifications || translations['en-US'].notifications) as Record<string, string>;

  if (mode === 'off') {
    if (bellVisible || microPillCount <= 0) return null;
    const label =
      microPillCount > 1
        ? (t.microPillPlural || (isEn ? '{count} new notifications' : '{count} novas notificações')).replace(
            '{count}',
            String(microPillCount),
          )
        : t.microPillSingle || (isEn ? 'New notification' : 'Nova notificação');
    return (
      <div
        aria-live="polite"
        className="pointer-events-none fixed left-1/2 -translate-x-1/2 z-[1001]"
        style={{ top: 'calc(env(safe-area-inset-top, 0px) + 60px)' }}
      >
        <button
          type="button"
          data-testid="notification-micro-pill"
          data-tone={microPillTone}
          onMouseEnter={() => onHoverMicroPill?.(true)}
          onMouseLeave={() => onHoverMicroPill?.(false)}
          onClick={() => {
            onDismissMicroPill?.();
            onOpenDrawer();
          }}
          className="pointer-events-auto min-h-[44px] min-w-[44px] inline-flex items-center justify-center cursor-pointer"
          aria-label={label}
        >
          <span
            data-tone={microPillTone}
            className={`imagex-toast-pill inline-flex items-center gap-2 h-9 px-3.5 rounded-full border backdrop-blur-xl text-xs font-semibold leading-tight whitespace-nowrap ${
              disableAnimations ? '' : 'imagex-toast-pill-in'
            }`.trim()}
          >
            <Bell size={14} style={{ color: 'var(--toast-accent-text)' }} aria-hidden="true" />
            <span>{label}</span>
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: 'var(--toast-accent)' }}
            />
          </span>
        </button>
      </div>
    );
  }

  const displayList: Array<{ item: NotificationItem; isPreview: boolean }> = [];
  if (previewToast) {
    displayList.push({ item: previewToast, isPreview: true });
  }
  for (const item of toasts) {
    displayList.push({ item, isPreview: false });
  }
  if (displayList.length === 0) return null;

  return (
    <div
      data-testid="notification-toast-stack"
      aria-live="polite"
      className="pointer-events-none fixed left-3 right-3 sm:left-auto sm:right-4 sm:w-[400px] z-[120] flex flex-col gap-2.5"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 64px)' }}
    >
      {displayList.map(({ item, isPreview }) => {
        const redacted = shouldRedactOverlayNotification(item, mode, scope, albums);
        return (
          <ToastCard
            key={item.id}
            toast={item}
            redacted={redacted}
            isPreview={isPreview}
            t={t}
            language={lang}
            isEn={isEn}
            speedClass={speedClass}
            disableAnimations={disableAnimations}
            onDismiss={isPreview ? () => onDismissPreview?.() : onDismiss}
            onNavigate={isPreview ? () => onDismissPreview?.() : onNavigate}
            onOpenDrawer={onOpenDrawer}
          />
        );
      })}
    </div>
  );
};

const TONE_PRIORITY: Record<NotificationArrivalTone, number> = {
  info: 1,
  success: 2,
  warning: 3,
  error: 4,
};

export const NotificationToastStack: React.FC = () => {
  const activeToasts = useAppStore((state) => state.activeToasts);
  const previewToast = useAppStore((state) => state.previewToast);
  const albums = useAppStore((state) => state.albums);
  const notificationDrawerOpen = useAppStore((state) => state.notificationDrawerOpen);
  const setNotificationDrawerOpen = useAppStore((state) => state.setNotificationDrawerOpen);
  const dismissToast = useAppStore((state) => state.dismissToast);
  const dismissPreviewToast = useAppStore((state) => state.dismissPreviewToast);
  const navigateToView = useAppStore((state) => state.navigateToView);
  const setSettingsFocusSection = useAppStore((state) => state.setSettingsFocusSection);
  const language = useAppStore((state) => state.settings.language);
  const animationSpeed = useAppStore((state) => state.settings.animationSpeed);
  const disableAllAnimations = useAppStore((state) => state.settings.disableAllAnimations);
  const overlayMode = useAppStore((state) => state.settings?.inAppOverlayMode ?? 'full');
  const overlayScope = useAppStore((state) => state.settings?.inAppOverlayPrivacyScope ?? 'sensitive');
  const pinModalOpen = useContentSafetyStore((state) => state.pinModalOpen);

  const [microPillCount, setMicroPillCount] = useState(0);
  const [microPillTone, setMicroPillTone] = useState<NotificationArrivalTone>('info');
  const [microPillHovered, setMicroPillHovered] = useState(false);
  const [bellVisible, setBellVisible] = useState(true);
  const pillTimerRef = useRef<number | null>(null);

  const clearPill = useCallback(() => {
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
      pillTimerRef.current = null;
    }
    setMicroPillCount(0);
    setMicroPillTone('info');
    setMicroPillHovered(false);
  }, []);

  const schedulePillHide = useCallback(() => {
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
    }
    pillTimerRef.current = window.setTimeout(() => {
      pillTimerRef.current = null;
      setMicroPillCount(0);
      setMicroPillTone('info');
    }, 3200);
  }, []);

  // Subscribe above any early return so mode === 'off' still captures arrivals when the bell is hidden/occluded
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onArrival = (ev: Event) => {
      if (overlayMode !== 'off' || notificationDrawerOpen || pinModalOpen) return;
      const detail = (ev as CustomEvent<NotificationArrivalDetail>).detail;
      if (!detail || detail.silent) return;
      const visible = hasVisibleNotificationBell();
      setBellVisible(visible);
      if (visible) return;
      const nextTone: NotificationArrivalTone =
        detail.tone === 'error' || detail.tone === 'warning' || detail.tone === 'success'
          ? detail.tone
          : 'info';
      const delta = typeof detail.count === 'number' && detail.count > 0 ? Math.floor(detail.count) : 1;
      setMicroPillCount((prev) => prev + delta);
      setMicroPillTone((prev) => (TONE_PRIORITY[nextTone] > TONE_PRIORITY[prev] ? nextTone : prev));
      schedulePillHide();
    };
    window.addEventListener(NOTIFICATION_ARRIVAL_EVENT, onArrival);
    return () => window.removeEventListener(NOTIFICATION_ARRIVAL_EVENT, onArrival);
  }, [overlayMode, notificationDrawerOpen, pinModalOpen, schedulePillHide]);

  // Clear micro-pill immediately when mode changes, drawer opens, or PIN modal opens
  useEffect(() => {
    if (overlayMode !== 'off' || notificationDrawerOpen || pinModalOpen) {
      clearPill();
    }
  }, [overlayMode, notificationDrawerOpen, pinModalOpen, clearPill]);

  // Pause/resume micro-pill auto-hide on hover
  useEffect(() => {
    if (microPillCount <= 0) return;
    if (microPillHovered) {
      if (pillTimerRef.current !== null) {
        window.clearTimeout(pillTimerRef.current);
        pillTimerRef.current = null;
      }
      return;
    }
    schedulePillHide();
  }, [microPillHovered, microPillCount, schedulePillHide]);

  // Hide micro-pill early if a bell becomes visible again (resize, scroll, focus)
  useEffect(() => {
    if (microPillCount <= 0 || typeof window === 'undefined') return;
    let raf = 0;
    const recheck = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        if (hasVisibleNotificationBell()) {
          setBellVisible(true);
          clearPill();
        }
      });
    };
    window.addEventListener('resize', recheck, { passive: true });
    window.addEventListener('scroll', recheck, { passive: true, capture: true });
    window.addEventListener('focus', recheck, { passive: true });
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', recheck);
      window.removeEventListener('scroll', recheck, true);
      window.removeEventListener('focus', recheck);
    };
  }, [microPillCount, clearPill]);

  useEffect(() => {
    return () => {
      if (pillTimerRef.current !== null) window.clearTimeout(pillTimerRef.current);
    };
  }, []);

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
    <NotificationToastStackView
      toasts={activeToasts}
      previewToast={previewToast}
      mode={overlayMode}
      scope={overlayScope}
      albums={albums}
      language={language}
      notificationDrawerOpen={notificationDrawerOpen}
      pinModalOpen={pinModalOpen}
      microPillCount={microPillCount}
      microPillTone={microPillTone}
      bellVisible={bellVisible}
      disableAnimations={disableAllAnimations}
      speedClass={speedClass}
      onDismiss={dismissToast}
      onDismissPreview={dismissPreviewToast}
      onDismissMicroPill={clearPill}
      onHoverMicroPill={setMicroPillHovered}
      onNavigate={handleNavigate}
      onOpenDrawer={() => setNotificationDrawerOpen(true)}
    />
  );
};
