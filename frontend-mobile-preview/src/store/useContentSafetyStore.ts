import { create } from 'zustand';
import { backendApi, ContentSafetyApiError } from '../services/realApi';
import { setSafeModeLockedRuntime } from '../services/safeModeRuntime';
import { setSafeModeCatalogLocked } from '../services/timelineCatalogCache';
import { runSafeModeRehydrate, runSafeModeTeardown } from '../services/safeModeTeardown';
import { useAppStore } from './useAppStore';
import { translations } from '../i18n/translations';
import type {
  ContentSafetyEntityType,
  ContentSafetyLearnedDomainEntry,
  ContentSafetyOverrideValue,
  ContentSafetyPolicies,
  ContentSafetyStatusPayload,
} from '../types';

const BROADCAST_CHANNEL_NAME = 'imagex_content_safety';

export type PinModalPurpose = 'unlock' | 'setup' | 'change' | 'remove' | 'confirm_config';

export function normalizeSafetyOverrideKey(
  entityType: ContentSafetyEntityType,
  entityId: string,
): string {
  const raw = String(entityId || '').trim();
  if (!raw) return '';
  if (entityType === 'sources') return raw.toLowerCase();
  if (entityType === 'domains') {
    let host = raw.toLowerCase();
    try {
      if (host.includes('://')) host = new URL(host).hostname.toLowerCase();
    } catch {
      host = host.replace(/^https?:\/\//, '').split('/')[0] || '';
    }
    if (host.startsWith('www.')) host = host.slice(4);
    return host.replace(/^\.+|\.+$/g, '');
  }
  if (entityType === 'albumFolders' || entityType === 'videoFolders') {
    return raw.toLowerCase();
  }
  if (entityType === 'creators') {
    if (raw.includes('://')) {
      try {
        const u = new URL(raw);
        let h = u.hostname.toLowerCase();
        if (h.startsWith('www.')) h = h.slice(4);
        const p = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
        return `${u.protocol}//${h}${p}${u.search}`;
      } catch {
        return raw.split('#')[0].replace(/\/+$/, '');
      }
    }
    return raw.toLowerCase();
  }
  if (entityType === 'directories') {
    if (raw.includes('://')) {
      try {
        const u = new URL(raw);
        let h = u.hostname.toLowerCase();
        if (h.startsWith('www.')) h = h.slice(4);
        const p = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
        return `${u.protocol}//${h}${p}${u.search}`;
      } catch {
        return raw.split('#')[0].replace(/\/+$/, '');
      }
    }
    return raw.toLowerCase();
  }
  return raw;
}

const EMPTY_POLICIES: ContentSafetyPolicies = {
  allowRemoteAssetsForSafeOverrides: true,
  mixedContainerDeletePolicy: 'preserve_hidden',
  strictUnratedConnectors: false,
  quickLockShortcutEnabled: true,
  osFileHidingMode: 'hidden_and_system',
};

function createEmptyOverrides(): Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>> {
  return {
    sources: {},
    domains: {},
    creators: {},
    albumFolders: {},
    videoFolders: {},
    playlists: {},
    albums: {},
    videos: {},
    directories: {},
  };
}

let inFlightHydration: Promise<void> | null = null;
let sharedChannel: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!sharedChannel) {
    try {
      sharedChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
    } catch {
      return null;
    }
  }
  return sharedChannel;
}

function broadcastSafetyMessage(payload: { type: string; enabled: boolean; revision: number }): void {
  const ch = getChannel();
  if (!ch) return;
  try {
    ch.postMessage(payload);
  } catch {
    // Ignore channel errors
  }
}

export interface ContentSafetyStoreState {
  hydrated: boolean;
  loading: boolean;
  enabled: boolean;
  revision: number;
  startLockedOnBoot: boolean;
  pinEnabled: boolean;
  policies: ContentSafetyPolicies;
  overrideCounts: Partial<Record<ContentSafetyEntityType, number>>;
  osFileHidingSupported: boolean;
  overrides: Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>;
  learnedDomains: Record<string, ContentSafetyLearnedDomainEntry>;
  pinModalOpen: boolean;
  pinModalPurpose: PinModalPurpose | null;
  pinCooldownUntil: number | null;
  pendingActionAfterUnlock: (() => void) | null;

  hydrate: (force?: boolean) => Promise<void>;
  connectRealtimeSync: () => () => void;
  toggleSafeMode: (
    targetEnabled: boolean,
    pin?: string
  ) => Promise<{ ok: boolean; errorCode?: string; retryAfterSeconds?: number; message?: string }>;
  updateConfig: (patch: {
    startLockedOnBoot?: boolean;
    policies?: Partial<ContentSafetyPolicies>;
    pin?: string;
    newPin?: string;
    removePin?: boolean;
  }) => Promise<{ ok: boolean; errorCode?: string; retryAfterSeconds?: number; message?: string }>;
  loadOverrides: () => Promise<void>;
  setEntityOverride: (
    entityType: ContentSafetyEntityType,
    entityId: string,
    state: ContentSafetyOverrideValue
  ) => Promise<{ ok: boolean; errorCode?: string; message?: string }>;
  deleteLearnedDomain: (domain: string) => Promise<boolean>;
  pendingConfigPatch: {
    startLockedOnBoot?: boolean;
    policies?: Partial<ContentSafetyPolicies>;
    pin?: string;
    newPin?: string;
    removePin?: boolean;
  } | null;
  openPinModal: (
    purpose: PinModalPurpose,
    onUnlock?: () => void,
    configPatch?: {
      startLockedOnBoot?: boolean;
      policies?: Partial<ContentSafetyPolicies>;
    },
  ) => void;
  closePinModal: () => void;
}

export const useContentSafetyStore = create<ContentSafetyStoreState>((set, get) => {
  const applyStatusPayload = (payload: ContentSafetyStatusPayload) => {
    const prev = get();
    const enabled = Boolean(payload.enabled);
    const nextRevision = Number(payload.revision || 1);
    if (
      (prev.hydrated && (enabled !== prev.enabled || nextRevision !== prev.revision)) ||
      (!prev.hydrated && enabled)
    ) {
      setSafeModeLockedRuntime(enabled);
      backendApi.resetSafetyRequestCaches?.();
    } else if (typeof globalThis !== 'undefined') {
      (globalThis as any).__imagexSafeModeLocked = enabled;
    }
    setSafeModeCatalogLocked(enabled);
    set({
      hydrated: true,
      enabled,
      revision: nextRevision,
      startLockedOnBoot: Boolean(payload.startLockedOnBoot),
      pinEnabled: Boolean(payload.pinEnabled),
      policies: { ...EMPTY_POLICIES, ...(payload.policies || {}) },
      overrideCounts: payload.overrideCounts || {},
      osFileHidingSupported: Boolean(payload.osFileHidingSupported),
      ...(enabled
        ? { overrides: createEmptyOverrides(), learnedDomains: {} }
        : {}),
    });
  };

  return {
    hydrated: false,
    loading: false,
    enabled: false,
    revision: 0,
    startLockedOnBoot: false,
    pinEnabled: false,
    policies: { ...EMPTY_POLICIES },
    overrideCounts: {},
    osFileHidingSupported: true,
    overrides: createEmptyOverrides(),
    learnedDomains: {},
    pinModalOpen: false,
    pinModalPurpose: null,
    pinCooldownUntil: null,
    pendingActionAfterUnlock: null,
    pendingConfigPatch: null,

    hydrate: async (force = false) => {
      if (get().hydrated && !force) return;
      if (inFlightHydration && !force) return inFlightHydration;
      const run = (async () => {
        set({ loading: true });
        try {
          const prevHydrated = get().hydrated;
          const prevEnabled = get().enabled;
          const status = await backendApi.fetchContentSafetyStatus();
          applyStatusPayload(status);
          if (status.enabled) {
            await runSafeModeTeardown({ skipBackendResync: !prevHydrated && !prevEnabled });
          } else {
            await get().loadOverrides();
          }
        } catch {
          // Fail closed when status endpoint is unreachable at startup or on refresh
          setSafeModeLockedRuntime(true);
          backendApi.resetSafetyRequestCaches?.();
          setSafeModeCatalogLocked(true);
          set({
            enabled: true,
            hydrated: false,
            overrides: createEmptyOverrides(),
            learnedDomains: {},
          });
          if (typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
            const retryTimer = window.setTimeout(() => {
              void get().hydrate(true);
            }, 1500);
            (retryTimer as any)?.unref?.();
          }
        } finally {
          set({ loading: false });
        }
      })();
      const wrapped = run.finally(() => {
        if (inFlightHydration === wrapped) inFlightHydration = null;
      });
      inFlightHydration = wrapped;
      return wrapped;
    },

    connectRealtimeSync: () => {
      const handleIncomingEvent = async (evt: { type?: string; enabled?: boolean; revision?: number }) => {
        if (!evt || typeof evt !== 'object') return;
        const incomingRev = typeof evt.revision === 'number' ? evt.revision : 0;
        const current = get();
        const beforeEnabled = current.enabled;
        const beforeRevision = current.revision;
        const enabledChanged = typeof evt.enabled === 'boolean' && evt.enabled !== current.enabled;
        if (incomingRev <= current.revision && !enabledChanged && evt.type !== 'ready') {
          return;
        }
        let syncedRevision = -1;
        if (typeof evt.enabled === 'boolean') {
          if (enabledChanged || (evt.type !== 'ready' && incomingRev > beforeRevision)) {
            setSafeModeLockedRuntime(evt.enabled);
            backendApi.resetSafetyRequestCaches?.();
          } else if (typeof globalThis !== 'undefined') {
            (globalThis as any).__imagexSafeModeLocked = evt.enabled;
          }
          setSafeModeCatalogLocked(evt.enabled);
          const nextRev = Math.max(current.revision, incomingRev);
          set({
            enabled: evt.enabled,
            revision: nextRev,
            ...(evt.enabled ? { overrides: createEmptyOverrides(), learnedDomains: {} } : {}),
          });
          if (evt.enabled && (!beforeEnabled || (evt.type !== 'ready' && incomingRev > beforeRevision))) {
            await runSafeModeTeardown({ preserveSafeView: beforeEnabled && evt.type !== 'toggled' });
            syncedRevision = nextRev;
          }
        }
        try {
          const fresh = await backendApi.fetchContentSafetyStatus();
          const freshRev = Number(fresh.revision || 1);
          applyStatusPayload(fresh);
          if (fresh.enabled) {
            if (syncedRevision < freshRev && (!beforeEnabled || freshRev > beforeRevision)) {
              await runSafeModeTeardown({ preserveSafeView: beforeEnabled && evt.type !== 'toggled' });
            }
          } else if (beforeEnabled && !fresh.enabled) {
            await runSafeModeRehydrate();
            await get().loadOverrides();
          } else if (!fresh.enabled) {
            if (evt.type === 'config_updated' || evt.type === 'override_updated' || freshRev > beforeRevision) {
              await runSafeModeRehydrate();
            }
            await get().loadOverrides();
          }
        } catch {
          // Ignore transient fetch errors during reconnect
        }
      };

      const ch = getChannel();
      const onBroadcast = (event: MessageEvent) => {
        void handleIncomingEvent(event?.data);
      };
      if (ch && typeof ch.addEventListener === 'function') {
        ch.addEventListener('message', onBroadcast);
      }

      let es: EventSource | null = null;
      if (typeof EventSource !== 'undefined') {
        try {
          es = new EventSource('/api/content-safety/events');
          es.onmessage = (event) => {
            try {
              const parsed = JSON.parse(event.data);
              if (parsed?.type === 'blocked') {
                return;
              }
              void handleIncomingEvent(parsed);
            } catch {
              // Ignore malformed frames
            }
          };
        } catch {
          es = null;
        }
      }

      const onBlockedNotice = (e: Event) => {
        const detail = (e as CustomEvent)?.detail;
        if (!detail || detail.code !== 'SAFE_MODE_BLOCKED') return;
        const app = useAppStore.getState();
        const lang = app.settings?.language || 'pt-BR';
        const copy = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
        app.addNotification?.({
          type: 'warning',
          title: copy.blockedToastTitle,
          message: copy.blockedToastDesc,
        });
      };
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('imagex:safe-mode-blocked', onBlockedNotice);
      }

      return () => {
        if (ch && typeof ch.removeEventListener === 'function') {
          ch.removeEventListener('message', onBroadcast);
        }
        if (es) {
          try {
            es.close();
          } catch {}
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('imagex:safe-mode-blocked', onBlockedNotice);
        }
      };
    },

    toggleSafeMode: async (targetEnabled, pin) => {
      try {
        const status = await backendApi.toggleContentSafety(targetEnabled, pin);
        const wasEnabled = get().enabled;
        setSafeModeLockedRuntime(Boolean(status.enabled));
        backendApi.resetSafetyRequestCaches?.();
        applyStatusPayload(status);
        set({ pinCooldownUntil: null });
        broadcastSafetyMessage({
          type: 'toggled',
          enabled: status.enabled,
          revision: status.revision,
        });
        if (status.enabled) {
          await runSafeModeTeardown();
        } else {
          const pending = get().pendingActionAfterUnlock;
          set({ pinModalOpen: false, pinModalPurpose: null, pendingActionAfterUnlock: null });
          if (wasEnabled) {
            await runSafeModeRehydrate();
          }
          await get().loadOverrides();
          if (pending) {
            try {
              pending();
            } catch {}
          }
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof ContentSafetyApiError) {
          if (err.code === 'SAFE_MODE_PIN_THROTTLED' && err.retryAfterSeconds) {
            set({ pinCooldownUntil: Date.now() + err.retryAfterSeconds * 1000 });
          }
          return {
            ok: false,
            errorCode: err.code,
            retryAfterSeconds: err.retryAfterSeconds,
            message: err.message,
          };
        }
        return { ok: false, errorCode: 'UNKNOWN_ERROR', message: String(err) };
      }
    },

    updateConfig: async (patch) => {
      try {
        const status = await backendApi.updateContentSafetyConfig(patch);
        setSafeModeLockedRuntime(Boolean(status.enabled));
        backendApi.resetSafetyRequestCaches?.();
        applyStatusPayload(status);
        set({ pinCooldownUntil: null });
        broadcastSafetyMessage({
          type: 'config_updated',
          enabled: status.enabled,
          revision: status.revision,
        });
        if (status.enabled) {
          await runSafeModeTeardown({ preserveSafeView: true });
        } else {
          await runSafeModeRehydrate();
          await get().loadOverrides();
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof ContentSafetyApiError) {
          if (err.code === 'SAFE_MODE_PIN_THROTTLED' && err.retryAfterSeconds) {
            set({ pinCooldownUntil: Date.now() + err.retryAfterSeconds * 1000 });
          }
          return {
            ok: false,
            errorCode: err.code,
            retryAfterSeconds: err.retryAfterSeconds,
            message: err.message,
          };
        }
        return { ok: false, errorCode: 'UNKNOWN_ERROR', message: String(err) };
      }
    },

    loadOverrides: async () => {
      if (get().enabled) {
        set({ overrides: createEmptyOverrides(), learnedDomains: {} });
        return;
      }
      try {
        const data = await backendApi.fetchContentSafetyOverrides();
        if (!get().enabled) {
          set({
            overrides: { ...createEmptyOverrides(), ...(data.overrides || {}) },
            learnedDomains: data.learnedDomains || {},
          });
        }
      } catch {
        // Ignore if locked mid-flight
      }
    },

    setEntityOverride: async (entityType, entityId, state) => {
      try {
        const res = await backendApi.setContentSafetyOverride(entityType, entityId, state);
        const locked = get().enabled;
        setSafeModeLockedRuntime(locked);
        backendApi.resetSafetyRequestCaches?.();
        broadcastSafetyMessage({
          type: 'override_updated',
          enabled: locked,
          revision: res.revision,
        });
        if (locked) {
          await runSafeModeTeardown({
            blockedAlbumIds: entityType === 'albums' && state === 'nsfw' ? [entityId] : undefined,
            preserveSafeView: true,
          });
        } else {
          await get().loadOverrides();
          await runSafeModeRehydrate();
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof ContentSafetyApiError) {
          return { ok: false, errorCode: err.code, message: err.message };
        }
        return { ok: false, errorCode: 'UNKNOWN_ERROR', message: String(err) };
      }
    },

    deleteLearnedDomain: async (domain) => {
      try {
        await backendApi.deleteContentSafetyLearnedDomain(domain);
        await get().loadOverrides();
        return true;
      } catch {
        return false;
      }
    },

    openPinModal: (purpose, onUnlock, configPatch) =>
      set({
        pinModalOpen: true,
        pinModalPurpose: purpose,
        pendingActionAfterUnlock: onUnlock || null,
        pendingConfigPatch: configPatch || null,
      }),

    closePinModal: () =>
      set({
        pinModalOpen: false,
        pinModalPurpose: null,
        pendingActionAfterUnlock: null,
        pendingConfigPatch: null,
      }),
  };
});
