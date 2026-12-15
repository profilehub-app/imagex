/**
 * IMAGEX Studio Timeline Store & Pure NLE Engine (Sprint 2 — Workstream 1)
 *
 * Pure TypeScript implementation (zero mandatory external runtime dependencies;
 * React integration via standard `useSyncExternalStore`):
 * - Atomic, deterministic `applyPatchOps(spec, ops, options)`
 * - Scoped Undo/Redo stack with `scopeCompoundId`
 * - DAG anti-cycle validation (`hasSequenceCycle`) for Nested Sequences (`F17b`)
 * - Full editing tools: Razor/Split (`C`), Ripple Delete, Roll Edit, Slip Edit,
 *   Slide Edit (`U`), Rate Stretch (`R`), Magnetic Snap (`N`), In/Out (`I`/`O`),
 *   Markers (`M`), J-K-L Shuttle (`-4x..-1x, 0, 1x..4x`), selective Paste Attributes,
 *   Adjustment Layers (`B-18`), and Demo Project generator (`B-19`).
 */

import { useSyncExternalStore } from 'react';
import {
  DEFAULT_CLIP_ADJUSTMENT,
  DEFAULT_CLIP_TRANSFORM,
  DEFAULT_PERFORMANCE_SETTINGS,
  STUDIO_SPEC_REVISION,
  type StudioClipSpec,
  type StudioInOutRange,
  type StudioMarkerSpec,
  type StudioPasteAttributesMask,
  type StudioPatchOp,
  type StudioPerformanceSettings,
  type StudioProjectSpec,
  type StudioSequenceSpec,
  type StudioTrackKind,
  type StudioTrackSpec,
  type UndoTransaction,
} from '../types/StudioProjectSpec';

export const US_PER_SEC = 1_000_000;
export const MIN_CLIP_DURATION_US = 33_333; // ~1 frame at 30fps
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 16;
export const MAX_UNDO_HISTORY = 100;

export const SHUTTLE_SPEED_LADDER = [-4, -2, -1, 0, 1, 2, 4] as const;
export type ShuttleRate = (typeof SHUTTLE_SPEED_LADDER)[number];

export type TimelineTool =
  | 'select'
  | 'razor'
  | 'ripple'
  | 'roll'
  | 'slip'
  | 'slide'
  | 'rate_stretch';

export interface DualFramePreviewState {
  mode: 'roll' | 'slip';
  trackId: string;
  leftClipId: string;
  rightClipId?: string;
  frameAUs: number;
  frameBUs: number;
  deltaUs: number;
}

export interface CopiedClipAttributes {
  sourceClipId: string;
  sourceClipName: string;
  transform: StudioClipSpec['transform'];
  opacity: number;
  volume: number;
  speed: number;
  adjustment?: StudioClipSpec['adjustment'];
}

export class SequenceCycleError extends Error {
  public readonly sourceSequenceId: string;
  public readonly targetSequenceId: string;

  constructor(sourceSequenceId: string, targetSequenceId: string) {
    super(
      `Nested sequence cycle detected: "${sourceSequenceId}" -> "${targetSequenceId}" creates a circular reference.`,
    );
    this.name = 'SequenceCycleError';
    this.sourceSequenceId = sourceSequenceId;
    this.targetSequenceId = targetSequenceId;
  }
}

function deepClone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function generateStudioId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// ============================================================================
// DAG Anti-Cycle Validation for Nested Sequences (`F17b`)
// ============================================================================

function buildSequenceAdjacency(
  sequences: StudioSequenceSpec[],
): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const seq of sequences) {
    const edges = new Set<string>();
    for (const track of seq.tracks) {
      for (const clip of track.clips) {
        if (clip.clipKind === 'compound' && clip.nestedSequenceId) {
          edges.add(clip.nestedSequenceId);
        }
      }
    }
    graph.set(seq.id, edges);
  }
  return graph;
}

/**
 * Returns true if adding an edge `parentSequenceId -> childSequenceId`
 * would introduce a cycle (e.g. A -> A or A -> B -> A).
 */
export function hasSequenceCycle(
  sequences: StudioSequenceSpec[],
  parentSequenceId: string,
  childSequenceId: string,
): boolean {
  if (parentSequenceId === childSequenceId) {
    return true;
  }

  const graph = buildSequenceAdjacency(sequences);
  if (!graph.has(parentSequenceId)) {
    graph.set(parentSequenceId, new Set());
  }
  graph.get(parentSequenceId)!.add(childSequenceId);

  // DFS from childSequenceId to check if parentSequenceId is reachable
  const visited = new Set<string>();
  const stack: string[] = [childSequenceId];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === parentSequenceId) {
      return true;
    }
    if (visited.has(current)) continue;
    visited.add(current);

    const neighbors = graph.get(current);
    if (neighbors) {
      for (const next of neighbors) {
        if (!visited.has(next)) {
          stack.push(next);
        }
      }
    }
  }

  return false;
}

/**
 * Validates the entire sequence graph for any cycle, throwing `SequenceCycleError`.
 */
export function validateSequenceGraph(sequences: StudioSequenceSpec[]): void {
  const graph = buildSequenceAdjacency(sequences);
  const state = new Map<string, 0 | 1 | 2>(); // 0 = unvisited, 1 = visiting, 2 = visited

  const dfs = (nodeId: string): void => {
    state.set(nodeId, 1);
    const neighbors = graph.get(nodeId);
    if (neighbors) {
      for (const nextId of neighbors) {
        const nextState = state.get(nextId) ?? 0;
        if (nextState === 1) {
          throw new SequenceCycleError(nodeId, nextId);
        }
        if (nextState === 0) {
          dfs(nextId);
        }
      }
    }
    state.set(nodeId, 2);
  };

  for (const seq of sequences) {
    if ((state.get(seq.id) ?? 0) === 0) {
      dfs(seq.id);
    }
  }
}

// ============================================================================
// Pure Helpers: Sequence Lookup, Timecode, Magnetic Snap, Shuttle
// ============================================================================

export function getActiveSequence(spec: StudioProjectSpec): StudioSequenceSpec {
  const found = spec.sequences.find((s) => s.id === spec.activeSequenceId);
  return found ?? spec.sequences[0];
}

export function getSequenceDurationUs(sequence: StudioSequenceSpec): number {
  let maxEnd = 10 * US_PER_SEC;
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      const end = clip.timelineStartUs + clip.durationUs;
      if (end > maxEnd) maxEnd = end;
    }
  }
  return maxEnd;
}

export function formatTimecode(timeUs: number, fps: number = 30): string {
  const clamped = Math.max(0, Math.round(timeUs));
  const totalSeconds = Math.floor(clamped / US_PER_SEC);
  const remUs = clamped - totalSeconds * US_PER_SEC;
  const frames = Math.floor((remUs / US_PER_SEC) * Math.max(1, fps));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}:${pad(frames)}`;
}

export function stepShuttleRate(
  current: ShuttleRate,
  key: 'j' | 'k' | 'l',
): ShuttleRate {
  if (key === 'k') return 0;
  if (key === 'l') {
    if (current < 0) return 1;
    if (current === 0) return 1;
    if (current === 1) return 2;
    return 4;
  }
  // key === 'j'
  if (current > 0) return -1;
  if (current === 0) return -1;
  if (current === -1) return -2;
  return -4;
}

export interface MagneticSnapResult {
  snappedUs: number;
  didSnap: boolean;
  snapTargetUs: number | null;
}

export function computeMagneticSnap(
  sequence: StudioSequenceSpec,
  candidateUs: number,
  thresholdUs: number,
  options?: { playheadUs?: number; excludeClipId?: string },
): MagneticSnapResult {
  const safeCandidate = Math.max(0, Math.round(candidateUs));
  const targets: number[] = [0];

  if (typeof options?.playheadUs === 'number') {
    targets.push(options.playheadUs);
  }
  if (sequence.inOutRange.enabled) {
    if (sequence.inOutRange.inUs !== null) targets.push(sequence.inOutRange.inUs);
    if (sequence.inOutRange.outUs !== null) targets.push(sequence.inOutRange.outUs);
  }
  for (const marker of sequence.markers) {
    targets.push(marker.timeUs);
  }
  for (const track of sequence.tracks) {
    for (const clip of track.clips) {
      if (clip.id === options?.excludeClipId) continue;
      targets.push(clip.timelineStartUs);
      targets.push(clip.timelineStartUs + clip.durationUs);
    }
  }

  let bestTarget: number | null = null;
  let bestDist = thresholdUs + 1;

  for (const target of targets) {
    const dist = Math.abs(target - safeCandidate);
    if (dist <= thresholdUs && dist < bestDist) {
      bestDist = dist;
      bestTarget = target;
    }
  }

  if (bestTarget !== null) {
    return { snappedUs: bestTarget, didSnap: true, snapTargetUs: bestTarget };
  }
  return { snappedUs: safeCandidate, didSnap: false, snapTargetUs: null };
}

// ============================================================================
// Atomic & Deterministic `applyPatchOps`
// ============================================================================

export interface ApplyPatchOptions {
  nowIso?: string;
}

function sortTrackClips(track: StudioTrackSpec): void {
  track.clips.sort((a, b) => a.timelineStartUs - b.timelineStartUs);
}

function resolveSequence(
  draft: StudioProjectSpec,
  sequenceId?: string,
): StudioSequenceSpec {
  const targetId = sequenceId ?? draft.activeSequenceId;
  const seq = draft.sequences.find((s) => s.id === targetId);
  if (!seq) {
    throw new Error(`Sequence not found: ${targetId}`);
  }
  return seq;
}

function resolveTrack(
  seq: StudioSequenceSpec,
  trackId: string,
): StudioTrackSpec {
  const track = seq.tracks.find((t) => t.id === trackId);
  if (!track) {
    throw new Error(`Track not found: ${trackId}`);
  }
  return track;
}

function applySingleOp(
  draft: StudioProjectSpec,
  op: StudioPatchOp,
  nowIso: string,
): void {
  switch (op.op) {
    case 'sequence_upsert': {
      const incoming = deepClone(op.sequence);
      incoming.updatedAt = nowIso;
      const idx = draft.sequences.findIndex((s) => s.id === incoming.id);
      if (idx >= 0) {
        draft.sequences[idx] = incoming;
      } else {
        draft.sequences.push(incoming);
      }
      validateSequenceGraph(draft.sequences);
      if (op.setActive) {
        draft.activeSequenceId = incoming.id;
      }
      return;
    }

    case 'sequence_remove': {
      if (draft.sequences.length <= 1) {
        throw new Error('Cannot remove the last remaining sequence.');
      }
      draft.sequences = draft.sequences.filter((s) => s.id !== op.sequenceId);
      // Remove any compound clips pointing to deleted sequence
      for (const seq of draft.sequences) {
        for (const track of seq.tracks) {
          track.clips = track.clips.filter(
            (c) => c.nestedSequenceId !== op.sequenceId,
          );
        }
      }
      if (draft.activeSequenceId === op.sequenceId) {
        draft.activeSequenceId = draft.sequences[0].id;
      }
      return;
    }

    case 'sequence_set_active': {
      const target = draft.sequences.find((s) => s.id === op.sequenceId);
      if (!target) {
        throw new Error(`Cannot activate missing sequence: ${op.sequenceId}`);
      }
      draft.activeSequenceId = target.id;
      return;
    }

    case 'track_add': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = deepClone(op.track);
      if (
        typeof op.insertIndex === 'number' &&
        op.insertIndex >= 0 &&
        op.insertIndex <= seq.tracks.length
      ) {
        seq.tracks.splice(op.insertIndex, 0, track);
      } else {
        seq.tracks.push(track);
      }
      seq.tracks.forEach((t, i) => {
        t.order = i;
      });
      seq.updatedAt = nowIso;
      return;
    }

    case 'track_update': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      Object.assign(track, op.patch);
      seq.updatedAt = nowIso;
      return;
    }

    case 'track_remove': {
      const seq = resolveSequence(draft, op.sequenceId);
      seq.tracks = seq.tracks.filter((t) => t.id !== op.trackId);
      seq.tracks.forEach((t, i) => {
        t.order = i;
      });
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_add': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;
      const clip = deepClone(op.clip);
      if (clip.clipKind === 'compound' && clip.nestedSequenceId) {
        if (hasSequenceCycle(draft.sequences, seq.id, clip.nestedSequenceId)) {
          throw new SequenceCycleError(seq.id, clip.nestedSequenceId);
        }
      }
      track.clips.push(clip);
      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_update': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;
      const clip = track.clips.find((c) => c.id === op.clipId);
      if (!clip) return;

      const nextNestedId =
        op.patch.nestedSequenceId !== undefined
          ? op.patch.nestedSequenceId
          : clip.nestedSequenceId;
      const nextKind = op.patch.clipKind ?? clip.clipKind;
      if (nextKind === 'compound' && nextNestedId) {
        if (hasSequenceCycle(draft.sequences, seq.id, nextNestedId)) {
          throw new SequenceCycleError(seq.id, nextNestedId);
        }
      }

      Object.assign(clip, deepClone(op.patch));
      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_split': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;
      const idx = track.clips.findIndex((c) => c.id === op.clipId);
      if (idx < 0) return;

      const clip = track.clips[idx];
      const clipEndUs = clip.timelineStartUs + clip.durationUs;
      const splitUs = Math.round(op.splitTimeUs);

      if (
        splitUs <= clip.timelineStartUs + MIN_CLIP_DURATION_US ||
        splitUs >= clipEndUs - MIN_CLIP_DURATION_US
      ) {
        return;
      }

      const leftDurationUs = splitUs - clip.timelineStartUs;
      const rightDurationUs = clip.durationUs - leftDurationUs;
      const speed = Math.max(MIN_SPEED, clip.speed || 1);
      const leftSourceSpanUs = Math.round(leftDurationUs * speed);
      const splitSourceUs = clip.sourceInUs + leftSourceSpanUs;

      const leftKeyframes = clip.keyframes.filter((kf) => kf.timeUs <= leftDurationUs);
      const rightKeyframes = clip.keyframes
        .filter((kf) => kf.timeUs > leftDurationUs)
        .map((kf) => ({
          ...deepClone(kf),
          id: generateStudioId('kf'),
          timeUs: kf.timeUs - leftDurationUs,
        }));

      const rightClip: StudioClipSpec = {
        ...deepClone(clip),
        id: op.newClipId ?? generateStudioId('clip'),
        timelineStartUs: splitUs,
        durationUs: rightDurationUs,
        sourceInUs: splitSourceUs,
        sourceOutUs: clip.sourceOutUs,
        keyframes: rightKeyframes,
      };

      clip.durationUs = leftDurationUs;
      clip.sourceOutUs = splitSourceUs;
      clip.keyframes = leftKeyframes;

      track.clips.splice(idx + 1, 0, rightClip);
      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_ripple_delete': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;
      const idx = track.clips.findIndex((c) => c.id === op.clipId);
      if (idx < 0) return;

      const removed = track.clips[idx];
      const shiftUs = removed.durationUs;
      const cutPointUs = removed.timelineStartUs + removed.durationUs;

      track.clips.splice(idx, 1);
      for (const c of track.clips) {
        if (c.timelineStartUs >= removed.timelineStartUs) {
          c.timelineStartUs = Math.max(0, c.timelineStartUs - shiftUs);
        }
      }

      if (op.syncLockedTracks !== false) {
        for (const otherTrack of seq.tracks) {
          if (otherTrack.id === track.id || otherTrack.locked || !otherTrack.autoSyncLock) {
            continue;
          }
          for (const c of otherTrack.clips) {
            if (c.timelineStartUs >= cutPointUs) {
              c.timelineStartUs = Math.max(0, c.timelineStartUs - shiftUs);
            }
          }
          sortTrackClips(otherTrack);
        }
      }

      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_move': {
      const seq = resolveSequence(draft, op.sequenceId);
      const fromTrack = resolveTrack(seq, op.fromTrackId);
      const toTrack = resolveTrack(seq, op.toTrackId ?? op.fromTrackId);
      if (fromTrack.locked || toTrack.locked) return;

      const idx = fromTrack.clips.findIndex((c) => c.id === op.clipId);
      if (idx < 0) return;

      const [clip] = fromTrack.clips.splice(idx, 1);
      clip.timelineStartUs = Math.max(0, Math.round(op.newTimelineStartUs));
      toTrack.clips.push(clip);
      sortTrackClips(fromTrack);
      if (toTrack.id !== fromTrack.id) {
        sortTrackClips(toTrack);
      }
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_rate_stretch': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;
      const clip = track.clips.find((c) => c.id === op.clipId);
      if (!clip) return;

      const sourceSpanUs = Math.max(
        MIN_CLIP_DURATION_US,
        clip.sourceOutUs - clip.sourceInUs,
      );
      const minDur = Math.max(
        MIN_CLIP_DURATION_US,
        Math.round(sourceSpanUs / MAX_SPEED),
      );
      const maxDur = Math.round(sourceSpanUs / MIN_SPEED);
      const clampedDurationUs = Math.min(
        maxDur,
        Math.max(minDur, Math.round(op.newDurationUs)),
      );

      if (op.anchor === 'end') {
        const currentEndUs = clip.timelineStartUs + clip.durationUs;
        clip.timelineStartUs = Math.max(0, currentEndUs - clampedDurationUs);
      }
      clip.durationUs = clampedDurationUs;
      clip.speed = Number((sourceSpanUs / clampedDurationUs).toFixed(3));
      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_roll_edit': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;

      const left = track.clips.find((c) => c.id === op.leftClipId);
      const right = track.clips.find((c) => c.id === op.rightClipId);
      if (!left || !right) return;

      const minDelta = -(left.durationUs - MIN_CLIP_DURATION_US);
      const maxDelta = right.durationUs - MIN_CLIP_DURATION_US;
      let delta = Math.max(minDelta, Math.min(maxDelta, Math.round(op.deltaUs)));

      // Clamp against source media bounds if known
      const leftSpeed = Math.max(MIN_SPEED, left.speed || 1);
      const rightSpeed = Math.max(MIN_SPEED, right.speed || 1);

      if (typeof left.sourceDurationUs === 'number' && delta > 0) {
        const maxLeftSourceGrow = Math.max(0, left.sourceDurationUs - left.sourceOutUs);
        delta = Math.min(delta, Math.floor(maxLeftSourceGrow / leftSpeed));
      }
      if (delta < 0) {
        const maxRightSourceGrow = Math.max(0, right.sourceInUs);
        delta = Math.max(delta, -Math.floor(maxRightSourceGrow / rightSpeed));
      }

      if (delta === 0) return;

      left.durationUs += delta;
      left.sourceOutUs = Math.max(
        left.sourceInUs + MIN_CLIP_DURATION_US,
        left.sourceOutUs + Math.round(delta * leftSpeed),
      );

      right.timelineStartUs = Math.max(0, right.timelineStartUs + delta);
      right.durationUs -= delta;
      right.sourceInUs = Math.max(0, right.sourceInUs + Math.round(delta * rightSpeed));

      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_slip_edit': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;

      const clip = track.clips.find((c) => c.id === op.clipId);
      if (!clip) return;

      const spanUs = clip.sourceOutUs - clip.sourceInUs;
      const maxSourceUs = clip.sourceDurationUs ?? clip.sourceOutUs + spanUs;
      let nextIn = Math.round(clip.sourceInUs + op.deltaSourceUs);
      nextIn = Math.max(0, Math.min(maxSourceUs - spanUs, nextIn));

      clip.sourceInUs = nextIn;
      clip.sourceOutUs = nextIn + spanUs;
      seq.updatedAt = nowIso;
      return;
    }

    case 'clip_slide_edit': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.trackId);
      if (track.locked) return;

      sortTrackClips(track);
      const idx = track.clips.findIndex((c) => c.id === op.clipId);
      if (idx < 0) return;

      const clip = track.clips[idx];
      const prev = idx > 0 ? track.clips[idx - 1] : null;
      const next = idx < track.clips.length - 1 ? track.clips[idx + 1] : null;

      let minDelta = -clip.timelineStartUs;
      let maxDelta = Number.POSITIVE_INFINITY;

      if (prev) {
        minDelta = Math.max(minDelta, -(prev.durationUs - MIN_CLIP_DURATION_US));
      }
      if (next) {
        maxDelta = Math.min(maxDelta, next.durationUs - MIN_CLIP_DURATION_US);
      }

      const delta = Math.max(minDelta, Math.min(maxDelta, Math.round(op.deltaUs)));
      if (delta === 0) return;

      clip.timelineStartUs = Math.max(0, clip.timelineStartUs + delta);

      if (prev) {
        const prevSpeed = Math.max(MIN_SPEED, prev.speed || 1);
        prev.durationUs += delta;
        prev.sourceOutUs = Math.max(
          prev.sourceInUs + MIN_CLIP_DURATION_US,
          prev.sourceOutUs + Math.round(delta * prevSpeed),
        );
      }

      if (next) {
        const nextSpeed = Math.max(MIN_SPEED, next.speed || 1);
        next.timelineStartUs = Math.max(0, next.timelineStartUs + delta);
        next.durationUs -= delta;
        next.sourceInUs = Math.max(0, next.sourceInUs + Math.round(delta * nextSpeed));
      }

      sortTrackClips(track);
      seq.updatedAt = nowIso;
      return;
    }

    case 'marker_add': {
      const seq = resolveSequence(draft, op.sequenceId);
      seq.markers.push(deepClone(op.marker));
      seq.markers.sort((a, b) => a.timeUs - b.timeUs);
      seq.updatedAt = nowIso;
      return;
    }

    case 'marker_remove': {
      const seq = resolveSequence(draft, op.sequenceId);
      seq.markers = seq.markers.filter((m) => m.id !== op.markerId);
      seq.updatedAt = nowIso;
      return;
    }

    case 'in_out_set': {
      const seq = resolveSequence(draft, op.sequenceId);
      seq.inOutRange = deepClone(op.inOutRange);
      seq.updatedAt = nowIso;
      return;
    }

    case 'paste_attributes': {
      const seq = resolveSequence(draft, op.sequenceId);
      const track = resolveTrack(seq, op.targetTrackId);
      if (track.locked) return;

      const targetSet = new Set(op.targetClipIds);
      for (const clip of track.clips) {
        if (!targetSet.has(clip.id)) continue;
        if (op.mask.transform) {
          clip.transform = deepClone(op.sourceClip.transform);
        }
        if (op.mask.opacity) {
          clip.opacity = op.sourceClip.opacity;
        }
        if (op.mask.volume) {
          clip.volume = op.sourceClip.volume;
        }
        if (op.mask.speed) {
          const clampedSpeed = Math.min(
            MAX_SPEED,
            Math.max(MIN_SPEED, op.sourceClip.speed),
          );
          const sourceSpan = Math.max(
            MIN_CLIP_DURATION_US,
            clip.sourceOutUs - clip.sourceInUs,
          );
          clip.speed = clampedSpeed;
          clip.durationUs = Math.max(
            MIN_CLIP_DURATION_US,
            Math.round(sourceSpan / clampedSpeed),
          );
        }
        if (op.mask.adjustment && op.sourceClip.adjustment) {
          clip.adjustment = deepClone(op.sourceClip.adjustment);
        }
      }
      seq.updatedAt = nowIso;
      return;
    }

    case 'performance_update': {
      draft.performance = {
        ...draft.performance,
        ...deepClone(op.settings),
      };
      return;
    }
  }
}

/**
 * Atomic, deterministic patch applier.
 * Never mutates `spec`; if any op throws (e.g. `SequenceCycleError`),
 * the entire batch is rolled back.
 */
export function applyPatchOps(
  spec: StudioProjectSpec,
  ops: StudioPatchOp[],
  options?: ApplyPatchOptions,
): StudioProjectSpec {
  if (ops.length === 0) return spec;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const draft = deepClone(spec);

  for (const op of ops) {
    applySingleOp(draft, op, nowIso);
  }

  validateSequenceGraph(draft.sequences);
  draft.updatedAt = nowIso;
  return draft;
}

// ============================================================================
// Project Factories: Empty & Demo Project (`B-19`)
// ============================================================================

export function createEmptyProjectSpec(name: string = 'Projeto sem título'): StudioProjectSpec {
  const nowIso = new Date().toISOString();
  const mainSeqId = 'seq_main';

  return {
    specRevision: STUDIO_SPEC_REVISION,
    id: generateStudioId('proj'),
    name,
    activeSequenceId: mainSeqId,
    sequences: [
      {
        id: mainSeqId,
        name: 'Principal',
        isMain: true,
        width: 1920,
        height: 1080,
        fps: 30,
        sampleRate: 48000,
        tracks: [
          {
            id: 'trk_v1',
            name: 'V1 · Vídeo',
            kind: 'video',
            height: 'M',
            locked: false,
            muted: false,
            solo: false,
            hidden: false,
            autoSyncLock: true,
            order: 0,
            clips: [],
          },
          {
            id: 'trk_a1',
            name: 'A1 · Áudio',
            kind: 'audio',
            height: 'M',
            locked: false,
            muted: false,
            solo: false,
            hidden: false,
            autoSyncLock: true,
            order: 1,
            volume: 1,
            pan: 0,
            clips: [],
          },
        ],
        markers: [],
        inOutRange: { inUs: null, outUs: null, enabled: false },
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    performance: deepClone(DEFAULT_PERFORMANCE_SETTINGS),
    createdAt: nowIso,
    updatedAt: nowIso,
    isDemo: false,
  };
}

/**
 * Generates a complete, ready-to-explore Demo Project (`B-19`) featuring:
 * - Main Sequence + Nested Compound Sequence (`Intro Title Card`, `F17b`)
 * - Video track (V1), Adjustment Layer track (ADJ1, `B-18`), Text track (T1), Audio track (A1)
 * - Timeline markers (`M`) and active In/Out range (`I`/`O`)
 */
export function createDemoProjectSpec(): StudioProjectSpec {
  const nowIso = new Date().toISOString();
  const mainSeqId = 'seq_demo_main';
  const nestedSeqId = 'seq_demo_intro';

  const nestedSequence: StudioSequenceSpec = {
    id: nestedSeqId,
    name: 'Intro Title Card',
    isMain: false,
    width: 1920,
    height: 1080,
    fps: 30,
    sampleRate: 48000,
    tracks: [
      {
        id: 'trk_nested_t1',
        name: 'T1 · Título',
        kind: 'text',
        height: 'M',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: true,
        order: 0,
        clips: [
          {
            id: 'clip_nested_title',
            name: 'IMAGEX Studio Intro',
            clipKind: 'text',
            timelineStartUs: 0,
            durationUs: 3 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 3 * US_PER_SEC,
            sourceDurationUs: 3 * US_PER_SEC,
            speed: 1,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 1,
            volume: 1,
            keyframes: [],
            textStyle: {
              content: 'IMAGEX STUDIO',
              fontFamily: 'Inter',
              fontSize: 72,
              color: '#ffffff',
              align: 'center',
              bold: true,
            },
          },
        ],
      },
    ],
    markers: [],
    inOutRange: { inUs: null, outUs: null, enabled: false },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const mainSequence: StudioSequenceSpec = {
    id: mainSeqId,
    name: 'Demo Principal',
    isMain: true,
    width: 1920,
    height: 1080,
    fps: 30,
    sampleRate: 48000,
    tracks: [
      {
        id: 'trk_demo_adj1',
        name: 'ADJ1 · Cinema Grade',
        kind: 'adjustment',
        height: 'S',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: false,
        order: 0,
        clips: [
          {
            id: 'clip_demo_adj_grade',
            name: 'Warm Contrast LUT',
            clipKind: 'adjustment',
            timelineStartUs: 2 * US_PER_SEC,
            durationUs: 10 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 10 * US_PER_SEC,
            sourceDurationUs: 30 * US_PER_SEC,
            speed: 1,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 0.85,
            volume: 1,
            keyframes: [],
            adjustment: {
              ...DEFAULT_CLIP_ADJUSTMENT,
              contrast: 0.18,
              saturation: 0.12,
              temperature: 0.08,
              vignette: 0.2,
            },
          },
        ],
      },
      {
        id: 'trk_demo_t1',
        name: 'T1 · Legendas',
        kind: 'text',
        height: 'S',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: true,
        order: 1,
        clips: [
          {
            id: 'clip_demo_lower_third',
            name: 'Lower Third · Cena 1',
            clipKind: 'text',
            timelineStartUs: 3.5 * US_PER_SEC,
            durationUs: 4 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 4 * US_PER_SEC,
            sourceDurationUs: 10 * US_PER_SEC,
            speed: 1,
            transform: { ...DEFAULT_CLIP_TRANSFORM, y: 340 },
            opacity: 1,
            volume: 1,
            keyframes: [],
            textStyle: {
              content: 'Editado no IMAGEX Studio',
              fontFamily: 'Inter',
              fontSize: 42,
              color: '#e2e8f0',
              backgroundColor: 'rgba(15, 23, 42, 0.72)',
              align: 'center',
              bold: true,
            },
          },
        ],
      },
      {
        id: 'trk_demo_v1',
        name: 'V1 · Principal',
        kind: 'video',
        height: 'L',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: true,
        order: 2,
        clips: [
          {
            id: 'clip_demo_intro_compound',
            name: 'Intro Title Card (Aninhada)',
            clipKind: 'compound',
            nestedSequenceId: nestedSeqId,
            timelineStartUs: 0,
            durationUs: 3 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 3 * US_PER_SEC,
            sourceDurationUs: 3 * US_PER_SEC,
            speed: 1,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 1,
            volume: 1,
            keyframes: [],
          },
          {
            id: 'clip_demo_v1_a',
            name: 'Abertura_4K_Drone.mp4',
            clipKind: 'media',
            assetId: 'demo_asset_drone',
            timelineStartUs: 3 * US_PER_SEC,
            durationUs: 5 * US_PER_SEC,
            sourceInUs: 1 * US_PER_SEC,
            sourceOutUs: 6 * US_PER_SEC,
            sourceDurationUs: 12 * US_PER_SEC,
            speed: 1,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 1,
            volume: 0.75,
            keyframes: [],
          },
          {
            id: 'clip_demo_v1_b',
            name: 'B-Roll_Cidade_SlowMo.mov',
            clipKind: 'media',
            assetId: 'demo_asset_city',
            timelineStartUs: 8 * US_PER_SEC,
            durationUs: 6 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 4.5 * US_PER_SEC,
            sourceDurationUs: 10 * US_PER_SEC,
            speed: 0.75,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 1,
            volume: 0.5,
            keyframes: [],
          },
        ],
      },
      {
        id: 'trk_demo_a1',
        name: 'A1 · Trilha Sonora',
        kind: 'audio',
        height: 'M',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: true,
        order: 3,
        volume: 0.85,
        pan: 0,
        clips: [
          {
            id: 'clip_demo_bgm',
            name: 'Ambient_Pulse_120bpm.wav',
            clipKind: 'media',
            assetId: 'demo_asset_bgm',
            timelineStartUs: 0,
            durationUs: 14 * US_PER_SEC,
            sourceInUs: 0,
            sourceOutUs: 14 * US_PER_SEC,
            sourceDurationUs: 30 * US_PER_SEC,
            speed: 1,
            transform: deepClone(DEFAULT_CLIP_TRANSFORM),
            opacity: 1,
            volume: 0.8,
            keyframes: [],
          },
        ],
      },
    ],
    markers: [
      {
        id: 'mk_demo_1',
        timeUs: 3 * US_PER_SEC,
        label: 'Beat Drop',
        color: '#22d3ee',
      },
      {
        id: 'mk_demo_2',
        timeUs: 8 * US_PER_SEC,
        label: 'Transição B-Roll',
        color: '#f59e0b',
      },
    ],
    inOutRange: {
      inUs: 0,
      outUs: 14 * US_PER_SEC,
      enabled: true,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    specRevision: STUDIO_SPEC_REVISION,
    id: 'proj_demo_imagex_studio',
    name: 'IMAGEX Studio · Projeto Demo',
    description: 'Projeto demonstrativo com Multi-Timeline, Camada de Ajuste e Marcadores.',
    activeSequenceId: mainSeqId,
    sequences: [mainSequence, nestedSequence],
    performance: deepClone(DEFAULT_PERFORMANCE_SETTINGS),
    createdAt: nowIso,
    updatedAt: nowIso,
    isDemo: true,
  };
}

// ============================================================================
// Reactive Timeline Store (Pure TS + React `useSyncExternalStore` Hook)
// ============================================================================

export interface TimelineStoreState {
  spec: StudioProjectSpec;
  undoStack: UndoTransaction[];
  redoStack: UndoTransaction[];
  activeTool: TimelineTool;
  selectedClipIds: string[];
  selectedTrackId: string | null;
  playheadUs: number;
  isPlaying: boolean;
  shuttleRate: ShuttleRate;
  snapEnabled: boolean;
  zoomPxPerSec: number;
  clipboardAttributes: CopiedClipAttributes | null;
  /** Currently entered compound / nested sequence ID (`null` when editing main sequence). */
  scopeCompoundId: string | null;
  dualFramePreview: DualFramePreviewState | null;
  lastError: string | null;
}

export interface TimelineStore {
  getState: () => TimelineStoreState;
  subscribe: (listener: () => void) => () => void;
  setSpec: (spec: StudioProjectSpec, resetHistory?: boolean) => void;
  dispatchOps: (ops: StudioPatchOp[], label: string) => boolean;
  undo: () => boolean;
  redo: () => boolean;
  canUndo: () => boolean;
  canRedo: () => boolean;
  setActiveTool: (tool: TimelineTool) => void;
  selectClips: (clipIds: string[], trackId?: string | null) => void;
  setPlayheadUs: (timeUs: number) => void;
  setPlaying: (playing: boolean) => void;
  togglePlay: () => void;
  handleShuttleKey: (key: 'j' | 'k' | 'l') => ShuttleRate;
  toggleSnap: () => void;
  setZoomPxPerSec: (pxPerSec: number) => void;
  setDualFramePreview: (preview: DualFramePreviewState | null) => void;
  copyAttributesFromClip: (trackId: string, clipId: string) => boolean;
  pasteAttributesToSelection: (mask: StudioPasteAttributesMask) => boolean;
  addMarkerAtPlayhead: (label?: string, color?: string) => void;
  setInPoint: (timeUs?: number) => void;
  setOutPoint: (timeUs?: number) => void;
  clearInOutRange: () => void;
  addTrack: (kind: StudioTrackKind, name?: string) => void;
  addAdjustmentLayerAtPlayhead: (durationUs?: number) => void;
  enterNestedSequence: (nestedSequenceId: string) => void;
  exitNestedSequence: () => void;
  updatePerformanceSettings: (settings: Partial<StudioPerformanceSettings>) => void;
  clearError: () => void;
}

export function createTimelineStore(
  initialSpec?: StudioProjectSpec,
): TimelineStore {
  const listeners = new Set<() => void>();

  let state: TimelineStoreState = {
    spec: initialSpec ? deepClone(initialSpec) : createDemoProjectSpec(),
    undoStack: [],
    redoStack: [],
    activeTool: 'select',
    selectedClipIds: [],
    selectedTrackId: null,
    playheadUs: 0,
    isPlaying: false,
    shuttleRate: 0,
    snapEnabled: true,
    zoomPxPerSec: 80,
    clipboardAttributes: null,
    scopeCompoundId: null,
    dualFramePreview: null,
    lastError: null,
  };

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (partial: Partial<TimelineStoreState>) => {
    state = { ...state, ...partial };
    emit();
  };

  const getCurrentScopeId = (): string | null => {
    const activeSeq = getActiveSequence(state.spec);
    return activeSeq.isMain ? null : activeSeq.id;
  };

  const store: TimelineStore = {
    getState: () => state,

    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setSpec: (spec, resetHistory = true) => {
      const cloned = deepClone(spec);
      const activeSeq = getActiveSequence(cloned);
      setState({
        spec: cloned,
        undoStack: resetHistory ? [] : state.undoStack,
        redoStack: resetHistory ? [] : state.redoStack,
        selectedClipIds: [],
        selectedTrackId: null,
        playheadUs: 0,
        isPlaying: false,
        shuttleRate: 0,
        scopeCompoundId: activeSeq.isMain ? null : activeSeq.id,
        dualFramePreview: null,
        lastError: null,
      });
    },

    dispatchOps: (ops, label) => {
      if (ops.length === 0) return true;
      try {
        const beforeSpec = state.spec;
        const afterSpec = applyPatchOps(beforeSpec, ops);
        const tx: UndoTransaction = {
          id: generateStudioId('tx'),
          label,
          timestamp: Date.now(),
          scopeCompoundId: getCurrentScopeId(),
          ops: deepClone(ops),
          beforeSpec,
          afterSpec,
        };
        const nextUndo = [...state.undoStack, tx].slice(-MAX_UNDO_HISTORY);
        const activeSeq = getActiveSequence(afterSpec);
        setState({
          spec: afterSpec,
          undoStack: nextUndo,
          redoStack: [],
          scopeCompoundId: activeSeq.isMain ? null : activeSeq.id,
          lastError: null,
        });
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setState({ lastError: message });
        return false;
      }
    },

    canUndo: () => {
      const scope = getCurrentScopeId();
      return state.undoStack.some((tx) => (tx.scopeCompoundId ?? null) === scope);
    },

    canRedo: () => {
      const scope = getCurrentScopeId();
      return state.redoStack.some((tx) => (tx.scopeCompoundId ?? null) === scope);
    },

    undo: () => {
      const scope = getCurrentScopeId();
      let targetIdx = -1;
      for (let i = state.undoStack.length - 1; i >= 0; i--) {
        if ((state.undoStack[i].scopeCompoundId ?? null) === scope) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) return false;

      const tx = state.undoStack[targetIdx];
      const nextUndo = [
        ...state.undoStack.slice(0, targetIdx),
        ...state.undoStack.slice(targetIdx + 1),
      ];
      const nextRedo = [...state.redoStack, tx];
      setState({
        spec: tx.beforeSpec,
        undoStack: nextUndo,
        redoStack: nextRedo,
        lastError: null,
      });
      return true;
    },

    redo: () => {
      const scope = getCurrentScopeId();
      let targetIdx = -1;
      for (let i = state.redoStack.length - 1; i >= 0; i--) {
        if ((state.redoStack[i].scopeCompoundId ?? null) === scope) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) return false;

      const tx = state.redoStack[targetIdx];
      const nextRedo = [
        ...state.redoStack.slice(0, targetIdx),
        ...state.redoStack.slice(targetIdx + 1),
      ];
      const nextUndo = [...state.undoStack, tx];
      setState({
        spec: tx.afterSpec,
        undoStack: nextUndo,
        redoStack: nextRedo,
        lastError: null,
      });
      return true;
    },

    setActiveTool: (tool) => {
      setState({
        activeTool: tool,
        dualFramePreview:
          tool === 'roll' || tool === 'slip' ? state.dualFramePreview : null,
      });
    },

    selectClips: (clipIds, trackId) => {
      setState({
        selectedClipIds: clipIds,
        selectedTrackId: trackId !== undefined ? trackId : state.selectedTrackId,
      });
    },

    setPlayheadUs: (timeUs) => {
      setState({ playheadUs: Math.max(0, Math.round(timeUs)) });
    },

    setPlaying: (playing) => {
      setState({
        isPlaying: playing,
        shuttleRate: playing ? (state.shuttleRate === 0 ? 1 : state.shuttleRate) : 0,
      });
    },

    togglePlay: () => {
      const nextPlaying = !state.isPlaying;
      setState({
        isPlaying: nextPlaying,
        shuttleRate: nextPlaying ? 1 : 0,
      });
    },

    handleShuttleKey: (key) => {
      const nextRate = stepShuttleRate(state.shuttleRate, key);
      setState({
        shuttleRate: nextRate,
        isPlaying: nextRate !== 0,
      });
      return nextRate;
    },

    toggleSnap: () => {
      setState({ snapEnabled: !state.snapEnabled });
    },

    setZoomPxPerSec: (pxPerSec) => {
      const clamped = Math.min(320, Math.max(20, Math.round(pxPerSec)));
      setState({ zoomPxPerSec: clamped });
    },

    setDualFramePreview: (preview) => {
      setState({ dualFramePreview: preview });
    },

    copyAttributesFromClip: (trackId, clipId) => {
      const seq = getActiveSequence(state.spec);
      const track = seq.tracks.find((t) => t.id === trackId);
      const clip = track?.clips.find((c) => c.id === clipId);
      if (!clip) return false;

      setState({
        clipboardAttributes: {
          sourceClipId: clip.id,
          sourceClipName: clip.name,
          transform: deepClone(clip.transform),
          opacity: clip.opacity,
          volume: clip.volume,
          speed: clip.speed,
          adjustment: clip.adjustment ? deepClone(clip.adjustment) : undefined,
        },
      });
      return true;
    },

    pasteAttributesToSelection: (mask) => {
      if (
        !state.clipboardAttributes ||
        !state.selectedTrackId ||
        state.selectedClipIds.length === 0
      ) {
        return false;
      }
      return store.dispatchOps(
        [
          {
            op: 'paste_attributes',
            sourceClip: {
              transform: state.clipboardAttributes.transform,
              opacity: state.clipboardAttributes.opacity,
              volume: state.clipboardAttributes.volume,
              speed: state.clipboardAttributes.speed,
              adjustment: state.clipboardAttributes.adjustment,
            },
            targetTrackId: state.selectedTrackId,
            targetClipIds: state.selectedClipIds,
            mask,
          },
        ],
        'Paste Attributes',
      );
    },

    addMarkerAtPlayhead: (label, color = '#22d3ee') => {
      const seq = getActiveSequence(state.spec);
      const marker: StudioMarkerSpec = {
        id: generateStudioId('mk'),
        timeUs: state.playheadUs,
        label: label ?? `M${seq.markers.length + 1}`,
        color,
      };
      store.dispatchOps([{ op: 'marker_add', marker }], 'Add Marker');
    },

    setInPoint: (timeUs) => {
      const seq = getActiveSequence(state.spec);
      const inUs = Math.max(0, Math.round(timeUs ?? state.playheadUs));
      const outUs =
        seq.inOutRange.outUs !== null && seq.inOutRange.outUs > inUs
          ? seq.inOutRange.outUs
          : null;
      const inOutRange: StudioInOutRange = { inUs, outUs, enabled: true };
      store.dispatchOps([{ op: 'in_out_set', inOutRange }], 'Set In Point');
    },

    setOutPoint: (timeUs) => {
      const seq = getActiveSequence(state.spec);
      const outUs = Math.max(0, Math.round(timeUs ?? state.playheadUs));
      const inUs =
        seq.inOutRange.inUs !== null && seq.inOutRange.inUs < outUs
          ? seq.inOutRange.inUs
          : 0;
      const inOutRange: StudioInOutRange = { inUs, outUs, enabled: true };
      store.dispatchOps([{ op: 'in_out_set', inOutRange }], 'Set Out Point');
    },

    clearInOutRange: () => {
      store.dispatchOps(
        [
          {
            op: 'in_out_set',
            inOutRange: { inUs: null, outUs: null, enabled: false },
          },
        ],
        'Clear In/Out Range',
      );
    },

    addTrack: (kind, name) => {
      const seq = getActiveSequence(state.spec);
      const sameKindCount = seq.tracks.filter((t) => t.kind === kind).length;
      const prefixMap: Record<StudioTrackKind, string> = {
        video: 'V',
        audio: 'A',
        text: 'T',
        adjustment: 'ADJ',
      };
      const track: StudioTrackSpec = {
        id: generateStudioId('trk'),
        name: name ?? `${prefixMap[kind]}${sameKindCount + 1}`,
        kind,
        height: kind === 'adjustment' || kind === 'text' ? 'S' : 'M',
        locked: false,
        muted: false,
        solo: false,
        hidden: false,
        autoSyncLock: kind !== 'adjustment',
        order: seq.tracks.length,
        volume: kind === 'audio' ? 1 : undefined,
        pan: kind === 'audio' ? 0 : undefined,
        clips: [],
      };
      const insertIndex = kind === 'adjustment' ? 0 : seq.tracks.length;
      store.dispatchOps([{ op: 'track_add', track, insertIndex }], `Add ${kind} Track`);
    },

    addAdjustmentLayerAtPlayhead: (durationUs = 5 * US_PER_SEC) => {
      const seq = getActiveSequence(state.spec);
      const ops: StudioPatchOp[] = [];
      let adjTrack = seq.tracks.find((t) => t.kind === 'adjustment' && !t.locked);
      let trackId = adjTrack?.id;

      if (!adjTrack) {
        trackId = generateStudioId('trk_adj');
        const newTrack: StudioTrackSpec = {
          id: trackId,
          name: 'ADJ1 · Adjustment',
          kind: 'adjustment',
          height: 'S',
          locked: false,
          muted: false,
          solo: false,
          hidden: false,
          autoSyncLock: false,
          order: 0,
          clips: [],
        };
        ops.push({ op: 'track_add', track: newTrack, insertIndex: 0 });
      }

      const clip: StudioClipSpec = {
        id: generateStudioId('clip_adj'),
        name: 'Adjustment Layer',
        clipKind: 'adjustment',
        timelineStartUs: state.playheadUs,
        durationUs,
        sourceInUs: 0,
        sourceOutUs: durationUs,
        sourceDurationUs: 60 * US_PER_SEC,
        speed: 1,
        transform: deepClone(DEFAULT_CLIP_TRANSFORM),
        opacity: 1,
        volume: 1,
        keyframes: [],
        adjustment: deepClone(DEFAULT_CLIP_ADJUSTMENT),
      };

      ops.push({ op: 'clip_add', trackId: trackId!, clip });
      if (store.dispatchOps(ops, 'Add Adjustment Layer')) {
        store.selectClips([clip.id], trackId!);
      }
    },

    enterNestedSequence: (nestedSequenceId) => {
      const exists = state.spec.sequences.some((s) => s.id === nestedSequenceId);
      if (!exists) return;
      store.dispatchOps(
        [{ op: 'sequence_set_active', sequenceId: nestedSequenceId }],
        'Enter Nested Sequence',
      );
      setState({
        selectedClipIds: [],
        selectedTrackId: null,
        playheadUs: 0,
        dualFramePreview: null,
      });
    },

    exitNestedSequence: () => {
      const mainSeq =
        state.spec.sequences.find((s) => s.isMain) ?? state.spec.sequences[0];
      if (!mainSeq) return;
      store.dispatchOps(
        [{ op: 'sequence_set_active', sequenceId: mainSeq.id }],
        'Return to Main Sequence',
      );
      setState({
        selectedClipIds: [],
        selectedTrackId: null,
        playheadUs: 0,
        dualFramePreview: null,
      });
    },

    updatePerformanceSettings: (settings) => {
      store.dispatchOps(
        [{ op: 'performance_update', settings }],
        'Update Performance Settings',
      );
    },

    clearError: () => {
      setState({ lastError: null });
    },
  };

  return store;
}

export function useTimelineStore(store: TimelineStore): TimelineStoreState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
