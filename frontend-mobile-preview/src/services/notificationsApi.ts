import type { NotificationItem } from '../types';

export interface ServerNotificationsConfig {
  creatorWatchEnabled: boolean;
  announcementsEnabled: boolean;
  updateAlertsEnabled: boolean;
  creatorWatchIntervalMinutes: 15 | 30 | 60;
  watchCadenceSeconds?: number;
  musicReleasesEnabled?: boolean;
  musicPodcastsEnabled?: boolean;
  musicImportsEnabled?: boolean;
  musicQuietUntil?: string | null;
  quietHoursEnabled?: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  xAuthenticatedWatchEnabled?: boolean;
  discreetLockScreen: boolean;
  ntfyEnabled: boolean;
  ntfyServerUrl: string;
  ntfyTopic: string;
  ntfyTokenConfigured: boolean;
  language: 'pt-BR' | 'en-US';
  mutedCreators: string[];
}

export interface ServerNotificationsConfigUpdate {
  creatorWatchEnabled?: boolean;
  announcementsEnabled?: boolean;
  updateAlertsEnabled?: boolean;
  creatorWatchIntervalMinutes?: 15 | 30 | 60;
  watchCadenceSeconds?: number;
  musicReleasesEnabled?: boolean;
  musicPodcastsEnabled?: boolean;
  musicImportsEnabled?: boolean;
  musicQuietUntil?: string | null;
  quietHoursEnabled?: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  xAuthenticatedWatchEnabled?: boolean;
  discreetLockScreen?: boolean;
  ntfyEnabled?: boolean;
  ntfyServerUrl?: string;
  ntfyTopic?: string;
  ntfyToken?: string;
  language?: 'pt-BR' | 'en-US';
  mutedCreators?: string[];
}

export interface NotificationHealthTargets {
  total?: number;
  totalTargets?: number;
  totalSeen?: number;
  creatorCount?: number;
  musicArtistCount?: number;
  podcastCount?: number;
  byKind?: Record<string, number>;
  errorCount?: number;
  lastCheckedAt?: string | null;
  [key: string]: unknown;
}

export interface NotificationHealthResponse {
  creatorWatchEnabled: boolean;
  musicReleasesEnabled?: boolean;
  musicPodcastsEnabled?: boolean;
  musicImportsEnabled?: boolean;
  watchCadenceSeconds?: number;
  activeSubscriptions: number;
  ntfyConfigured: boolean;
  targets?: NotificationHealthTargets;
}

export interface PushSubscriptionSummary {
  endpoint: string;
  deviceLabel: string;
  createdAt: string;
}

export interface DispatchTestResponse {
  ok: boolean;
  webPushSent: number;
  webPushPruned: number;
  ntfySent: boolean;
  desktopOsSent?: boolean;
  errors?: string[];
}

export interface DispatchClientEventPayload {
  title: string;
  message: string;
  type?: 'info' | 'success' | 'warning' | 'error';
  category?: 'local' | 'creator' | 'announcement' | 'update' | 'music';
  tag?: string;
  linkViewId?: string;
  isNsfw?: boolean;
  persistFeed?: boolean;
  channel?: 'web_push' | 'ntfy' | 'desktop_os' | 'all';
}

export interface DispatchClientEventResponse extends DispatchTestResponse {
  desktopOsSent?: boolean;
  skipped?: string;
}

export interface CheckNowResponse {
  ok: boolean;
  announcementsAdded: number;
  updateNotified: boolean;
  creatorAlerts: number;
  musicAlerts?: number;
}

export interface WatchTargetSummary {
  targetKey: string;
  kind: string;
  url?: string;
  urlOrId?: string;
  displayName: string;
  source: string;
  avatarUrl?: string;
  adapter?: string;
  tier?: 'tier_a' | 'tier_b' | 'tier_c' | string;
  isNsfw?: boolean;
  paused?: boolean;
  watchedSections?: string[];
  cadenceSeconds?: number;
  lastCheckedAt?: string | null;
  nextCheckAt?: string | null;
  lastNewItemAt?: string | null;
  lastStatus?: string;
  errorStreak?: number;
  lastError?: string | null;
  consecutive304?: number;
  lastKnownPage?: number;
  resolvedChannelId?: string;
  resolvedFeedUrl?: string;
  seenCount?: number;
  pendingCount?: number;
  [key: string]: unknown;
}

export interface HostQuotaSummary {
  host: string;
  remaining: number | null;
  limitTotal: number | null;
  resetAt: string | null;
  backoffUntil: string | null;
  consecutiveErrors: number;
  lastStatusCode: number | null;
  updatedAt: string;
}

export interface XSessionStatus {
  connected: boolean;
  hasSavedProfile: boolean;
  tier: string;
}

export interface NotificationTargetsResponse {
  targets: WatchTargetSummary[];
  hostQuotas: HostQuotaSummary[];
  xSession: XSessionStatus;
}

export interface WatchEventRecord {
  id: number;
  targetKey: string;
  provider: string;
  adapter: string;
  section: string;
  eventType: string;
  httpStatus: number | null;
  durationMs: number | null;
  itemsScanned: number;
  freshCount: number;
  detail: string;
  createdAt: string;
}

export interface CheckTargetNowResponse {
  ok: boolean;
  target?: WatchTargetSummary;
  freshCount: number;
  status: string;
  durationMs: number;
}

export interface UpdateTargetPayload {
  targetKey: string;
  paused?: boolean;
  watchedSections?: string[];
  resetBaseline?: boolean;
}

export interface UpdateTargetResponse {
  ok: boolean;
  target: WatchTargetSummary;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = await response.json();
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {}
    throw new Error(detail || `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export const notificationsApi = {
  getConfig(): Promise<ServerNotificationsConfig> {
    return requestJson<ServerNotificationsConfig>('/api/notifications/config');
  },

  updateConfig(updates: ServerNotificationsConfigUpdate): Promise<ServerNotificationsConfig> {
    return requestJson<ServerNotificationsConfig>('/api/notifications/config', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },

  toggleCreatorMuted(creatorUrl: string, muted: boolean): Promise<ServerNotificationsConfig> {
    return requestJson<ServerNotificationsConfig>('/api/notifications/creators/mute', {
      method: 'POST',
      body: JSON.stringify({ creatorUrl, muted }),
    });
  },

  async isCreatorWatchable(url: string, source = ''): Promise<boolean> {
    const params = new URLSearchParams({ url, source });
    const res = await requestJson<{ watchable: boolean }>(`/api/notifications/creator-watchable?${params.toString()}`);
    return Boolean(res.watchable);
  },

  async getFeed(): Promise<NotificationItem[]> {
    const res = await requestJson<{ notifications: NotificationItem[] }>('/api/notifications/feed');
    return Array.isArray(res.notifications) ? res.notifications : [];
  },

  markAllRead(): Promise<{ ok: boolean; updated: number }> {
    return requestJson<{ ok: boolean; updated: number }>('/api/notifications/mark-read', {
      method: 'POST',
    });
  },

  dismissNotification(id: string): Promise<{ ok: boolean; removed: boolean }> {
    return requestJson<{ ok: boolean; removed: boolean }>(
      `/api/notifications/feed/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    );
  },

  clearAllNotifications(): Promise<{ ok: boolean; removed: number }> {
    return requestJson<{ ok: boolean; removed: number }>('/api/notifications/feed', {
      method: 'DELETE',
    });
  },

  async getVapidPublicKey(): Promise<string> {
    const res = await requestJson<{ publicKey: string }>('/api/notifications/vapid-public-key');
    return res.publicKey;
  },

  async listSubscriptions(): Promise<PushSubscriptionSummary[]> {
    const res = await requestJson<{ subscriptions: PushSubscriptionSummary[] }>('/api/notifications/subscriptions');
    return Array.isArray(res.subscriptions) ? res.subscriptions : [];
  },

  saveSubscription(subscription: PushSubscriptionJSON, deviceLabel: string): Promise<{ ok: boolean; subscription: PushSubscriptionSummary }> {
    return requestJson<{ ok: boolean; subscription: PushSubscriptionSummary }>('/api/notifications/subscriptions', {
      method: 'POST',
      body: JSON.stringify({ subscription, deviceLabel }),
    });
  },

  removeSubscription(endpoint: string): Promise<{ ok: boolean; removed: boolean }> {
    return requestJson<{ ok: boolean; removed: boolean }>('/api/notifications/subscriptions', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    });
  },

  sendTest(channel: 'web_push' | 'ntfy' | 'desktop_os' | 'all' = 'all'): Promise<DispatchTestResponse> {
    return requestJson<DispatchTestResponse>('/api/notifications/test', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    });
  },

  dispatchClientEvent(payload: DispatchClientEventPayload): Promise<DispatchClientEventResponse> {
    return requestJson<DispatchClientEventResponse>('/api/notifications/dispatch-client-event', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  checkNow(): Promise<CheckNowResponse> {
    return requestJson<CheckNowResponse>('/api/notifications/check-now', {
      method: 'POST',
    });
  },

  getHealth(): Promise<NotificationHealthResponse> {
    return requestJson<NotificationHealthResponse>('/api/notifications/health');
  },

  getTargets(): Promise<NotificationTargetsResponse> {
    return requestJson<NotificationTargetsResponse>('/api/notifications/targets');
  },

  checkTargetNow(targetKey: string): Promise<CheckTargetNowResponse> {
    return requestJson<CheckTargetNowResponse>('/api/notifications/targets/check-one', {
      method: 'POST',
      body: JSON.stringify({ targetKey }),
    });
  },

  updateTarget(payload: UpdateTargetPayload): Promise<UpdateTargetResponse> {
    return requestJson<UpdateTargetResponse>('/api/notifications/targets', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async getWatchEvents(targetKey?: string, limit = 50): Promise<WatchEventRecord[]> {
    const params = new URLSearchParams();
    if (targetKey) params.set('targetKey', targetKey);
    params.set('limit', String(limit));
    const res = await requestJson<{ events?: WatchEventRecord[] } | WatchEventRecord[]>(
      `/api/notifications/events?${params.toString()}`
    );
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.events) ? res.events : [];
  },

  markNotificationRead(id: string, isRead = true): Promise<{ ok: boolean; updated: number }> {
    return requestJson<{ ok: boolean; updated: number }>(
      `/api/notifications/feed/${encodeURIComponent(id)}/read`,
      {
        method: 'POST',
        body: JSON.stringify({ isRead }),
      }
    );
  },

  clearReadNotifications(): Promise<{ ok: boolean; removed: number }> {
    return requestJson<{ ok: boolean; removed: number }>(
      '/api/notifications/feed?read_only=true',
      { method: 'DELETE' }
    );
  },
};
