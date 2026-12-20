export interface DesktopOverlayConfig {
  enabled: boolean;
  binding: string;
  bindingType: 'keyboard' | 'mouse';
  defaultBinding: string;
  supported: boolean;
  controllerReady: boolean;
  registrationStatus: 'registered' | 'conflict' | 'disabled' | 'unsupported' | 'idle';
  conflict: boolean;
  conflictReason: string | null;
  conflictMessagePt: string | null;
  conflictMessageEn: string | null;
}

export interface DesktopOverlayTestResult {
  valid: boolean;
  available: boolean;
  conflict: boolean;
  conflictSource: string | null;
  win32Error?: number;
  binding: string;
  bindingType: 'keyboard' | 'mouse' | null;
  messagePt: string;
  messageEn: string;
}

export interface DesktopOverlayConflictError {
  code: 'HOTKEY_CONFLICT';
  binding: string;
  conflictSource: string | null;
  messagePt: string;
  messageEn: string;
}

async function requestOverlayJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(
      typeof body?.detail === 'string'
        ? body.detail
        : body?.detail?.messageEn || `HTTP ${res.status}`,
    ) as Error & { status?: number; conflictDetail?: DesktopOverlayConflictError };
    err.status = res.status;
    if (res.status === 409 && body?.detail && typeof body.detail === 'object') {
      err.conflictDetail = body.detail as DesktopOverlayConflictError;
    }
    throw err;
  }
  return body as T;
}

export const desktopOverlayApi = {
  getConfig(): Promise<DesktopOverlayConfig> {
    return requestOverlayJson<DesktopOverlayConfig>('/api/desktop/overlay/config');
  },
  updateConfig(updates: { enabled?: boolean; binding?: string }): Promise<DesktopOverlayConfig> {
    return requestOverlayJson<DesktopOverlayConfig>('/api/desktop/overlay/config', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  },
  testBinding(binding: string): Promise<DesktopOverlayTestResult> {
    return requestOverlayJson<DesktopOverlayTestResult>('/api/desktop/overlay/test', {
      method: 'POST',
      body: JSON.stringify({ binding }),
    });
  },
  setCaptureMode(active: boolean): Promise<{ ok: boolean; active: boolean }> {
    return requestOverlayJson<{ ok: boolean; active: boolean }>('/api/desktop/overlay/capture', {
      method: 'POST',
      body: JSON.stringify({ active }),
    });
  },
  toggle(): Promise<{ ok: boolean; reason?: string | null }> {
    return requestOverlayJson<{ ok: boolean; reason?: string | null }>('/api/desktop/overlay/toggle', {
      method: 'POST',
    });
  },
  preview(): Promise<{ ok: boolean; reason?: string | null }> {
    return requestOverlayJson<{ ok: boolean; reason?: string | null }>('/api/desktop/overlay/preview', {
      method: 'POST',
    });
  },
  async hide(reason: 'blur' | 'esc' | 'hotkey' | 'close' = 'close'): Promise<{ ok: boolean }> {
    try {
      const pyApi = (window as any).pywebview?.api;
      if (pyApi && typeof pyApi.hide_overlay === 'function') {
        const ok = await pyApi.hide_overlay(reason);
        return { ok: Boolean(ok) };
      }
    } catch {
      // Fall back to HTTP endpoint
    }
    return requestOverlayJson<{ ok: boolean }>('/api/desktop/overlay/hide', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
};
