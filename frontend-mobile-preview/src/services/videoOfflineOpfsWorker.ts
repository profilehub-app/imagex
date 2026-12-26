/**
 * Dedicated multiplexed OPFS SyncAccessHandle Web Worker (Safari / iOS 17-26+).
 *
 * Single-owner per downloadId with monotonic `generation` fencing and per-session FIFO queues.
 * Every chunk calls `handle.flush()` before acknowledging `{ type: 'committed', committedBytes }`.
 * Never depends on `fileHandle.move()` (missing in Safari 26): unique filenames
 * `vid_<id>_<uuid>.bin` remain authoritative because records are exposed only after
 * atomic IndexedDB commit.
 */

interface SyncAccessHandleLike {
  getSize?: () => number | Promise<number>;
  truncate(newSize: number): void | Promise<void>;
  write(buffer: ArrayBufferView, options?: { at?: number }): number | Promise<number>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
}

interface SyncWritableFileHandle extends FileSystemFileHandle {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
}

type WorkerRequest =
  | {
      type: 'open';
      id: number;
      downloadId?: string;
      generation?: number;
      dirName: string;
      fileName: string;
      resumeAt?: number;
    }
  | {
      type: 'chunk';
      id: number;
      downloadId?: string;
      generation?: number;
      buffer: ArrayBuffer;
    }
  | {
      type: 'suspend';
      id: number;
      downloadId?: string;
      generation?: number;
    }
  | {
      type: 'close';
      id: number;
      downloadId?: string;
      generation?: number;
    }
  | {
      type: 'abort';
      id: number;
      downloadId?: string;
      generation?: number;
    };

interface WorkerScopeLike {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
}

interface OpfsSession {
  downloadId: string;
  generation: number;
  dir: FileSystemDirectoryHandle | null;
  fileName: string | null;
  handle: SyncAccessHandleLike | null;
  offset: number;
  queue: Promise<void>;
}

const scope = self as unknown as WorkerScopeLike;

const sessions = new Map<string, OpfsSession>();
let nextAutoGeneration = 1;

const LOCK_RETRY_DELAYS_MS = [150, 350];

function getOrCreateSession(downloadId: string): OpfsSession {
  let session = sessions.get(downloadId);
  if (!session) {
    session = {
      downloadId,
      generation: 0,
      dir: null,
      fileName: null,
      handle: null,
      offset: 0,
      queue: Promise.resolve(),
    };
    sessions.set(downloadId, session);
  }
  return session;
}

function isOpfsLockError(err: unknown): boolean {
  const name = (err as { name?: string })?.name || '';
  return name === 'InvalidStateError' || name === 'NoModificationAllowedError';
}

function makeTypedError(name: string, code: string, message: string): Error & { errorCode: string } {
  const err = new Error(message) as Error & { errorCode: string };
  err.name = name;
  err.errorCode = code;
  return err;
}

function serializeError(err: unknown): { message: string; errorName: string; errorCode?: string } {
  const errorObj = err as { name?: string; message?: string; errorCode?: string; code?: string } | null;
  const errorName =
    errorObj && typeof errorObj.name === 'string' ? errorObj.name : '';
  const message =
    err instanceof Error ? err.message : String(err || 'opfs_worker_error');
  let errorCode =
    errorObj && typeof errorObj.errorCode === 'string'
      ? errorObj.errorCode
      : undefined;
  if (!errorCode) {
    if (errorName === 'InvalidStateError' || errorName === 'NoModificationAllowedError') {
      errorCode = 'OPFS_LOCKED';
    } else if (message === 'opfs_unavailable' || message === 'sync_access_handle_unavailable') {
      errorCode = 'OPFS_CAPABILITY';
    }
  }
  return { message, errorName, errorCode };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeSessionHandleQuietly(session: OpfsSession): Promise<void> {
  if (!session.handle) return;
  const h = session.handle;
  session.handle = null;
  try {
    await h.close();
  } catch {
    // Ignore close errors during cleanup.
  }
}

async function removeSessionFileQuietly(session: OpfsSession): Promise<void> {
  if (!session.dir || !session.fileName) return;
  const dir = session.dir;
  const name = session.fileName;
  session.fileName = null;
  try {
    await dir.removeEntry(name);
  } catch {
    // File may not exist or was already cleaned up.
  }
}

function assertGeneration(session: OpfsSession, reqGeneration?: number): void {
  if (typeof reqGeneration === 'number' && reqGeneration !== session.generation) {
    throw makeTypedError('InvalidStateError', 'STALE_GENERATION', 'opfs_stale_generation');
  }
}

async function openSyncAccessHandleWithRetry(
  fileHandle: SyncWritableFileHandle,
): Promise<SyncAccessHandleLike> {
  if (typeof fileHandle.createSyncAccessHandle !== 'function') {
    throw makeTypedError('NotSupportedError', 'OPFS_CAPABILITY', 'sync_access_handle_unavailable');
  }
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await fileHandle.createSyncAccessHandle();
    } catch (err) {
      lastErr = err;
      if (!isOpfsLockError(err) || attempt >= LOCK_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleep(LOCK_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr ?? makeTypedError('InvalidStateError', 'OPFS_LOCKED', 'opfs_locked');
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  const downloadId =
    typeof msg.downloadId === 'string' && msg.downloadId.trim() ? msg.downloadId : 'default';
  const session = getOrCreateSession(downloadId);

  session.queue = session.queue.then(async () => {
    try {
      if (msg.type === 'open') {
        const requestedGen =
          typeof msg.generation === 'number' && Number.isFinite(msg.generation) && msg.generation > 0
            ? Math.floor(msg.generation)
            : nextAutoGeneration++;
        if (session.generation > 0 && requestedGen < session.generation) {
          throw makeTypedError('InvalidStateError', 'STALE_GENERATION', 'opfs_stale_generation');
        }
        await closeSessionHandleQuietly(session);
        session.generation = requestedGen;
        if (requestedGen >= nextAutoGeneration) {
          nextAutoGeneration = requestedGen + 1;
        }

        const storage = navigator.storage as (StorageManager & {
          getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        }) | undefined;
        if (!storage || typeof storage.getDirectory !== 'function') {
          throw makeTypedError('NotSupportedError', 'OPFS_CAPABILITY', 'opfs_unavailable');
        }
        const root = await storage.getDirectory();
        const dir = await root.getDirectoryHandle(msg.dirName, { create: true });

        let createdFileName: string | null = null;
        let localHandle: SyncAccessHandleLike | null = null;
        const resumeAt =
          typeof msg.resumeAt === 'number' && Number.isFinite(msg.resumeAt) && msg.resumeAt > 0
            ? Math.floor(msg.resumeAt)
            : 0;
        try {
          const fileHandle = (await dir.getFileHandle(msg.fileName, {
            create: true,
          })) as SyncWritableFileHandle;
          createdFileName = msg.fileName;
          localHandle = await openSyncAccessHandleWithRetry(fileHandle);
          if (resumeAt > 0) {
            if (typeof localHandle.getSize === 'function') {
              const currentSize = await localHandle.getSize();
              if (currentSize < resumeAt) {
                throw makeTypedError(
                  'InvalidStateError',
                  'OPFS_RESUME_SIZE_MISMATCH',
                  'opfs_resume_size_mismatch',
                );
              }
              if (currentSize > resumeAt) {
                await localHandle.truncate(resumeAt);
              }
            }
            session.offset = resumeAt;
          } else {
            await localHandle.truncate(0);
            session.offset = 0;
          }
          session.dir = dir;
          session.fileName = msg.fileName;
          session.handle = localHandle;
          localHandle = null;
          createdFileName = null;
        } catch (openErr) {
          if (localHandle) {
            try {
              await localHandle.close();
            } catch {
              // Ignore close error on open failure.
            }
          }
          if (createdFileName && resumeAt === 0 && !isOpfsLockError(openErr)) {
            try {
              await dir.removeEntry(createdFileName);
            } catch {
              // Ignore cleanup error on open failure.
            }
          }
          throw openErr;
        }
        scope.postMessage({
          type: 'opened',
          id: msg.id,
          downloadId,
          generation: session.generation,
          committedBytes: session.offset,
        });
        return;
      }

      if (msg.type === 'chunk') {
        assertGeneration(session, msg.generation);
        if (!session.handle) {
          throw makeTypedError('InvalidStateError', 'OPFS_LOCKED', 'opfs_handle_not_open');
        }
        const handle = session.handle;
        const bytes = new Uint8Array(msg.buffer);
        let writtenTotal = 0;
        while (writtenTotal < bytes.byteLength) {
          const view = writtenTotal === 0 ? bytes : bytes.subarray(writtenTotal);
          const written = await handle.write(view, { at: session.offset });
          if (typeof written === 'number' && written <= 0) {
            throw new Error('opfs_short_write');
          }
          const step = typeof written === 'number' ? written : view.byteLength;
          session.offset += step;
          writtenTotal += step;
        }
        await handle.flush();
        scope.postMessage({
          type: 'committed',
          id: msg.id,
          downloadId,
          generation: session.generation,
          committedBytes: session.offset,
          received: session.offset,
        });
        return;
      }

      if (msg.type === 'suspend') {
        assertGeneration(session, msg.generation);
        if (session.handle) {
          await session.handle.flush();
          await closeSessionHandleQuietly(session);
        }
        const committedBytes = session.offset;
        // Preserve partial file on disk; drop only the active handle/session entry.
        if (sessions.get(downloadId) === session) {
          sessions.delete(downloadId);
        }
        scope.postMessage({
          type: 'suspended',
          id: msg.id,
          downloadId,
          generation: session.generation,
          committedBytes,
          received: committedBytes,
        });
        return;
      }

      if (msg.type === 'close') {
        assertGeneration(session, msg.generation);
        if (!session.handle) {
          throw makeTypedError('InvalidStateError', 'OPFS_LOCKED', 'opfs_handle_not_open');
        }
        await session.handle.flush();
        await closeSessionHandleQuietly(session);
        const committedBytes = session.offset;
        session.fileName = null;
        if (sessions.get(downloadId) === session) {
          sessions.delete(downloadId);
        }
        scope.postMessage({
          type: 'closed',
          id: msg.id,
          downloadId,
          generation: session.generation,
          committedBytes,
          received: committedBytes,
        });
        return;
      }

      if (msg.type === 'abort') {
        assertGeneration(session, msg.generation);
        await closeSessionHandleQuietly(session);
        await removeSessionFileQuietly(session);
        if (sessions.get(downloadId) === session) {
          sessions.delete(downloadId);
        }
        scope.postMessage({
          type: 'aborted',
          id: msg.id,
          downloadId,
          generation: session.generation,
        });
      }
    } catch (err) {
      const serialized = serializeError(err);
      const isStale = serialized.errorCode === 'STALE_GENERATION';
      if (!isStale) {
        await closeSessionHandleQuietly(session);
        // Preserve partial OPFS bytes on chunk/close/suspend errors so Pause/transient drops can resume cleanly.
        if (msg.type === 'abort') {
          await removeSessionFileQuietly(session);
        }
        if (msg.type === 'abort' || msg.type === 'close' || msg.type === 'suspend') {
          if (sessions.get(downloadId) === session) {
            sessions.delete(downloadId);
          }
        }
      }
      scope.postMessage({
        type: 'error',
        id: msg.id,
        downloadId,
        generation: session.generation,
        message: serialized.message,
        errorName: serialized.errorName,
        errorCode: serialized.errorCode,
      });
    }
  });
};
