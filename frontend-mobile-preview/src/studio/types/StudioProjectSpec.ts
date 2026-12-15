import type { ColorGradeSpec } from './colorGradingTypes';

/**
 * IMAGEX Studio Project Specification — Revision 1.8
 *
 * Canonical TypeScript contract for:
 * - Multi-Timeline & Nested Sequences (`F17b`, DAG-validated)
 * - Multi-Track NLE Timeline (video, audio, text, adjustment layers `B-18`)
 * - Atomic Patch Operations (`StudioPatchOp`) & Scoped Undo/Redo (`UndoTransaction`)
 * - Performance Profiles & Device-Aware Settings (`StudioPerformanceSettings`)
 */

export const STUDIO_SPEC_REVISION = '1.8' as const;
export type StudioSpecRevision = typeof STUDIO_SPEC_REVISION;

export type StudioTrackKind = 'video' | 'audio' | 'text' | 'adjustment';
export type StudioTrackHeight = 'S' | 'M' | 'L';
export type StudioClipKind = 'media' | 'compound' | 'adjustment' | 'text';

export type StudioEasingType =
  | 'linear'
  | 'ease_in'
  | 'ease_out'
  | 'ease_in_out'
  | 'bezier'
  | 'hold';

export interface StudioKeyframeSpec {
  id: string;
  /** Time offset in microseconds relative to the clip start (`0..durationUs`). */
  timeUs: number;
  /** Animated property path (e.g. `transform.x`, `transform.scaleX`, `opacity`, `volume`). */
  property: string;
  value: number;
  easing?: StudioEasingType;
  bezier?: [number, number, number, number];
}

export interface StudioClipTransform {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
  anchorX: number;
  anchorY: number;
}

export interface StudioClipAdjustment {
  brightness: number;
  contrast: number;
  saturation: number;
  exposure: number;
  temperature: number;
  vignette: number;
  lutId?: string | null;
}

export interface StudioClipTextStyle {
  content: string;
  fontFamily: string;
  fontSize: number;
  color: string;
  backgroundColor?: string;
  align?: 'left' | 'center' | 'right';
  bold?: boolean;
  italic?: boolean;
}

export interface StudioClipSpec {
  id: string;
  name: string;
  clipKind: StudioClipKind;
  assetId?: string | null;
  nestedSequenceId?: string | null;
  /** Start timestamp on the sequence timeline in microseconds. */
  timelineStartUs: number;
  /** Duration on the sequence timeline in microseconds. */
  durationUs: number;
  /** Source media in-point in microseconds. */
  sourceInUs: number;
  /** Source media out-point in microseconds. */
  sourceOutUs: number;
  /** Optional total duration of the underlying source asset in microseconds. */
  sourceDurationUs?: number;
  /** Playback speed multiplier (`1.0` = normal, `0.5` = half, `2.0` = double). */
  speed: number;
  transform: StudioClipTransform;
  /** Normalized opacity `0..1`. */
  opacity: number;
  /** Linear gain multiplier `0..2` (`1.0` = 0 dB). */
  volume: number;
  muted?: boolean;
  keyframes: StudioKeyframeSpec[];
  adjustment?: StudioClipAdjustment;
  textStyle?: StudioClipTextStyle;
  colorTag?: string;
  /** True when the referenced source asset cannot be resolved locally or remotely. */
  isOffline?: boolean;
  offlineReason?: string;
  linkedClipId?: string | null;
  /** Sprint 3: Full Color Grading Pro specification (HSL 8ch, Wheels, Curves, .cube LUT, Color Match). */
  colorGrade?: ColorGradeSpec;
  /** Sprint 3: Vidstab 2-pass stabilization reference & transform options. */
  stabilize?: {
    enabled: boolean;
    stabId?: string;
    trfPath?: string;
    smoothing?: number;
    zoom?: number;
    optzoom?: number;
    crop?: 'keep' | 'black';
    tripod?: boolean;
    unsharp?: boolean;
  };
  /** Sprint 3: Speed Ramp, Optical Flow, Motion Blur, Deflicker, Denoise & Enhancer config. */
  restorationSpeed?: Record<string, unknown>;
  /** Sprint 3: 1-Euro smoothed motion tracking keyframes anchored to this clip. */
  motionTrack?: {
    trackId: string;
    mode: 'point' | 'region' | 'planar';
    keyframes: Array<{ timeUs: number; x: number; y: number; confidence?: number }>;
  };
  metadata?: Record<string, unknown>;
}

export interface StudioTrackSpec {
  id: string;
  name: string;
  kind: StudioTrackKind;
  height: StudioTrackHeight;
  locked: boolean;
  muted: boolean;
  solo: boolean;
  hidden: boolean;
  autoSyncLock: boolean;
  order: number;
  volume?: number;
  pan?: number;
  clips: StudioClipSpec[];
}

export interface StudioMarkerSpec {
  id: string;
  timeUs: number;
  label: string;
  color: string;
  comment?: string;
  clipId?: string | null;
}

export interface StudioInOutRange {
  inUs: number | null;
  outUs: number | null;
  enabled: boolean;
}

export interface StudioSequenceSpec {
  id: string;
  name: string;
  isMain?: boolean;
  width: number;
  height: number;
  fps: number;
  sampleRate: number;
  tracks: StudioTrackSpec[];
  markers: StudioMarkerSpec[];
  inOutRange: StudioInOutRange;
  createdAt: string;
  updatedAt: string;
}

export type StudioPerformanceProfile =
  | 'ultra'
  | 'high'
  | 'balanced'
  | 'performance'
  | 'custom';

export interface StudioPerformanceSettings {
  profile: StudioPerformanceProfile;
  previewResolutionScale: 1 | 0.75 | 0.5 | 0.25;
  previewFpsCap: 60 | 30 | 24 | 15;
  autoProxyEnabled: boolean;
  proxyTier: '1080p' | '720p' | '540p';
  hardwareAccelEnabled: boolean;
  webglEffectsPreview: boolean;
  waveformHighRes: boolean;
  thumbnailScrubCache: boolean;
  maxWorkerThreads: number;
  ramCacheBudgetMb: number;
  diskCacheBudgetMb: number;
  mobileLowPowerMode: boolean;
  mobileMaxActiveTracks: number;
  mobileDisableLiveBlur: boolean;
}

export interface StudioPasteAttributesMask {
  transform?: boolean;
  opacity?: boolean;
  volume?: boolean;
  speed?: boolean;
  adjustment?: boolean;
}

export type StudioPatchOp =
  | {
      op: 'sequence_upsert';
      sequence: StudioSequenceSpec;
      setActive?: boolean;
    }
  | {
      op: 'sequence_remove';
      sequenceId: string;
    }
  | {
      op: 'sequence_set_active';
      sequenceId: string;
    }
  | {
      op: 'track_add';
      sequenceId?: string;
      track: StudioTrackSpec;
      insertIndex?: number;
    }
  | {
      op: 'track_update';
      sequenceId?: string;
      trackId: string;
      patch: Partial<Omit<StudioTrackSpec, 'id' | 'clips'>>;
    }
  | {
      op: 'track_remove';
      sequenceId?: string;
      trackId: string;
    }
  | {
      op: 'clip_add';
      sequenceId?: string;
      trackId: string;
      clip: StudioClipSpec;
    }
  | {
      op: 'clip_update';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      patch: Partial<Omit<StudioClipSpec, 'id'>>;
    }
  | {
      op: 'clip_split';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      splitTimeUs: number;
      newClipId?: string;
    }
  | {
      op: 'clip_ripple_delete';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      syncLockedTracks?: boolean;
    }
  | {
      op: 'clip_move';
      sequenceId?: string;
      fromTrackId: string;
      toTrackId?: string;
      clipId: string;
      newTimelineStartUs: number;
    }
  | {
      op: 'clip_rate_stretch';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      newDurationUs: number;
      anchor?: 'start' | 'end';
    }
  | {
      op: 'clip_roll_edit';
      sequenceId?: string;
      trackId: string;
      leftClipId: string;
      rightClipId: string;
      deltaUs: number;
    }
  | {
      op: 'clip_slip_edit';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      deltaSourceUs: number;
    }
  | {
      op: 'clip_slide_edit';
      sequenceId?: string;
      trackId: string;
      clipId: string;
      deltaUs: number;
    }
  | {
      op: 'marker_add';
      sequenceId?: string;
      marker: StudioMarkerSpec;
    }
  | {
      op: 'marker_remove';
      sequenceId?: string;
      markerId: string;
    }
  | {
      op: 'in_out_set';
      sequenceId?: string;
      inOutRange: StudioInOutRange;
    }
  | {
      op: 'paste_attributes';
      sequenceId?: string;
      sourceClip: Pick<
        StudioClipSpec,
        'transform' | 'opacity' | 'volume' | 'speed' | 'adjustment'
      >;
      targetTrackId: string;
      targetClipIds: string[];
      mask: StudioPasteAttributesMask;
    }
  | {
      op: 'performance_update';
      settings: Partial<StudioPerformanceSettings>;
    };

export interface UndoTransaction {
  id: string;
  label: string;
  timestamp: number;
  /** Compound / nested sequence ID scope (`null` or `undefined` = main sequence). */
  scopeCompoundId?: string | null;
  ops: StudioPatchOp[];
  beforeSpec: StudioProjectSpec;
  afterSpec: StudioProjectSpec;
}

export interface StudioProjectSpec {
  specRevision: StudioSpecRevision;
  id: string;
  name: string;
  description?: string;
  activeSequenceId: string;
  sequences: StudioSequenceSpec[];
  performance: StudioPerformanceSettings;
  createdAt: string;
  updatedAt: string;
  isDemo?: boolean;
  schemaMeta?: Record<string, unknown>;
}

export const DEFAULT_CLIP_TRANSFORM: StudioClipTransform = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  anchorX: 0.5,
  anchorY: 0.5,
};

export const DEFAULT_CLIP_ADJUSTMENT: StudioClipAdjustment = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  exposure: 0,
  temperature: 0,
  vignette: 0,
  lutId: null,
};

export function createPerformancePreset(
  profile: Exclude<StudioPerformanceProfile, 'custom'>,
): StudioPerformanceSettings {
  switch (profile) {
    case 'ultra':
      return {
        profile: 'ultra',
        previewResolutionScale: 1,
        previewFpsCap: 60,
        autoProxyEnabled: false,
        proxyTier: '1080p',
        hardwareAccelEnabled: true,
        webglEffectsPreview: true,
        waveformHighRes: true,
        thumbnailScrubCache: true,
        maxWorkerThreads: 8,
        ramCacheBudgetMb: 2048,
        diskCacheBudgetMb: 8192,
        mobileLowPowerMode: false,
        mobileMaxActiveTracks: 6,
        mobileDisableLiveBlur: false,
      };
    case 'high':
      return {
        profile: 'high',
        previewResolutionScale: 0.75,
        previewFpsCap: 60,
        autoProxyEnabled: true,
        proxyTier: '1080p',
        hardwareAccelEnabled: true,
        webglEffectsPreview: true,
        waveformHighRes: true,
        thumbnailScrubCache: true,
        maxWorkerThreads: 6,
        ramCacheBudgetMb: 1024,
        diskCacheBudgetMb: 4096,
        mobileLowPowerMode: false,
        mobileMaxActiveTracks: 4,
        mobileDisableLiveBlur: false,
      };
    case 'performance':
      return {
        profile: 'performance',
        previewResolutionScale: 0.25,
        previewFpsCap: 24,
        autoProxyEnabled: true,
        proxyTier: '540p',
        hardwareAccelEnabled: true,
        webglEffectsPreview: false,
        waveformHighRes: false,
        thumbnailScrubCache: false,
        maxWorkerThreads: 2,
        ramCacheBudgetMb: 256,
        diskCacheBudgetMb: 1024,
        mobileLowPowerMode: true,
        mobileMaxActiveTracks: 2,
        mobileDisableLiveBlur: true,
      };
    case 'balanced':
    default:
      return {
        profile: 'balanced',
        previewResolutionScale: 0.5,
        previewFpsCap: 30,
        autoProxyEnabled: true,
        proxyTier: '720p',
        hardwareAccelEnabled: true,
        webglEffectsPreview: true,
        waveformHighRes: true,
        thumbnailScrubCache: true,
        maxWorkerThreads: 4,
        ramCacheBudgetMb: 512,
        diskCacheBudgetMb: 2048,
        mobileLowPowerMode: false,
        mobileMaxActiveTracks: 3,
        mobileDisableLiveBlur: true,
      };
  }
}

export const DEFAULT_PERFORMANCE_SETTINGS: StudioPerformanceSettings =
  createPerformancePreset('balanced');
