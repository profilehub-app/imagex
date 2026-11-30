type ExternalRuntime = {
  sendMessage: (id: string, message: { type: string }, callback: () => void) => void;
};

let extensionId: string | undefined;

export function configureConnectorSessionCache(id: string): void {
  extensionId = id;
}

export async function clearConnectorSessionCache(): Promise<void> {
  if (typeof window === 'undefined') return;
  const id = extensionId
  const runtime = (window as Window & { chrome?: { runtime?: ExternalRuntime } }).chrome?.runtime;
  if (
    !runtime?.sendMessage || !id ||
    !['127.0.0.1', 'localhost'].includes(window.location.hostname)
  ) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, 800);
    try {
      runtime.sendMessage(id, { type: 'CLEAR_SAFE_MODE_CACHE' }, () => finish());
    } catch {
      finish();
    }
  });
}
