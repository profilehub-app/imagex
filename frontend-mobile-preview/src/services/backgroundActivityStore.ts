export type BackgroundActivityKind =
  | 'photo_album'
  | 'music_collection'
  | 'video_offline'
  | 'extraction_job';

export type BackgroundActivityStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BackgroundActivityItem {
  id: string;
  kind: BackgroundActivityKind;
  title: string;
  subtitle?: string;
  status: BackgroundActivityStatus;
  current?: number;
  total?: number;
  bytesLoaded?: number;
  totalBytes?: number;
  /** 0..100 when determinate, null when indeterminate */
  percent: number | null;
  errorMessage?: string;
  isNsfw?: boolean;
  /** Optional navigation hint (viewId + albumId or musicRoute hash) */
  linkViewId?: 'album-detail' | 'videos' | 'music-lab' | 'gallery' | 'job-history';
  linkAlbumId?: string;
  musicRoute?: string;
  updatedAt: number;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
  onRestartFromScratch?: () => void;
  onOpen?: () => void;
  onDismiss?: () => void;
}

const activities = new Map<string, BackgroundActivityItem>();
const listeners = new Set<() => void>();
let snapshot: BackgroundActivityItem[] = [];
let activeCount = 0;

const ACTIVE_STATUSES = new Set<BackgroundActivityStatus>(['queued', 'running', 'paused']);
const FINISHED_STATUSES = new Set<BackgroundActivityStatus>(['completed', 'failed', 'cancelled']);

function emit(): void {
  const list = Array.from(activities.values()).sort((a, b) => {
    const aActive = ACTIVE_STATUSES.has(a.status) ? 0 : 1;
    const bActive = ACTIVE_STATUSES.has(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return b.updatedAt - a.updatedAt;
  });
  snapshot = list;
  activeCount = list.filter((item) => item.status === 'running' || item.status === 'queued').length;
  for (const listener of listeners) {
    listener();
  }
}

export function upsertBackgroundActivity(item: BackgroundActivityItem): void {
  activities.set(item.id, item);
  emit();
}

export function removeBackgroundActivity(id: string): void {
  if (!activities.delete(id)) return;
  emit();
}

export function clearFinishedBackgroundActivities(): void {
  let changed = false;
  for (const [id, item] of activities.entries()) {
    if (FINISHED_STATUSES.has(item.status)) {
      activities.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

export function getBackgroundActivitiesSnapshot(): BackgroundActivityItem[] {
  return snapshot;
}

export function getActiveBackgroundActivityCount(): number {
  return activeCount;
}

export function subscribeBackgroundActivities(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface BackgroundNotificationEvent {
  type: 'success' | 'info' | 'warning' | 'error';
  title: string;
  message: string;
  linkViewId?: 'album-detail' | 'videos' | 'music-lab' | 'gallery' | 'job-history';
  linkAlbumId?: string;
  musicRoute?: string;
  isNsfw?: boolean;
  category?: 'local' | 'music';
  silent?: boolean;
}

type NotificationSink = (event: BackgroundNotificationEvent) => void;
let notificationSink: NotificationSink | null = null;
let languageGetter: (() => 'pt-BR' | 'en-US') | null = null;

/**
 * Connected once by the app shell (useAppStore.addNotification) so background
 * download modules never create circular imports with React/Zustand stores.
 */
export function registerBackgroundNotificationSink(sink: NotificationSink | null): void {
  notificationSink = sink;
}

export function registerActivityLanguageGetter(getter: (() => 'pt-BR' | 'en-US') | null): void {
  languageGetter = getter;
}

export function emitBackgroundNotification(event: BackgroundNotificationEvent): void {
  try {
    notificationSink?.(event);
  } catch {
    // Notification delivery must never abort background transfers.
  }
}

export function getActivityLanguage(): 'pt-BR' | 'en-US' {
  if (languageGetter) {
    try {
      const lang = languageGetter();
      if (lang === 'en-US' || lang === 'pt-BR') return lang;
    } catch {
      // Fall through to DOM/storage detection.
    }
  }
  if (typeof document !== 'undefined') {
    const lang = (document.documentElement.lang || '').toLowerCase();
    if (lang.startsWith('en')) return 'en-US';
    if (lang.startsWith('pt')) return 'pt-BR';
  }
  try {
    const raw = localStorage.getItem('imagex_settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.language === 'en-US' || parsed?.language === 'pt-BR') {
        return parsed.language;
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return 'pt-BR';
}
