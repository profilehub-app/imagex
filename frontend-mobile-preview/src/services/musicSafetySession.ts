/**
 * Central Safe Mode teardown registry for the Music subsystem (Plan 3 §4.3 & §10.4).
 *
 * Called synchronously inside `runSafeModeTeardown()` BEFORE its first `await`.
 * Never purges deliberate user offline downloads in `imagex_music_offline_v1`.
 */

import { rememberMusicAccess } from './musicApi';
import { resetMusicCatalogClientSession } from './musicCatalogApi';
import { clearMusicNavigationMemory } from './musicNavigation';
import { clearPreResolvedMediaCache } from './musicPlaybackResilience';
import { resetListeningEventSession } from './musicListeningEvents';
import { useMusicStore } from '../store/useMusicStore';
import { useMusicPlayerStore } from '../store/useMusicPlayerStore';

type CleanupFn = () => void;

const registeredCleanups = new Set<CleanupFn>();
let musicSafetyGeneration = 0;

export function getMusicSafetyGeneration(): number {
  return musicSafetyGeneration;
}

export function registerMusicSafetyCleanup(fn: CleanupFn): () => void {
  registeredCleanups.add(fn);
  return () => {
    registeredCleanups.delete(fn);
  };
}

/**
 * Synchronous teardown invoked when Safe Mode locks.
 * Increments generation, locks & clears transient catalog cache, resets RAM state,
 * and invokes every registered cleanup (audio decks, Web Audio graph, PiP, SSE, timers).
 */
export function runMusicSafetyTeardown(): number {
  musicSafetyGeneration += 1;

  // 1. Lock transient discovery cache, cancel in-flight catalog promises, and mark offline access denied
  try {
    rememberMusicAccess(403);
  } catch {
    // Best-effort
  }
  try {
    resetMusicCatalogClientSession(true);
  } catch {
    // Best-effort
  }

  // 2. Invoke all subsystem cleanups (audio engine, Dual-Deck, PiP, Connect/Jam SSE, theme-color)
  for (const fn of Array.from(registeredCleanups)) {
    try {
      fn();
    } catch {
      // Never allow one cleanup error to block others
    }
  }

  // 3. Wipe sensitive RAM state in player & library stores (never touches IDB downloads)
  try {
    useMusicPlayerStore.getState().resetForSafeMode();
  } catch {
    // Best-effort
  }
  try {
    clearPreResolvedMediaCache();
    resetListeningEventSession();
  } catch {
    // Best-effort
  }
  try {
    useMusicStore.getState().resetSensitiveRamState();
  } catch {
    // Best-effort
  }

  // 4. Clear route scroll memory
  clearMusicNavigationMemory();

  return musicSafetyGeneration;
}

export function unlockMusicSafetySession(): void {
  try {
    resetMusicCatalogClientSession(false);
  } catch {
    // Best-effort
  }
}
