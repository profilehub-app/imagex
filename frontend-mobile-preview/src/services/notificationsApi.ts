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

  sendTest(channel: 'web_push' | 'ntfy' | 'all' = 'all'): Promise<DispatchTestResponse> {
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
};
