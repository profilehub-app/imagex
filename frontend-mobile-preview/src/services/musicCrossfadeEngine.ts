/**
 * Dual-Deck Crossfade, Gapless & Sleep-Timer Fade Engine (Phase 10 / U6 — Plan 3 §4.2).
 *
 * Pure decision & curve math separated from DOM audio elements for deterministic unit testing.
 */

import type { MusicConnectMode, MusicQueueEntry } from '../types/musicHub';

export type CrossfadeBlockReason =
  | 'disabled'
  | 'spoken_content'
  | 'short_track'
  | 'repeat_one'
  | 'gapless_album'
  | 'remote_connect'
  | 'next_not_ready';

export interface CrossfadeEligibilityInput {
  crossfadeSeconds: number;
  gaplessEnabled: boolean;
  currentKind: MusicQueueEntry['kind'];
  nextKind: MusicQueueEntry['kind'] | null;
  currentDurationSec: number | null;
  nextDurationSec: number | null;
  repeat: 'off' | 'all' | 'one';
  connectMode: MusicConnectMode;
  sameAlbumConsecutive: boolean;
  nextReady: boolean;
}

export interface CrossfadeEligibilityResult {
  allowed: boolean;
  effectiveSeconds: number;
  reason: CrossfadeBlockReason | null;
}

/**
 * Evaluate all Plan 3 §4.2 crossfade inhibition rules:
 * - Automatically inhibited on podcasts/audiobooks (spoken audio)
 * - Automatically inhibited on short tracks (< 30s)
 * - Automatically inhibited on repeat === 'one'
 * - Automatically inhibited on consecutive album tracks when Gapless is active
 * - Automatically inhibited while remote-controlling another Connect device
 * - Automatically inhibited if Deck B has not pre-buffered the next track
 */
export function evaluateCrossfadeEligibility(
  input: CrossfadeEligibilityInput,
): CrossfadeEligibilityResult {
  if (!Number.isFinite(input.crossfadeSeconds) || input.crossfadeSeconds <= 0) {
    return { allowed: false, effectiveSeconds: 0, reason: 'disabled' };
  }
  if (input.connectMode === 'remote_controlling') {
    return { allowed: false, effectiveSeconds: 0, reason: 'remote_connect' };
  }
  if (input.repeat === 'one') {
    return { allowed: false, effectiveSeconds: 0, reason: 'repeat_one' };
  }
  if (input.currentKind !== 'song' || (input.nextKind !== null && input.nextKind !== 'song')) {
    return { allowed: false, effectiveSeconds: 0, reason: 'spoken_content' };
  }
  if (
    (input.currentDurationSec !== null && input.currentDurationSec < 30) ||
    (input.nextDurationSec !== null && input.nextDurationSec < 30)
  ) {
    return { allowed: false, effectiveSeconds: 0, reason: 'short_track' };
  }
  if (input.sameAlbumConsecutive && input.gaplessEnabled) {
    return { allowed: false, effectiveSeconds: 0, reason: 'gapless_album' };
  }
  if (!input.nextReady) {
    return { allowed: false, effectiveSeconds: 0, reason: 'next_not_ready' };
  }

  const maxAllowed =
    input.currentDurationSec !== null
      ? Math.min(8, input.crossfadeSeconds, input.currentDurationSec * 0.25)
      : Math.min(8, input.crossfadeSeconds);

  return {
    allowed: maxAllowed >= 0.5,
    effectiveSeconds: Math.max(0, maxAllowed),
    reason: maxAllowed >= 0.5 ? null : 'short_track',
  };
}

/**
 * Equal-power crossfade curve: outGain^2 + inGain^2 === 1.0 across t in [0, 1].
 */
export function computeEqualPowerGains(progress01: number): { outGain: number; inGain: number } {
  const t = Math.max(0, Math.min(1, progress01));
  const angle = t * (Math.PI / 2);
  return {
    outGain: Math.cos(angle),
    inGain: Math.sin(angle),
  };
}

/**
 * Smooth cosine fade-out for the final `fadeWindowSec` (default 3s) of Sleep Timer.
 */
export function computeSleepFadeGain(remainingSec: number, fadeWindowSec = 3): number {
  if (!Number.isFinite(remainingSec)) return 1;
  if (remainingSec <= 0) return 0;
  if (remainingSec >= fadeWindowSec) return 1;
  const ratio = remainingSec / fadeWindowSec;
  return 0.5 * (1 - Math.cos(Math.PI * ratio));
}

/**
 * Lead time before track end to pre-buffer the standby deck (Gapless + Crossfade ready).
 */
export function shouldStartPreloadDeckB(remainingSec: number, crossfadeSeconds: number): boolean {
  if (!Number.isFinite(remainingSec) || remainingSec <= 0) return false;
  const lead = Math.max(8, Math.min(15, crossfadeSeconds + 4));
  return remainingSec <= lead;
}
