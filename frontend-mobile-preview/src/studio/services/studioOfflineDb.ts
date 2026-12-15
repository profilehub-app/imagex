/**
 * IMAGEX Studio Offline Persistence Layer (`GAP-A08`, `RT-17`)
 *
 * - IndexedDB database: `imagex_studio_offline_v1`
 * - Stores:
 *   1. `projects`        — autosaved StudioProjectSpec entries
 *   2. `crash_snapshots` — crash recovery ring buffer per project
 *   3. `preferences`     — StudioPerformanceSettings & workspace prefs
 * - Storage Quota Guard (`RT-17`) via `navigator.storage.estimate()`
 * - Graceful in-memory fallback when IndexedDB is unavailable or restricted
 *   (e.g., private browsing, HTTP LAN without secure context, headless tests).
 */

import type {
  StudioPerformanceSettings,
  StudioProjectSpec,
} from '../types/StudioProjectSpec';

export const STUDIO_OFFLINE_DB_NAME = 'imagex_studio_offline_v1';
export const STUDIO_OFFLINE_DB_VERSION = 1;

const STORE_PROJECTS = 'projects';
const STORE_CRASH_SNAPSHOTS = 'crash_snapshots';
const STORE_PREFERENCES = 'preferences';

const MAX_SNAPSHOTS_PER_PROJECT = 5;
const QUOTA_WARNING_RATIO = 0.8;
const QUOTA_CRITICAL_RATIO = 0.92;
const QUOTA_CRITICAL_MIN_BYTES = 20 * 1024 * 1024; // 20 MB

export type StorageBackendKind = 'indexeddb' | 'memory';
export type StorageQuotaLevel = 'ok' | 'warning' | 'critical';

export interface StorageQuotaStatus {
  supported: boolean;
  usageBytes: number;
  quotaBytes: number;
  availableBytes: number;
  usageRatio: number;
  usagePercent: number;
  level: StorageQuotaLevel;
}

export interface AutosavedProjectRecord {
  id: string;
  name: string;
  spec: StudioProjectSpec;
  updatedAt: string;
  savedAtMs: number;
  dirty: boolean;
  serverSyncedAt?: string | null;
}

export interface CrashSnapshotRecord {
  id: string;
  projectId: string;
  reason: string;
  createdAtMs: number;
  spec: StudioProjectSpec;
}

export interface PreferenceRecord<T = unknown> {
  key: string;
  value: T;
  updatedAtMs: number;
}

export interface OfflineStorageStatus {
  backend: StorageBackendKind;
  quota: StorageQuotaStatus;
}

// ============================================================================
// In-Memory Fallback (Private Mode / Restricted HTTP LAN / SSR)
// ============================================================================

class MemoryFallbackStore {
  projects = new Map<string, AutosavedProjectRecord>();
  crashSnapshots = new Map<string, CrashSnapshotRecord>();
  preferences = new Map<string, PreferenceRecord>();
}

const memoryStore = new MemoryFallbackStore();
let cachedDbPromise: Promise<IDBDatabase | null> | null = null;
let activeBackend: StorageBackendKind = 'memory';

function deepClone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function isIndexedDbAvailable(): boolean {
  try {
    return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
  } catch {
    return false;
  }
}

async function openStudioDb(): Promise<IDBDatabase | null> {
  if (!isIndexedDbAvailable()) {
    activeBackend = 'memory';
    return null;
  }
  if (cachedDbPromise) {
    return cachedDbPromise;
  }

  cachedDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = globalThis.indexedDB.open(
        STUDIO_OFFLINE_DB_NAME,
        STUDIO_OFFLINE_DB_VERSION,
      );

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_CRASH_SNAPSHOTS)) {
          const snapStore = db.createObjectStore(STORE_CRASH_SNAPSHOTS, {
            keyPath: 'id',
          });
          snapStore.createIndex('projectId', 'projectId', { unique: false });
          snapStore.createIndex('createdAtMs', 'createdAtMs', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_PREFERENCES)) {
          db.createObjectStore(STORE_PREFERENCES, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          cachedDbPromise = null;
        };
        activeBackend = 'indexeddb';
        resolve(db);
      };

      request.onerror = () => {
        activeBackend = 'memory';
        cachedDbPromise = null;
        resolve(null);
      };

      request.onblocked = () => {
        activeBackend = 'memory';
        resolve(null);
      };
    } catch {
      activeBackend = 'memory';
      cachedDbPromise = null;
      resolve(null);
    }
  });

  return cachedDbPromise;
}

function wrapIdbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

// ============================================================================
// Quota Guard (`RT-17`)
// ============================================================================

export async function checkStorageQuota(): Promise<StorageQuotaStatus> {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.estimate === 'function'
    ) {
      const estimate = await navigator.storage.estimate();
      const usageBytes = typeof estimate.usage === 'number' ? estimate.usage : 0;
      const quotaBytes = typeof estimate.quota === 'number' ? estimate.quota : 0;
      const availableBytes = Math.max(0, quotaBytes - usageBytes);
      const usageRatio = quotaBytes > 0 ? usageBytes / quotaBytes : 0;
      const usagePercent = Math.min(100, Math.round(usageRatio * 100));

      let level: StorageQuotaLevel = 'ok';
      if (
        quotaBytes > 0 &&
        (usageRatio >= QUOTA_CRITICAL_RATIO || availableBytes < QUOTA_CRITICAL_MIN_BYTES)
      ) {
        level = 'critical';
      } else if (quotaBytes > 0 && usageRatio >= QUOTA_WARNING_RATIO) {
        level = 'warning';
      }

      return {
        supported: true,
        usageBytes,
        quotaBytes,
        availableBytes,
        usageRatio,
        usagePercent,
        level,
      };
    }
  } catch {
    // Fall through to unsupported result
  }

  return {
    supported: false,
    usageBytes: 0,
    quotaBytes: 0,
    availableBytes: 0,
    usageRatio: 0,
    usagePercent: 0,
    level: 'ok',
  };
}

export async function getOfflineStorageStatus(): Promise<OfflineStorageStatus> {
  await openStudioDb();
  const quota = await checkStorageQuota();
  return {
    backend: activeBackend,
    quota,
  };
}

// ============================================================================
// Project Autosave
// ============================================================================

export async function saveProjectAutosave(
  spec: StudioProjectSpec,
  options?: { dirty?: boolean; serverSyncedAt?: string | null },
): Promise<{ record: AutosavedProjectRecord; quota: StorageQuotaStatus; backend: StorageBackendKind }> {
  const quota = await checkStorageQuota();
  if (quota.level === 'critical') {
    await pruneOldCrashSnapshots(spec.id, 1);
  }

  const record: AutosavedProjectRecord = {
    id: spec.id,
    name: spec.name,
    spec: deepClone(spec),
    updatedAt: spec.updatedAt,
    savedAtMs: Date.now(),
    dirty: options?.dirty ?? true,
    serverSyncedAt: options?.serverSyncedAt ?? null,
  };

  const db = await openStudioDb();
  if (!db) {
    memoryStore.projects.set(record.id, record);
    return { record, quota, backend: 'memory' };
  }

  try {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    await wrapIdbRequest(tx.objectStore(STORE_PROJECTS).put(record));
    return { record, quota, backend: 'indexeddb' };
  } catch {
    memoryStore.projects.set(record.id, record);
    activeBackend = 'memory';
    return { record, quota, backend: 'memory' };
  }
}

export async function loadProjectAutosave(
  projectId: string,
): Promise<AutosavedProjectRecord | null> {
  const db = await openStudioDb();
  if (!db) {
    const found = memoryStore.projects.get(projectId);
    return found ? deepClone(found) : null;
  }

  try {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const result = await wrapIdbRequest<AutosavedProjectRecord | undefined>(
      tx.objectStore(STORE_PROJECTS).get(projectId),
    );
    return result ? deepClone(result) : null;
  } catch {
    const found = memoryStore.projects.get(projectId);
    return found ? deepClone(found) : null;
  }
}

export async function listAutosavedProjects(): Promise<AutosavedProjectRecord[]> {
  const db = await openStudioDb();
  if (!db) {
    return Array.from(memoryStore.projects.values())
      .map((item) => deepClone(item))
      .sort((a, b) => b.savedAtMs - a.savedAtMs);
  }

  try {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const all = await wrapIdbRequest<AutosavedProjectRecord[]>(
      tx.objectStore(STORE_PROJECTS).getAll(),
    );
    return all.sort((a, b) => b.savedAtMs - a.savedAtMs);
  } catch {
    return Array.from(memoryStore.projects.values())
      .map((item) => deepClone(item))
      .sort((a, b) => b.savedAtMs - a.savedAtMs);
  }
}

export async function deleteProjectAutosave(projectId: string): Promise<void> {
  memoryStore.projects.delete(projectId);
  const db = await openStudioDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    await wrapIdbRequest(tx.objectStore(STORE_PROJECTS).delete(projectId));
  } catch {
    // Ignore storage deletion errors in degraded environments
  }
}

// ============================================================================
// Crash Recovery Snapshots
// ============================================================================

async function listCrashSnapshotsForProject(
  projectId: string,
): Promise<CrashSnapshotRecord[]> {
  const db = await openStudioDb();
  if (!db) {
    return Array.from(memoryStore.crashSnapshots.values())
      .filter((item) => item.projectId === projectId)
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  try {
    const tx = db.transaction(STORE_CRASH_SNAPSHOTS, 'readonly');
    const index = tx.objectStore(STORE_CRASH_SNAPSHOTS).index('projectId');
    const items = await wrapIdbRequest<CrashSnapshotRecord[]>(
      index.getAll(projectId),
    );
    return items.sort((a, b) => b.createdAtMs - a.createdAtMs);
  } catch {
    return Array.from(memoryStore.crashSnapshots.values())
      .filter((item) => item.projectId === projectId)
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }
}

export async function pruneOldCrashSnapshots(
  projectId: string,
  keepCount: number = MAX_SNAPSHOTS_PER_PROJECT,
): Promise<void> {
  const snapshots = await listCrashSnapshotsForProject(projectId);
  if (snapshots.length <= keepCount) return;
  const toDelete = snapshots.slice(keepCount);

  for (const snap of toDelete) {
    memoryStore.crashSnapshots.delete(snap.id);
  }

  const db = await openStudioDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_CRASH_SNAPSHOTS, 'readwrite');
    const store = tx.objectStore(STORE_CRASH_SNAPSHOTS);
    await Promise.all(toDelete.map((snap) => wrapIdbRequest(store.delete(snap.id))));
  } catch {
    // Ignore cleanup errors
  }
}

export async function saveCrashSnapshot(
  spec: StudioProjectSpec,
  reason: string = 'autosave',
): Promise<CrashSnapshotRecord | null> {
  const quota = await checkStorageQuota();
  if (quota.level === 'critical') {
    await pruneOldCrashSnapshots(spec.id, 1);
  }

  const now = Date.now();
  const record: CrashSnapshotRecord = {
    id: `snap_${spec.id}_${now}_${Math.random().toString(36).slice(2, 7)}`,
    projectId: spec.id,
    reason,
    createdAtMs: now,
    spec: deepClone(spec),
  };

  const db = await openStudioDb();
  if (!db) {
    memoryStore.crashSnapshots.set(record.id, record);
    await pruneOldCrashSnapshots(spec.id, MAX_SNAPSHOTS_PER_PROJECT);
    return record;
  }

  try {
    const tx = db.transaction(STORE_CRASH_SNAPSHOTS, 'readwrite');
    await wrapIdbRequest(tx.objectStore(STORE_CRASH_SNAPSHOTS).put(record));
    await pruneOldCrashSnapshots(spec.id, MAX_SNAPSHOTS_PER_PROJECT);
    return record;
  } catch {
    memoryStore.crashSnapshots.set(record.id, record);
    return record;
  }
}

export async function getLatestCrashSnapshot(
  projectId: string,
): Promise<CrashSnapshotRecord | null> {
  const snapshots = await listCrashSnapshotsForProject(projectId);
  return snapshots.length > 0 ? deepClone(snapshots[0]) : null;
}

export async function clearCrashSnapshots(projectId: string): Promise<void> {
  await pruneOldCrashSnapshots(projectId, 0);
}

// ============================================================================
// Performance & Workspace Preferences
// ============================================================================

const PREF_KEY_PERFORMANCE = 'studio_performance_settings';

export async function savePerformancePreferences(
  settings: StudioPerformanceSettings,
): Promise<void> {
  const record: PreferenceRecord<StudioPerformanceSettings> = {
    key: PREF_KEY_PERFORMANCE,
    value: deepClone(settings),
    updatedAtMs: Date.now(),
  };

  const db = await openStudioDb();
  if (!db) {
    memoryStore.preferences.set(record.key, record);
    return;
  }

  try {
    const tx = db.transaction(STORE_PREFERENCES, 'readwrite');
    await wrapIdbRequest(tx.objectStore(STORE_PREFERENCES).put(record));
  } catch {
    memoryStore.preferences.set(record.key, record);
  }
}

export async function loadPerformancePreferences(): Promise<StudioPerformanceSettings | null> {
  const db = await openStudioDb();
  if (!db) {
    const found = memoryStore.preferences.get(PREF_KEY_PERFORMANCE);
    return found ? deepClone(found.value as StudioPerformanceSettings) : null;
  }

  try {
    const tx = db.transaction(STORE_PREFERENCES, 'readonly');
    const found = await wrapIdbRequest<
      PreferenceRecord<StudioPerformanceSettings> | undefined
    >(tx.objectStore(STORE_PREFERENCES).get(PREF_KEY_PERFORMANCE));
    return found ? deepClone(found.value) : null;
  } catch {
    const found = memoryStore.preferences.get(PREF_KEY_PERFORMANCE);
    return found ? deepClone(found.value as StudioPerformanceSettings) : null;
  }
}
