export type DesktopCloseBehavior = 'ask' | 'minimize_to_tray' | 'quit';

export type DesktopBackgroundAction = 'show_window' | 'hide_to_tray' | 'quit';

export interface DesktopBackgroundConfig {
  closeBehavior: DesktopCloseBehavior;
  startWithWindows: boolean;
  startWithSystem?: boolean;
  desktopOsNotificationsEnabled: boolean;
  windowsSupported: boolean;
  linuxSupported?: boolean;
  osFamily?: string;
  desktopHostActive: boolean;
}

export interface DesktopBackgroundConfigUpdate {
  closeBehavior?: DesktopCloseBehavior;
  startWithWindows?: boolean;
  startWithSystem?: boolean;
  desktopOsNotificationsEnabled?: boolean;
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
    let detail = `HTTP ${response.status}`;
    try {
      const data = await response.json();
      if (data && typeof data.detail === 'string') {
        detail = data.detail;
      }
    } catch {
      // ignore non-json error body
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export const desktopBackgroundApi = {
  getConfig(): Promise<DesktopBackgroundConfig> {
    return requestJson<DesktopBackgroundConfig>('/api/desktop/background/config');
  },

  updateConfig(patch: DesktopBackgroundConfigUpdate): Promise<DesktopBackgroundConfig> {
    return requestJson<DesktopBackgroundConfig>('/api/desktop/background/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
  },

  performAction(action: DesktopBackgroundAction): Promise<{ ok: boolean; action: DesktopBackgroundAction }> {
    return requestJson<{ ok: boolean; action: DesktopBackgroundAction }>('/api/desktop/background/action', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  },
};
