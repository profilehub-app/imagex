let safeModeEpoch = 0;

export function getSafeModeEpoch(): number {
  return safeModeEpoch;
}

export function bumpSafeModeEpoch(): number {
  safeModeEpoch += 1;
  return safeModeEpoch;
}

export function isSafeModeLocked(): boolean {
  return typeof globalThis !== 'undefined' && (globalThis as any).__imagexSafeModeLocked === true;
}

export function setSafeModeLockedRuntime(locked: boolean): number {
  if (typeof globalThis !== 'undefined') {
    (globalThis as any).__imagexSafeModeLocked = Boolean(locked);
  }
  return bumpSafeModeEpoch();
}
