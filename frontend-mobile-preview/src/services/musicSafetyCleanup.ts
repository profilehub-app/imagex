// Kept independent of the music stores so modules can register during startup.
type Cleanup = () => void;
const cleanups = new Set<Cleanup>();
let generation = 0;

export function getMusicSafetyGeneration(): number {
  return generation;
}

export function advanceMusicSafetyGeneration(): number {
  generation += 1;
  return generation;
}

export function registerMusicSafetyCleanup(fn: Cleanup): () => void {
  cleanups.add(fn);
  return () => { cleanups.delete(fn); };
}

export function runRegisteredMusicCleanups(): void {
  for (const cleanup of Array.from(cleanups)) {
    try {
      cleanup();
    } catch {
      // Continue tearing down the other subsystems.
    }
  }
}
