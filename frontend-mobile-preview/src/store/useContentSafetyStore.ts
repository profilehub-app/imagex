import { create } from 'zustand';
import { backendApi, ContentSafetyApiError } from '../services/realApi';
import { setSafeModeCatalogLocked } from '../services/timelineCatalogCache';
import { canReadOfflineMusic, rememberMusicAccess } from '../services/musicApi';
import { runMusicSafetyTeardown, unlockMusicSafetySession } from '../services/musicSafetySession';
import { runSafeModeRehydrate, runSafeModeTeardown } from '../services/safeModeTeardown';
import { useAppStore } from './useAppStore';
import { translations } from '../i18n/translations';
import {
  isOfflineAuthorizationExplicitlyDenied,
  isOfflineSafeModeLocked,
  readOfflineAuthorization,
  rememberOfflineAuthorization,
  rememberOfflineSafeModeLocked,
  type SafetyConnection,
} from '../services/offlineBootPolicy';
import { isAndroidEmbeddedApp, isIosStandalonePwa, isServerConfigured, isServerNotConfiguredError } from '../services/apiBase';
import {
  reconcileOfflinePhotoAlbumSafety,
  updateOfflinePhotoAlbumsSafetyBatch,
} from '../services/photoOfflineDb';
import {
  reconcileOfflineVideoSafety,
  updateOfflineVideosSafetyBatch,
} from '../services/videoOfflineDb';
import type {
  ContentSafetyEntityType,
  ContentSafetyLearnedDomainEntry,
  ContentSafetyMeta,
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

export function resolveEffectiveIsNsfw(
  entityType: ContentSafetyEntityType,
  entityId: string | undefined,
  safetyMeta: Pick<ContentSafetyMeta, 'isNsfw' | 'override'> | undefined,
  overrides: Partial<Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>> | undefined,
  fallbackIsNsfw?: boolean,
): boolean {
  const id = String(entityId || '').trim();
  const bucket = overrides?.[entityType];
  const normKey = id ? normalizeSafetyOverrideKey(entityType, id) : '';
  const storeOverride = id ? (bucket?.[normKey] ?? bucket?.[id]) : undefined;
  const effectiveOverride = storeOverride || safetyMeta?.override || 'auto';
  if (effectiveOverride === 'nsfw') return true;
  if (effectiveOverride === 'sfw') return false;
  if (typeof safetyMeta?.isNsfw === 'boolean') return safetyMeta.isNsfw;
  return Boolean(fallbackIsNsfw);
}

let offlineReconcileSeq = 0;
const baselineAutoMeta = new Map<string, ContentSafetyMeta>();

function rememberBaselineAutoMeta(
  entityType: 'videos' | 'albums',
  snapshot: AppEntitySafetySnapshot | null,
): void {
  if (!snapshot) return;
  for (const [id, meta] of snapshot.entries.entries()) {
    const key = `${entityType}:${id}`;
    if (meta && meta.override === 'auto' && !baselineAutoMeta.has(key)) {
      baselineAutoMeta.set(key, meta);
    }
  }
}

function reconcileAutoBaselineAfterSync(
  entityType: 'videos' | 'albums',
  cleanIds: string[],
): void {
  if (cleanIds.length === 0) return;
  const appState = useAppStore.getState?.();
  if (!appState) return;
  const items = entityType === 'videos' ? appState.videos || [] : appState.albums || [];
  const itemById = new Map<string, { id: string; contentSafety?: ContentSafetyMeta }>(
    items.map((item) => [item.id, item]),
  );
  const restoreEntries = new Map<string, ContentSafetyMeta | undefined>();
  for (const id of cleanIds) {
    const key = `${entityType}:${id}`;
    const saved = baselineAutoMeta.get(key);
    if (!saved) continue;
    const current = itemById.get(id);
    if (current?.contentSafety?.override === 'auto') {
      baselineAutoMeta.delete(key);
      continue;
    }
    baselineAutoMeta.delete(key);
    restoreEntries.set(id, saved);
  }
  if (restoreEntries.size > 0) {
    restoreAppEntitySafety(entityType, { entries: restoreEntries });
  }
}

export async function reconcileOfflineSafetyFromCatalog(
  overrides: Partial<Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>>,
): Promise<void> {
  const mySeq = ++offlineReconcileSeq;
  const appState = useAppStore.getState?.();
  const albums = appState?.albums || [];
  const videos = appState?.videos || [];
  const albumMap = new Map(albums.map((a) => [a.id, a]));
  const videoMap = new Map(videos.map((v) => [v.id, v]));

  const resolveFor = (
    entityType: 'albums' | 'videos',
    id: string,
    onlineMeta: Pick<ContentSafetyMeta, 'isNsfw' | 'override'> | undefined,
  ): boolean | undefined => {
    if (mySeq !== offlineReconcileSeq) return undefined;
    const normKey = normalizeSafetyOverrideKey(entityType, id);
    const bucket = overrides?.[entityType];
    const storeOverride = bucket?.[normKey] ?? bucket?.[id];
    if (storeOverride === 'nsfw') return true;
    if (storeOverride === 'sfw') return false;
    if (onlineMeta?.override === 'nsfw') return true;
    if (onlineMeta?.override === 'sfw') return false;
    if (typeof onlineMeta?.isNsfw === 'boolean') return onlineMeta.isNsfw;
    return undefined;
  };

  await Promise.allSettled([
    reconcileOfflinePhotoAlbumSafety((id) => resolveFor('albums', id, albumMap.get(id)?.contentSafety)),
    reconcileOfflineVideoSafety((id) => resolveFor('videos', id, videoMap.get(id)?.contentSafety)),
  ]);
}

const EMPTY_POLICIES: ContentSafetyPolicies = {
  allowRemoteAssetsForSafeOverrides: true,
  mixedContainerDeletePolicy: 'preserve_hidden',
  strictUnratedConnectors: false,
  quickLockShortcutEnabled: true,
  osFileHidingMode: 'hidden_and_system',
  hideUnattributedLocalMedia: false,
  visualClassifierEnabled: false,
  visualClassifierThreshold: 0.8,
  allowMusicHubInSafeMode: true,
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

function broadcastSafetyMessage(payload: {
  type: string;
  enabled: boolean;
  revision: number;
  allowMusicHubInSafeMode?: boolean;
  entityType?: ContentSafetyEntityType;
  entityIds?: string[];
  state?: ContentSafetyOverrideValue;
}): void {
  const ch = getChannel();
  if (!ch) return;
  const safePayload = payload.enabled
    ? {
        type: payload.type,
        enabled: true,
        revision: payload.revision,
        ...(typeof payload.allowMusicHubInSafeMode === 'boolean'
          ? { allowMusicHubInSafeMode: payload.allowMusicHubInSafeMode }
          : {}),
      }
    : payload;
  try {
    ch.postMessage(safePayload);
  } catch {
    // Ignore channel errors
  }
}

interface BucketRollbackEntry {
  key: string;
  prev: 'nsfw' | 'sfw' | undefined;
}

function applyBucketOverrides(
  prevOverrides: Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>,
  prevCounts: Partial<Record<ContentSafetyEntityType, number>>,
  entityType: ContentSafetyEntityType,
  cleanIds: string[],
  state: ContentSafetyOverrideValue,
): {
  overrides: Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>;
  overrideCounts: Partial<Record<ContentSafetyEntityType, number>>;
  rollbackEntries: BucketRollbackEntry[];
  prevCount: number | undefined;
} {
  const prevBucket = prevOverrides[entityType] || {};
  const nextBucket = { ...prevBucket };
  const rollbackEntries: BucketRollbackEntry[] = [];
  const recordedKeys = new Set<string>();
  const recordKey = (key: string) => {
    if (!recordedKeys.has(key)) {
      recordedKeys.add(key);
      rollbackEntries.push({ key, prev: prevBucket[key] });
    }
  };
  let countDelta = 0;

  for (const id of cleanIds) {
    const normKey = normalizeSafetyOverrideKey(entityType, id);
    if (state === 'auto') {
      if (Object.prototype.hasOwnProperty.call(nextBucket, normKey)) {
        recordKey(normKey);
        delete nextBucket[normKey];
        countDelta--;
      }
      if (normKey !== id && Object.prototype.hasOwnProperty.call(nextBucket, id)) {
        recordKey(id);
        delete nextBucket[id];
        countDelta--;
      }
    } else {
      const existed = Object.prototype.hasOwnProperty.call(nextBucket, normKey);
      if (!existed || nextBucket[normKey] !== state) {
        recordKey(normKey);
        nextBucket[normKey] = state;
        if (!existed) countDelta++;
      }
    }
  }

  const prevCount = prevCounts[entityType];
  const nextCount =
    typeof prevCount === 'number'
      ? Math.max(0, prevCount + countDelta)
      : Object.keys(nextBucket).length;

  return {
    overrides: { ...prevOverrides, [entityType]: nextBucket },
    overrideCounts: { ...prevCounts, [entityType]: nextCount },
    rollbackEntries,
    prevCount,
  };
}

interface AppEntitySafetySnapshot {
  entries: Map<string, ContentSafetyMeta | undefined>;
  activePlayingVideoMeta?: { id: string; meta: ContentSafetyMeta | undefined };
  lightboxAlbumMeta?: { id: string; meta: ContentSafetyMeta | undefined };
}

function snapshotAppEntitySafety(
  entityType: 'videos' | 'albums',
  cleanIds: string[],
): AppEntitySafetySnapshot {
  const entries = new Map<string, ContentSafetyMeta | undefined>();
  const idSet = new Set(cleanIds);
  const appState = useAppStore.getState?.();
  if (!appState) return { entries };

  if (entityType === 'videos') {
    for (const v of appState.videos || []) {
      if (idSet.has(v.id)) entries.set(v.id, v.contentSafety);
    }
    const active = appState.activePlayingVideo;
    return {
      entries,
      activePlayingVideoMeta:
        active && idSet.has(active.id) ? { id: active.id, meta: active.contentSafety } : undefined,
    };
  }

  for (const a of appState.albums || []) {
    if (idSet.has(a.id)) entries.set(a.id, a.contentSafety);
  }
  const lightbox = appState.lightboxAlbum;
  return {
    entries,
    lightboxAlbumMeta:
      lightbox && idSet.has(lightbox.id) ? { id: lightbox.id, meta: lightbox.contentSafety } : undefined,
  };
}

function restoreAppEntitySafety(
  entityType: 'videos' | 'albums',
  snapshot: AppEntitySafetySnapshot,
): void {
  if (
    snapshot.entries.size === 0 &&
    !snapshot.activePlayingVideoMeta &&
    !snapshot.lightboxAlbumMeta
  ) {
    return;
  }
  useAppStore.setState?.((prev) => {
    if (entityType === 'videos') {
      let listChanged = false;
      const nextVideos = prev.videos.map((v) => {
        if (!snapshot.entries.has(v.id)) return v;
        const prevMeta = snapshot.entries.get(v.id);
        if (v.contentSafety === prevMeta) return v;
        listChanged = true;
        return { ...v, contentSafety: prevMeta };
      });
      let nextActive = prev.activePlayingVideo;
      if (
        snapshot.activePlayingVideoMeta &&
        prev.activePlayingVideo?.id === snapshot.activePlayingVideoMeta.id &&
        prev.activePlayingVideo.contentSafety !== snapshot.activePlayingVideoMeta.meta
      ) {
        nextActive = { ...prev.activePlayingVideo, contentSafety: snapshot.activePlayingVideoMeta.meta };
      }
      if (!listChanged && nextActive === prev.activePlayingVideo) return prev;
      return {
        ...(listChanged ? { videos: nextVideos } : {}),
        ...(nextActive !== prev.activePlayingVideo ? { activePlayingVideo: nextActive } : {}),
      };
    }

    let listChanged = false;
    const nextAlbums = prev.albums.map((a) => {
      if (!snapshot.entries.has(a.id)) return a;
      const prevMeta = snapshot.entries.get(a.id);
      if (a.contentSafety === prevMeta) return a;
      listChanged = true;
      return { ...a, contentSafety: prevMeta };
    });
    let nextLightbox = prev.lightboxAlbum;
    if (
      snapshot.lightboxAlbumMeta &&
      prev.lightboxAlbum?.id === snapshot.lightboxAlbumMeta.id &&
      prev.lightboxAlbum.contentSafety !== snapshot.lightboxAlbumMeta.meta
    ) {
      nextLightbox = { ...prev.lightboxAlbum, contentSafety: snapshot.lightboxAlbumMeta.meta };
    }
    if (!listChanged && nextLightbox === prev.lightboxAlbum) return prev;
    return {
      ...(listChanged ? { albums: nextAlbums } : {}),
      ...(nextLightbox !== prev.lightboxAlbum ? { lightboxAlbum: nextLightbox } : {}),
    };
  });
}

async function applyOfflineSafetyBatch(
  entityType: 'videos' | 'albums',
  cleanIds: string[],
  isNsfw: boolean,
): Promise<void> {
  if (entityType === 'albums') {
    await updateOfflinePhotoAlbumsSafetyBatch(cleanIds, isNsfw).catch(() => 0);
  } else {
    await updateOfflineVideosSafetyBatch(cleanIds, isNsfw).catch(() => 0);
  }
}

export interface ContentSafetyStoreState {
  hydrated: boolean;
  connection: SafetyConnection;
  offlineAuthorized: boolean;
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
  requestUnlock: () => Promise<void>;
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
  loadOverrides: (options?: { skipOfflineReconcile?: boolean }) => Promise<void>;
  setEntityOverride: (
    entityType: ContentSafetyEntityType,
    entityId: string,
    state: ContentSafetyOverrideValue
  ) => Promise<{ ok: boolean; errorCode?: string; message?: string }>;
  setEntityOverridesBatch: (
    entityType: ContentSafetyEntityType,
    entityIds: string[],
    state: ContentSafetyOverrideValue
  ) => Promise<{ ok: boolean; count?: number; errorCode?: string; message?: string }>;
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

export function selectIsMusicLockedBySafeMode(
  state: Pick<ContentSafetyStoreState, 'enabled' | 'policies'>,
): boolean {
  return Boolean(state.enabled && state.policies.allowMusicHubInSafeMode === false);
}

let pendingSafetyRetryTimer: number | null = null;

function clearSafetyRetryTimer(): void {
  if (pendingSafetyRetryTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingSafetyRetryTimer);
    pendingSafetyRetryTimer = null;
  }
}

export function selectIsMusicLockedForAudio(
  state: Pick<ContentSafetyStoreState, 'enabled' | 'hydrated' | 'connection' | 'policies'> & {
    offlineAuthorized?: boolean;
  },
  localOnly: boolean,
): boolean {
  if (!state.hydrated) {
    if (state.connection === 'denied') return true;
    // Allow embedded Android APK and iOS Standalone PWA to play offline IndexedDB music
    // unless access was explicitly denied (401/403) or Safe Mode disallows Music Hub.
    if ((isAndroidEmbeddedApp() || isIosStandalonePwa()) && !isOfflineAuthorizationExplicitlyDenied()) {
      return isOfflineSafeModeLocked() && state.policies?.allowMusicHubInSafeMode === false;
    }
    return Boolean(
      state.enabled && (!localOnly || !canReadOfflineMusic() || state.offlineAuthorized !== true),
    );
  }
  return selectIsMusicLockedBySafeMode(state);
}

function syncMusicSafetyTransition(wasMusicLocked: boolean, nextMusicLocked: boolean): void {
  if (!wasMusicLocked && nextMusicLocked) {
    runMusicSafetyTeardown();
  } else if (wasMusicLocked && !nextMusicLocked) {
    unlockMusicSafetySession();
  }
}

export const useContentSafetyStore = create<ContentSafetyStoreState>((set, get) => {
  const applyStatusPayload = (payload: ContentSafetyStatusPayload) => {
    clearSafetyRetryTimer();
    const enabled = Boolean(payload.enabled);
    const authorizeOffline = !enabled && !payload.startLockedOnBoot;
    // Safe Mode enabled (or startLockedOnBoot) is a 200 OK policy state, NOT a 401/403
    // access denial. Store 'safe-locked' so offline boots still hide NSFW while opening
    // the full ImageX shell instead of the blocked error screen.
    if (authorizeOffline) {
      rememberOfflineAuthorization(true);
    } else {
      rememberOfflineSafeModeLocked();
    }
    if (enabled) {
      baselineAutoMeta.clear();
    }
    (globalThis as any).__imagexSafeModeLocked = enabled;
    setSafeModeCatalogLocked(enabled);
    set({
      hydrated: true,
      connection: 'ready',
      offlineAuthorized: authorizeOffline,
      enabled,
      revision: Number(payload.revision || 1),
      startLockedOnBoot: Boolean(payload.startLockedOnBoot),
      pinEnabled: Boolean(payload.pinEnabled),
      policies: {
        ...EMPTY_POLICIES,
        ...(payload.policies || {}),
        allowMusicHubInSafeMode: payload.policies?.allowMusicHubInSafeMode ?? true,
      },
      overrideCounts: payload.overrideCounts || {},
      osFileHidingSupported: Boolean(payload.osFileHidingSupported),
      ...(enabled
        ? { overrides: createEmptyOverrides(), learnedDomains: {} }
        : {}),
    });
  };

  return {
    hydrated: false,
    connection: 'checking',
    offlineAuthorized: readOfflineAuthorization(),
    loading: false,
    // Fail-closed default until server status or explicit authorized offline mode clears it.
    enabled: true,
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
      if (inFlightHydration) return inFlightHydration;
      if (isAndroidEmbeddedApp() && !isServerConfigured()) {
        const keepOpen =
          get().connection !== 'denied' &&
          !isOfflineAuthorizationExplicitlyDenied() &&
          !isOfflineSafeModeLocked();
        (globalThis as any).__imagexSafeModeLocked = !keepOpen;
        setSafeModeCatalogLocked(!keepOpen);
        set({
          loading: false,
          hydrated: false,
          connection: get().connection === 'denied' ? 'denied' : 'unavailable',
          enabled: !keepOpen,
          overrides: createEmptyOverrides(),
          learnedDomains: {},
        });
        return;
      }
      const run = (async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        set({ loading: true });
        try {
          const prevHydrated = get().hydrated;
          const prevEnabled = get().enabled;
          const wasMusicLocked = selectIsMusicLockedBySafeMode(get());
          const status = await backendApi.fetchContentSafetyStatus(controller.signal);
          (globalThis as any).__imagexSafetyRetryCount = 0;
          applyStatusPayload(status);
          const nextMusicLocked = selectIsMusicLockedBySafeMode(get());
          syncMusicSafetyTransition(wasMusicLocked, nextMusicLocked);
          if (status.enabled) {
            await runSafeModeTeardown({ skipBackendResync: !prevHydrated && !prevEnabled });
          } else {
            await get().loadOverrides();
          }
        } catch (error) {
          const isExplicitDenied =
            error instanceof ContentSafetyApiError && (error.status === 401 || error.status === 403);
          const isUnconfiguredAndroid = isServerNotConfiguredError(error);
          const stickyDenied = get().connection === 'denied';
          const unavailable =
            !isExplicitDenied &&
            !stickyDenied &&
            (isUnconfiguredAndroid ||
              error instanceof TypeError ||
              error instanceof SyntaxError ||
              controller.signal.aborted ||
              (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError') ||
              (error instanceof ContentSafetyApiError &&
                (error.status >= 500 || error.status === 408 || error.status === 404 || error.status === 429)) ||
              (error instanceof Error && /Invalid content safety status/i.test(error.message)));
          // Only persist explicit denial on real 401/403 responses so transient proxy/404 errors
          // never permanently poison future offline boots in localStorage.
          if (isExplicitDenied) {
            rememberOfflineAuthorization(false);
            rememberMusicAccess(403);
            runMusicSafetyTeardown();
            void runSafeModeTeardown({ skipBackendResync: true });
          }
          const keepOpenOffline =
            unavailable &&
            (isAndroidEmbeddedApp() || isIosStandalonePwa()) &&
            !isOfflineAuthorizationExplicitlyDenied() &&
            !isOfflineSafeModeLocked();
          // Fail closed for NSFW when status endpoint is unreachable or Safe Mode was locked;
          // allow full offline shell (SFW + Music) when not explicitly denied by 401/403.
          (globalThis as any).__imagexSafeModeLocked = !keepOpenOffline;
          setSafeModeCatalogLocked(!keepOpenOffline);
          set({
            enabled: !keepOpenOffline,
            hydrated: false,
            connection: unavailable ? 'unavailable' : 'denied',
            ...(unavailable ? {} : { offlineAuthorized: false }),
            overrides: createEmptyOverrides(),
            learnedDomains: {},
          });
          clearSafetyRetryTimer();
          const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
          const shouldRetry =
            !isExplicitDenied &&
            !stickyDenied &&
            !isUnconfiguredAndroid &&
            (!isAndroidEmbeddedApp() || isServerConfigured());
          if (shouldRetry && isOnline && typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
            const retryCount = ((globalThis as any).__imagexSafetyRetryCount || 0) + 1;
            (globalThis as any).__imagexSafetyRetryCount = retryCount;
            const delayMs = retryCount <= 1 ? 1500 : retryCount === 2 ? 5000 : retryCount === 3 ? 15000 : 30000;
            pendingSafetyRetryTimer = window.setTimeout(() => {
              pendingSafetyRetryTimer = null;
              if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
              void get().hydrate(true);
            }, delayMs);
            (pendingSafetyRetryTimer as any)?.unref?.();
          }
        } finally {
          clearTimeout(timeout);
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
      const handleIncomingEvent = async (
        evt: {
          type?: string;
          enabled?: boolean;
          revision?: number;
          allowMusicHubInSafeMode?: boolean;
          entityType?: ContentSafetyEntityType;
          entityIds?: string[];
          state?: ContentSafetyOverrideValue;
        },
        source: 'broadcast' | 'sse',
      ) => {
        if (!evt || typeof evt !== 'object') return;
        const incomingRev = typeof evt.revision === 'number' ? evt.revision : 0;
        const current = get();
        const enabledChanged = typeof evt.enabled === 'boolean' && evt.enabled !== current.enabled;
        const musicPolicyChanged =
          typeof evt.allowMusicHubInSafeMode === 'boolean' &&
          evt.allowMusicHubInSafeMode !== (current.policies.allowMusicHubInSafeMode ?? true);
        if (incomingRev <= current.revision && !enabledChanged && !musicPolicyChanged && evt.type !== 'ready') {
          return;
        }
        // 2nd-tab surgical fast-path via BroadcastChannel for unlocked video/album nsfw/sfw updates
        if (
          source === 'broadcast' &&
          evt.type === 'override_updated' &&
          evt.enabled === false &&
          !current.enabled &&
          !enabledChanged &&
          !musicPolicyChanged &&
          (evt.entityType === 'videos' || evt.entityType === 'albums') &&
          Array.isArray(evt.entityIds) &&
          evt.entityIds.length > 0 &&
          (evt.state === 'nsfw' || evt.state === 'sfw')
        ) {
          const cleanIds = evt.entityIds.map((x) => String(x || '').trim()).filter(Boolean);
          if (cleanIds.length > 0) {
            const patched = applyBucketOverrides(
              current.overrides,
              current.overrideCounts,
              evt.entityType,
              cleanIds,
              evt.state,
            );
            set({
              overrides: patched.overrides,
              overrideCounts: patched.overrideCounts,
              revision: Math.max(current.revision, incomingRev),
            });
            useAppStore.getState?.()?.patchEntityContentSafety?.(evt.entityType, cleanIds, evt.state);
            offlineReconcileSeq++;
            await applyOfflineSafetyBatch(evt.entityType, cleanIds, evt.state === 'nsfw');
            return;
          }
        }
        if (typeof evt.enabled === 'boolean' || typeof evt.allowMusicHubInSafeMode === 'boolean') {
          const wasMusicLocked = selectIsMusicLockedBySafeMode(get());
          const nextEnabled = typeof evt.enabled === 'boolean' ? evt.enabled : current.enabled;
          const nextPolicies =
            typeof evt.allowMusicHubInSafeMode === 'boolean'
              ? { ...current.policies, allowMusicHubInSafeMode: evt.allowMusicHubInSafeMode }
              : current.policies;
          if (typeof evt.enabled === 'boolean') {
            if (evt.enabled) rememberOfflineSafeModeLocked();
            (globalThis as any).__imagexSafeModeLocked = evt.enabled;
            setSafeModeCatalogLocked(evt.enabled);
          }
          set({
            enabled: nextEnabled,
            policies: nextPolicies,
            revision: Math.max(current.revision, incomingRev),
            ...(nextEnabled && typeof evt.enabled === 'boolean'
              ? { offlineAuthorized: false, overrides: createEmptyOverrides(), learnedDomains: {} }
              : {}),
          });
          syncMusicSafetyTransition(wasMusicLocked, selectIsMusicLockedBySafeMode(get()));
          if (typeof evt.enabled === 'boolean' && evt.enabled) {
            await runSafeModeTeardown();
          }
        }
        try {
          const fresh = await backendApi.fetchContentSafetyStatus();
          const beforeEnabled = current.enabled;
          const wasMusicLockedBeforeFresh = selectIsMusicLockedBySafeMode(get());
          applyStatusPayload(fresh);
          syncMusicSafetyTransition(wasMusicLockedBeforeFresh, selectIsMusicLockedBySafeMode(get()));
          if (fresh.enabled) {
            await runSafeModeTeardown();
          } else if (beforeEnabled && !fresh.enabled) {
            await runSafeModeRehydrate();
            await get().loadOverrides();
          } else if (!fresh.enabled) {
            await get().loadOverrides();
          }
        } catch {
          // Ignore transient fetch errors during reconnect
        }
      };

      const ch = getChannel();
      const onBroadcast = (event: MessageEvent) => {
        void handleIncomingEvent(event?.data, 'broadcast');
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
              void handleIncomingEvent(parsed, 'sse');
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

    requestUnlock: async () => {
      const state = get();
      if (!state.enabled) return;
      if (state.pinEnabled) {
        state.openPinModal('unlock');
        return;
      }
      const res = await state.toggleSafeMode(false);
      if (!res.ok && (res.errorCode === 'SAFE_MODE_PIN_REQUIRED' || res.errorCode === 'SAFE_MODE_INVALID_PIN')) {
        get().openPinModal('unlock');
      }
    },

    toggleSafeMode: async (targetEnabled, pin) => {
      try {
        const status = await backendApi.toggleContentSafety(targetEnabled, pin);
        const wasEnabled = get().enabled;
        const wasMusicLocked = selectIsMusicLockedBySafeMode(get());
        applyStatusPayload(status);
        syncMusicSafetyTransition(wasMusicLocked, selectIsMusicLockedBySafeMode(get()));
        set({ pinCooldownUntil: null });
        broadcastSafetyMessage({
          type: 'toggled',
          enabled: status.enabled,
          revision: status.revision,
          allowMusicHubInSafeMode: status.policies?.allowMusicHubInSafeMode ?? true,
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
        const wasMusicLocked = selectIsMusicLockedBySafeMode(get());
        const status = await backendApi.updateContentSafetyConfig(patch);
        applyStatusPayload(status);
        syncMusicSafetyTransition(wasMusicLocked, selectIsMusicLockedBySafeMode(get()));
        set({ pinCooldownUntil: null });
        broadcastSafetyMessage({
          type: 'config_updated',
          enabled: status.enabled,
          revision: status.revision,
          allowMusicHubInSafeMode: status.policies?.allowMusicHubInSafeMode ?? true,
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

    loadOverrides: async (options) => {
      if (get().enabled) {
        set({ overrides: createEmptyOverrides(), learnedDomains: {} });
        return;
      }
      try {
        const data = await backendApi.fetchContentSafetyOverrides();
        if (!get().enabled) {
          const mergedOverrides = { ...createEmptyOverrides(), ...(data.overrides || {}) };
          set({
            overrides: mergedOverrides,
            learnedDomains: data.learnedDomains || {},
          });
          if (!options?.skipOfflineReconcile) {
            void reconcileOfflineSafetyFromCatalog(mergedOverrides).catch(() => {});
          }
        }
      } catch {
        // Ignore if locked mid-flight
      }
    },

    setEntityOverride: async (entityType, entityId, state) => {
      const cleanId = String(entityId || '').trim();
      const isVideoOrAlbum = entityType === 'videos' || entityType === 'albums';
      const isExplicitState = state === 'nsfw' || state === 'sfw';
      const isFastPath = Boolean(cleanId) && !get().enabled && isVideoOrAlbum && isExplicitState;

      let rollbackEntries: BucketRollbackEntry[] = [];
      let prevCount: number | undefined;
      let appSnapshot: AppEntitySafetySnapshot | null = null;

      if (isFastPath) {
        const cur = get();
        const patched = applyBucketOverrides(cur.overrides, cur.overrideCounts, entityType, [cleanId], state);
        rollbackEntries = patched.rollbackEntries;
        prevCount = patched.prevCount;
        appSnapshot = snapshotAppEntitySafety(entityType, [cleanId]);
        set({ overrides: patched.overrides, overrideCounts: patched.overrideCounts });
        useAppStore.getState?.()?.patchEntityContentSafety?.(entityType, [cleanId], state);
      }

      try {
        const res = await backendApi.setContentSafetyOverride(entityType, entityId, state);
        const nextRev = Math.max(get().revision, Number(res.revision || 0));
        const locked = get().enabled;

        if (locked) {
          set({ revision: nextRev });
          if (cleanId && isVideoOrAlbum) {
            offlineReconcileSeq++;
            const targetIsNsfw = state === 'nsfw' || state === 'auto';
            await applyOfflineSafetyBatch(entityType, [cleanId], targetIsNsfw);
          }
          broadcastSafetyMessage({
            type: 'override_updated',
            enabled: true,
            revision: nextRev,
            allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
          });
          await runSafeModeTeardown({
            blockedAlbumIds:
              entityType === 'albums' && (state === 'nsfw' || state === 'auto') ? [entityId] : undefined,
            blockedVideoIds:
              entityType === 'videos' && (state === 'nsfw' || state === 'auto') ? [entityId] : undefined,
            preserveSafeView: true,
          });
          return { ok: true };
        }

        if (isFastPath) {
          rememberBaselineAutoMeta(entityType, appSnapshot);
          set({ revision: nextRev });
          broadcastSafetyMessage({
            type: 'override_updated',
            enabled: false,
            revision: nextRev,
            allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
            entityType,
            entityIds: [cleanId],
            state,
          });
          offlineReconcileSeq++;
          await applyOfflineSafetyBatch(entityType, [cleanId], state === 'nsfw');
          return { ok: true };
        }

        const cur = get();
        const patched = applyBucketOverrides(
          cur.overrides,
          cur.overrideCounts,
          entityType,
          cleanId ? [cleanId] : [],
          state,
        );
        set({
          overrides: patched.overrides,
          overrideCounts: patched.overrideCounts,
          revision: nextRev,
        });
        broadcastSafetyMessage({
          type: 'override_updated',
          enabled: false,
          revision: nextRev,
          allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
        });

        if (state === 'auto' || entityType === 'videoFolders' || entityType === 'albumFolders') {
          if (entityType === 'videos' || entityType === 'videoFolders') {
            await useAppStore.getState?.()?.syncVideos?.();
          } else {
            await useAppStore.getState?.()?.syncAlbums?.();
          }
          if (state === 'auto' && isVideoOrAlbum && cleanId) {
            reconcileAutoBaselineAfterSync(entityType, [cleanId]);
          }
          await reconcileOfflineSafetyFromCatalog(get().overrides).catch(() => {});
        } else {
          await runSafeModeRehydrate();
          await reconcileOfflineSafetyFromCatalog(get().overrides).catch(() => {});
        }
        return { ok: true };
      } catch (err) {
        if (isFastPath && !get().enabled) {
          const cur = get();
          if (rollbackEntries.length > 0) {
            const restoredBucket = { ...(cur.overrides[entityType] || {}) };
            for (const entry of rollbackEntries) {
              if (entry.prev === undefined) {
                delete restoredBucket[entry.key];
              } else {
                restoredBucket[entry.key] = entry.prev;
              }
            }
            set({
              overrides: { ...cur.overrides, [entityType]: restoredBucket },
              overrideCounts:
                prevCount === undefined
                  ? cur.overrideCounts
                  : { ...cur.overrideCounts, [entityType]: prevCount },
            });
          }
          if (appSnapshot) {
            restoreAppEntitySafety(entityType, appSnapshot);
          }
        }
        if (err instanceof ContentSafetyApiError) {
          return { ok: false, errorCode: err.code, message: err.message };
        }
        return { ok: false, errorCode: 'UNKNOWN_ERROR', message: String(err) };
      }
    },

    setEntityOverridesBatch: async (entityType, entityIds, state) => {
      const seen = new Set<string>();
      const cleanIds: string[] = [];
      for (const rawId of entityIds || []) {
        const trimmed = String(rawId || '').trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          cleanIds.push(trimmed);
        }
      }
      if (cleanIds.length === 0) {
        return { ok: true, count: 0 };
      }

      const isVideoOrAlbum = entityType === 'videos' || entityType === 'albums';
      const isExplicitState = state === 'nsfw' || state === 'sfw';
      const isFastPath = !get().enabled && isVideoOrAlbum && isExplicitState;

      let rollbackEntries: BucketRollbackEntry[] = [];
      let prevCount: number | undefined;
      let appSnapshot: AppEntitySafetySnapshot | null = null;

      if (isFastPath) {
        const cur = get();
        const patched = applyBucketOverrides(cur.overrides, cur.overrideCounts, entityType, cleanIds, state);
        rollbackEntries = patched.rollbackEntries;
        prevCount = patched.prevCount;
        appSnapshot = snapshotAppEntitySafety(entityType, cleanIds);
        set({ overrides: patched.overrides, overrideCounts: patched.overrideCounts });
        useAppStore.getState?.()?.patchEntityContentSafety?.(entityType, cleanIds, state);
      }

      try {
        const res = await backendApi.setContentSafetyOverridesBatch(entityType, cleanIds, state);
        const nextRev = Math.max(get().revision, Number(res.revision || 0));
        const locked = get().enabled;

        if (locked) {
          set({ revision: nextRev });
          if (isVideoOrAlbum) {
            offlineReconcileSeq++;
            const targetIsNsfw = state === 'nsfw' || state === 'auto';
            await applyOfflineSafetyBatch(entityType, cleanIds, targetIsNsfw);
          }
          broadcastSafetyMessage({
            type: 'override_updated',
            enabled: true,
            revision: nextRev,
            allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
          });
          await runSafeModeTeardown({
            blockedAlbumIds:
              entityType === 'albums' && (state === 'nsfw' || state === 'auto') ? cleanIds : undefined,
            blockedVideoIds:
              entityType === 'videos' && (state === 'nsfw' || state === 'auto') ? cleanIds : undefined,
            preserveSafeView: true,
          });
          return { ok: true, count: res.count ?? cleanIds.length };
        }

        if (isFastPath) {
          rememberBaselineAutoMeta(entityType, appSnapshot);
          set({ revision: nextRev });
          broadcastSafetyMessage({
            type: 'override_updated',
            enabled: false,
            revision: nextRev,
            allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
            entityType,
            entityIds: cleanIds,
            state,
          });
          offlineReconcileSeq++;
          await applyOfflineSafetyBatch(entityType, cleanIds, state === 'nsfw');
          return { ok: true, count: res.count ?? cleanIds.length };
        }

        const cur = get();
        const patched = applyBucketOverrides(cur.overrides, cur.overrideCounts, entityType, cleanIds, state);
        set({
          overrides: patched.overrides,
          overrideCounts: patched.overrideCounts,
          revision: nextRev,
        });
        broadcastSafetyMessage({
          type: 'override_updated',
          enabled: false,
          revision: nextRev,
          allowMusicHubInSafeMode: get().policies.allowMusicHubInSafeMode ?? true,
        });

        if (state === 'auto' || entityType === 'videoFolders' || entityType === 'albumFolders') {
          if (entityType === 'videos' || entityType === 'videoFolders') {
            await useAppStore.getState?.()?.syncVideos?.();
          } else {
            await useAppStore.getState?.()?.syncAlbums?.();
          }
          if (state === 'auto' && isVideoOrAlbum) {
            reconcileAutoBaselineAfterSync(entityType, cleanIds);
          }
          await reconcileOfflineSafetyFromCatalog(get().overrides).catch(() => {});
        } else {
          await runSafeModeRehydrate();
          await reconcileOfflineSafetyFromCatalog(get().overrides).catch(() => {});
        }
        return { ok: true, count: res.count ?? cleanIds.length };
      } catch (err) {
        if (isFastPath && !get().enabled) {
          const cur = get();
          if (rollbackEntries.length > 0) {
            const restoredBucket = { ...(cur.overrides[entityType] || {}) };
            for (const entry of rollbackEntries) {
              if (entry.prev === undefined) {
                delete restoredBucket[entry.key];
              } else {
                restoredBucket[entry.key] = entry.prev;
              }
            }
            set({
              overrides: { ...cur.overrides, [entityType]: restoredBucket },
              overrideCounts:
                prevCount === undefined
                  ? cur.overrideCounts
                  : { ...cur.overrideCounts, [entityType]: prevCount },
            });
          }
          if (appSnapshot) {
            restoreAppEntitySafety(entityType, appSnapshot);
          }
        }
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
