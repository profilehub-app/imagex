/**
 * Dedicated OPFS SyncAccessHandle Web Worker for Safari / iOS 17-18.
 *
 * `FileSystemFileHandle.createWritable()` shipped in Safari 26+. Older iOS versions
 * support OPFS only via `createSyncAccessHandle()` inside a dedicated Worker.
 * Uses local minimal interfaces so `tsconfig.json` doesn't need global `WebWorker` lib.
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
  | { type: 'open'; id: number; dirName: string; fileName: string; resumeAt?: number }
  | { type: 'chunk'; id: number; buffer: ArrayBuffer }
  | { type: 'close'; id: number }
  | { type: 'abort'; id: number };

interface WorkerScopeLike {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
}

const scope = self as unknown as WorkerScopeLike;

let activeDir: FileSystemDirectoryHandle | null = null;
let activeFileName: string | null = null;
let activeHandle: SyncAccessHandleLike | null = null;
let offset = 0;

async function closeQuietly(): Promise<void> {
  if (activeHandle) {
    const h = activeHandle;
    activeHandle = null;
    try {
      await h.close();
    } catch {
      // Ignore close error during cleanup.
    }
  }
}

async function removeQuietly(): Promise<void> {
  if (activeDir && activeFileName) {
    const dir = activeDir;
    const name = activeFileName;
    activeFileName = null;
    try {
      await dir.removeEntry(name);
    } catch {
      // File may not exist or was already cleaned up.
    }
  }
}

let queue: Promise<void> = Promise.resolve();

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  queue = queue.then(async () => {
    try {
      if (msg.type === 'open') {
        await closeQuietly();
        const storage = navigator.storage as (StorageManager & {
          getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        }) | undefined;
        if (!storage || typeof storage.getDirectory !== 'function') {
          throw new Error('opfs_unavailable');
        }
        const root = await storage.getDirectory();
        const dir = await root.getDirectoryHandle(msg.dirName, { create: true });
        let createdFileName: string | null = null;
        let localHandle: SyncAccessHandleLike | null = null;
        try {
          const fileHandle = (await dir.getFileHandle(msg.fileName, {
            create: true,
          })) as SyncWritableFileHandle;
          createdFileName = msg.fileName;
          if (typeof fileHandle.createSyncAccessHandle !== 'function') {
            throw new Error('sync_access_handle_unavailable');
          }
          localHandle = await fileHandle.createSyncAccessHandle();
          const resumeAt =
            typeof msg.resumeAt === 'number' && Number.isFinite(msg.resumeAt) && msg.resumeAt > 0
              ? Math.floor(msg.resumeAt)
              : 0;
          if (resumeAt > 0) {
            if (typeof localHandle.getSize === 'function') {
              const currentSize = await localHandle.getSize();
              if (currentSize < resumeAt) {
                throw new Error('opfs_resume_size_mismatch');
              }
              if (currentSize > resumeAt) {
                await localHandle.truncate(resumeAt);
              }
            }
            offset = resumeAt;
          } else {
            await localHandle.truncate(0);
            offset = 0;
          }
          activeDir = dir;
          activeFileName = msg.fileName;
          activeHandle = localHandle;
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
          if (createdFileName && !(typeof msg.resumeAt === 'number' && msg.resumeAt > 0)) {
            try {
              await dir.removeEntry(createdFileName);
            } catch {
              // Ignore cleanup error on open failure.
            }
          }
          throw openErr;
        }
        scope.postMessage({ type: 'opened', id: msg.id });
        return;
      }

      if (msg.type === 'chunk') {
        if (!activeHandle) throw new Error('opfs_handle_not_open');
        const bytes = new Uint8Array(msg.buffer);
        let writtenTotal = 0;
        while (writtenTotal < bytes.byteLength) {
          const view =
            writtenTotal === 0 ? bytes : bytes.subarray(writtenTotal);
          const written = await activeHandle.write(view, { at: offset });
          if (typeof written === 'number' && written <= 0) {
            throw new Error('opfs_short_write');
          }
          const step = typeof written === 'number' ? written : view.byteLength;
          offset += step;
          writtenTotal += step;
        }
        scope.postMessage({ type: 'ack', id: msg.id, received: offset });
        return;
      }

      if (msg.type === 'close') {
        if (!activeHandle) throw new Error('opfs_handle_not_open');
        await activeHandle.flush();
        await closeQuietly();
        activeFileName = null;
        scope.postMessage({ type: 'closed', id: msg.id, received: offset });
        return;
      }

      if (msg.type === 'abort') {
        await closeQuietly();
        await removeQuietly();
        scope.postMessage({ type: 'aborted', id: msg.id });
      }
    } catch (err) {
      await closeQuietly();
      // Preserve partial OPFS bytes on chunk/close error so Pause/transient drops can resume cleanly.
      if (msg.type === 'abort') {
        await removeQuietly();
      }
      scope.postMessage({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err || 'opfs_worker_error'),
      });
    }
  });
};
