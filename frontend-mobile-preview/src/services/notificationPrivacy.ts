/**
 * Pure, fail-closed privacy & redaction helpers for the automatic in-app
 * notification overlay (`NotificationToastStack`).
 *
 * Deliberately does NOT affect user-initiated Notification Center surfaces
 * (`NotificationDrawer` or Windows `Alt+N` overlay).
 *
 * Strictly zero store imports to prevent circular dependencies (see INVARIANTS_AND_ADRS.md).
 */

import type {
  AppSettings,
  InAppNotificationOverlayMode,
  InAppNotificationPrivacyScope,
  NotificationItem,
  NotificationSoundDuringMusicMode,
} from '../types';
import { SAFE_MODE_SENSITIVE_VIEWS } from './safeModeRuntime';

export const IN_APP_OVERLAY_MODES = ['full', 'discreet', 'off'] as const;
export const IN_APP_PRIVACY_SCOPES = ['sensitive', 'all'] as const;
export const NOTIF_SOUND_MUSIC_MODES = ['play', 'soft', 'mute'] as const;

const SENSITIVE_MEDIA_VIEWS: ReadonlySet<string> = new Set([
  'videos',
  'gallery',
  'album-detail',
  'shorts',
  'trash',
  'duplicates',
  'batch-queue',
  'job-history',
  'music-lab',
]);

export interface DiscreetToastPresentation {
  title: string;
  message: string;
  ctaLabel: string;
  count: number;
  redacted: true;
}

export type RedactedOverlayNotification = NotificationItem & { redacted?: boolean };

export function sanitizeOverlaySettings(
  raw: unknown,
): Required<
  Pick<
    AppSettings,
    | 'inAppOverlayMode'
    | 'inAppOverlayPrivacyScope'
    | 'notificationSoundDuringMusic'
  >
> {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const mode = IN_APP_OVERLAY_MODES.includes(obj.inAppOverlayMode as InAppNotificationOverlayMode)
    ? (obj.inAppOverlayMode as InAppNotificationOverlayMode)
    : 'full';
  const scope = IN_APP_PRIVACY_SCOPES.includes(obj.inAppOverlayPrivacyScope as InAppNotificationPrivacyScope)
    ? (obj.inAppOverlayPrivacyScope as InAppNotificationPrivacyScope)
    : 'sensitive';
  const soundDuringMusic = NOTIF_SOUND_MUSIC_MODES.includes(
    obj.notificationSoundDuringMusic as NotificationSoundDuringMusicMode,
  )
    ? (obj.notificationSoundDuringMusic as NotificationSoundDuringMusicMode)
    : 'soft';
  return {
    inAppOverlayMode: mode,
    inAppOverlayPrivacyScope: scope,
    notificationSoundDuringMusic: soundDuringMusic,
  };
}

export function getNotificationItemCount(
  notif: Pick<NotificationItem, 'itemCount' | 'groupedItems'>,
): number {
  const fromGrouped = Array.isArray(notif.groupedItems) ? notif.groupedItems.length : 0;
  const fromItemCount =
    typeof notif.itemCount === 'number' && Number.isFinite(notif.itemCount) && notif.itemCount > 0
      ? Math.floor(notif.itemCount)
      : 0;
  return Math.max(1, fromGrouped, fromItemCount);
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Fail-closed allowlist: returns `false` ONLY for explicitly safe, generic system/update/announcement
 * notifications carrying zero media, creator, path, URL, or album identifiers.
 * Everything else (including local media saves, extractions, errors quoting titles/URLs,
 * and future callers without `isNsfw`) is treated as sensitive by default.
 */
export function isSensitiveNotification(
  notif: Partial<NotificationItem>,
  albums: ReadonlyArray<{ id: string; contentSafety?: { isNsfw?: boolean } }> = [],
): boolean {
  if (!notif || typeof notif !== 'object') return true;
  if (notif.isNsfw === true) return true;
  if (notif.privacyClass === 'sensitive') return true;

  // Reject any rich/identifying metadata regardless of category
  if (
    hasNonEmptyString(notif.creatorName) ||
    hasNonEmptyString(notif.creatorAvatarUrl) ||
    hasNonEmptyString(notif.creatorUrl) ||
    hasNonEmptyString(notif.watchUrl) ||
    hasNonEmptyString(notif.thumbnailUrl) ||
    hasNonEmptyString(notif.qualityBadge) ||
    hasNonEmptyString(notif.itemTitle) ||
    hasNonEmptyString(notif.filePath) ||
    hasNonEmptyString(notif.actionUrl) ||
    hasNonEmptyString(notif.sourceId) ||
    hasNonEmptyString(notif.musicRoute) ||
    hasNonEmptyString(notif.linkAlbumId) ||
    hasNonEmptyString(notif.contentKind) ||
    (Array.isArray(notif.groupedItems) && notif.groupedItems.length > 0)
  ) {
    return true;
  }

  if (notif.linkViewId) {
    if (SAFE_MODE_SENSITIVE_VIEWS.has(notif.linkViewId)) return true;
    if (SENSITIVE_MEDIA_VIEWS.has(notif.linkViewId)) return true;
  }

  const isAllowlistedKind =
    notif.category === 'announcement' ||
    notif.category === 'update' ||
    notif.privacyClass === 'system_generic';

  return !isAllowlistedKind;
}

export function shouldRedactOverlayNotification(
  notif: Partial<NotificationItem>,
  mode: InAppNotificationOverlayMode,
  scope: InAppNotificationPrivacyScope,
  albums: ReadonlyArray<{ id: string; contentSafety?: { isNsfw?: boolean } }> = [],
): boolean {
  if (mode !== 'discreet') return false;
  if (scope === 'all') return true;
  return isSensitiveNotification(notif, albums);
}

export function buildDiscreetToastPresentation(
  notif: Pick<NotificationItem, 'itemCount' | 'groupedItems'>,
  language: 'pt-BR' | 'en-US',
): DiscreetToastPresentation {
  const count = getNotificationItemCount(notif);
  const isEn = language === 'en-US';
  if (count > 1) {
    return {
      title: isEn ? `${count} new notifications` : `${count} novas notificações`,
      message: isEn ? 'Details hidden by discreet mode' : 'Detalhes ocultos pelo modo discreto',
      ctaLabel: isEn ? 'View' : 'Ver',
      count,
      redacted: true,
    };
  }
  return {
    title: isEn ? 'New notification' : 'Nova notificação',
    message: isEn ? 'Tap to open Notification Center' : 'Toque para abrir a Central',
    ctaLabel: isEn ? 'View' : 'Ver',
    count: 1,
    redacted: true,
  };
}

export function resolveNotificationSoundScale(
  mode: NotificationSoundDuringMusicMode | undefined,
  isMusicPlaying: boolean,
): number {
  if (!isMusicPlaying) return 1;
  if (mode === 'mute') return 0;
  if (mode === 'play') return 1;
  return 0.5;
}
