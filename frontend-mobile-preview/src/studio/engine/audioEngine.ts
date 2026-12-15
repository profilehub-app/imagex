/**
 * Web Audio API Engine for IMAGEX Studio (Sprint 2 - Workstream 2).
 *
 * Implements:
 * - Clock Drift Compensation via `audioContext.getOutputTimestamp()`.
 * - Streaming Audio Decoupled (`RT-11`) via `<audio>` + `MediaElementAudioSourceNode`
 *   targeting `/api/studio/assets/{id}/audio-stream`.
 * - Audio Scrubbing (`Shift+S`) with 40–80 ms micro-window preview bursts on playhead drag.
 * - Per-track Channel Strip (`Gain dB`, `Pan -1..+1`, `Mute`, `Solo`, individual VU).
 * - Master Bus Stereo VU Meter (`AnalyserNode` peak/RMS + `-0.5 dBFS` clipping indicator).
 */

export const CLIP_THRESHOLD_DBFS = -0.5;
export const MIN_GAIN_DB = -60;
export const MAX_GAIN_DB = 12;
export const SCRUB_MIN_WINDOW_MS = 40;
export const SCRUB_MAX_WINDOW_MS = 80;

export interface AudioTrackStripState {
  trackId: string;
  label: string;
  gainDb: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  peakDb: number;
  rmsDb: number;
  clipping: boolean;
}

export interface MasterMeterSnapshot {
  leftPeakDb: number;
  rightPeakDb: number;
  peakDb: number;
  rmsDb: number;
  isClipping: boolean;
  clipHoldCount: number;
  clockDriftMs: number;
  outputLatencyMs: number;
  audioTimeSec: number;
  contextState: AudioContextState | 'uninitialized';
}

export interface DecoupledAudioClipBinding {
  clipId: string;
  assetId: string;
  trackId: string;
  startTimeSec: number;
  endTimeSec: number;
  mediaOffsetSec: number;
  playbackRate?: number;
  /** Optional explicit override; defaults to `/api/studio/assets/{assetId}/audio-stream`. */
  streamUrl?: string;
}

interface InternalTrackNodes {
  state: AudioTrackStripState;
  gainNode: GainNode;
  pannerNode: StereoPannerNode | null;
  analyserNode: AnalyserNode;
  timeDomainBuf: Float32Array<ArrayBuffer>;
}

interface InternalClipSource {
  binding: DecoupledAudioClipBinding;
  audioEl: HTMLAudioElement;
  sourceNode: MediaElementAudioSourceNode;
  scrubTimerId: ReturnType<typeof setTimeout> | null;
}

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= MIN_GAIN_DB) return 0;
  return Math.pow(10, db / 20);
}

export function linearToDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 0.00001) return -96;
  return Math.max(-96, 20 * Math.log10(linear));
}

export function buildDecoupledAudioStreamUrl(assetId: string): string {
  return `/api/studio/assets/${encodeURIComponent(assetId)}/audio-stream`;
}

export class StudioAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private masterSplitter: ChannelSplitterNode | null = null;
  private leftAnalyser: AnalyserNode | null = null;
  private rightAnalyser: AnalyserNode | null = null;
  private leftBuf: Float32Array<ArrayBuffer> = new Float32Array(1024);
  private rightBuf: Float32Array<ArrayBuffer> = new Float32Array(1024);

  private readonly tracks = new Map<string, InternalTrackNodes>();
  private readonly clips = new Map<string, InternalClipSource>();

  private masterGainDb = 0;
  private audioScrubEnabled = true;
  private isPlaying = false;
  private playbackRate = 1;
  private timelineAnchorSec = 0;
  private perfAnchorMs = 0;

  private masterClipLatched = false;
  private clipHoldCount = 0;
  private lastClockDriftMs = 0;
  private lastOutputLatencyMs = 0;
  private readonly driftThresholdMs = 35;

  public ensureInitialized(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (typeof window === 'undefined') return null;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    const ctx = new AudioCtx({ latencyHint: 'interactive' });
    const masterGain = ctx.createGain();
    masterGain.gain.value = dbToLinear(this.masterGainDb);

    const splitter = ctx.createChannelSplitter(2);
    const leftAnalyser = ctx.createAnalyser();
    const rightAnalyser = ctx.createAnalyser();
    leftAnalyser.fftSize = 1024;
    rightAnalyser.fftSize = 1024;
    leftAnalyser.smoothingTimeConstant = 0.35;
    rightAnalyser.smoothingTimeConstant = 0.35;

    masterGain.connect(splitter);
    splitter.connect(leftAnalyser, 0);
    splitter.connect(rightAnalyser, 1);
    masterGain.connect(ctx.destination);

    this.ctx = ctx;
    this.masterGain = masterGain;
    this.masterSplitter = splitter;
    this.leftAnalyser = leftAnalyser;
    this.rightAnalyser = rightAnalyser;
    this.leftBuf = new Float32Array(leftAnalyser.fftSize);
    this.rightBuf = new Float32Array(rightAnalyser.fftSize);

    return ctx;
  }

  public async resume(): Promise<void> {
    const ctx = this.ensureInitialized();
    if (ctx && ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Requires user gesture on iOS Safari / Chrome autoplay policy
      }
    }
  }

  // ==========================================================================
  // Channel Strip Management
  // ==========================================================================

  public ensureTrack(trackId: string, label = trackId): AudioTrackStripState {
    const existing = this.tracks.get(trackId);
    if (existing) {
      if (label && existing.state.label !== label) {
        existing.state.label = label;
      }
      return { ...existing.state };
    }

    const ctx = this.ensureInitialized();
    if (!ctx || !this.masterGain) {
      return {
        trackId,
        label,
        gainDb: 0,
        pan: 0,
        muted: false,
        solo: false,
        peakDb: -96,
        rmsDb: -96,
        clipping: false,
      };
    }

    const gainNode = ctx.createGain();
    const pannerNode =
      typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
    const analyserNode = ctx.createAnalyser();
    analyserNode.fftSize = 512;
    analyserNode.smoothingTimeConstant = 0.4;

    if (pannerNode) {
      gainNode.connect(pannerNode);
      pannerNode.connect(analyserNode);
    } else {
      gainNode.connect(analyserNode);
    }
    analyserNode.connect(this.masterGain);

    const state: AudioTrackStripState = {
      trackId,
      label,
      gainDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      peakDb: -96,
      rmsDb: -96,
      clipping: false,
    };

    this.tracks.set(trackId, {
      state,
      gainNode,
      pannerNode,
      analyserNode,
      timeDomainBuf: new Float32Array(analyserNode.fftSize),
    });

    this.recomputeTrackGains();
    return { ...state };
  }

  public removeTrack(trackId: string): void {
    const node = this.tracks.get(trackId);
    if (!node) return;
    try {
      node.gainNode.disconnect();
      node.pannerNode?.disconnect();
      node.analyserNode.disconnect();
    } catch {
      // Ignore already disconnected nodes
    }
    this.tracks.delete(trackId);
    this.recomputeTrackGains();
  }

  public setTrackGainDb(trackId: string, gainDb: number): void {
    const node = this.tracks.get(trackId);
    if (!node) return;
    node.state.gainDb = Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, gainDb));
    this.recomputeTrackGains();
  }

  public setTrackPan(trackId: string, pan: number): void {
    const node = this.tracks.get(trackId);
    if (!node) return;
    const clamped = Math.max(-1, Math.min(1, pan));
    node.state.pan = clamped;
    if (node.pannerNode && this.ctx) {
      node.pannerNode.pan.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
    }
  }

  public setTrackMuted(trackId: string, muted: boolean): void {
    const node = this.tracks.get(trackId);
    if (!node) return;
    node.state.muted = muted;
    this.recomputeTrackGains();
  }

  public setTrackSolo(trackId: string, solo: boolean): void {
    const node = this.tracks.get(trackId);
    if (!node) return;
    node.state.solo = solo;
    this.recomputeTrackGains();
  }

  public setMasterGainDb(gainDb: number): void {
    this.masterGainDb = Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, gainDb));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        dbToLinear(this.masterGainDb),
        this.ctx.currentTime,
        0.015
      );
    }
  }

  public getMasterGainDb(): number {
    return this.masterGainDb;
  }

  private recomputeTrackGains(): void {
    if (!this.ctx) return;
    const anySolo = Array.from(this.tracks.values()).some((t) => t.state.solo);
    const now = this.ctx.currentTime;

    for (const track of this.tracks.values()) {
      const audible = !track.state.muted && (!anySolo || track.state.solo);
      const targetLinear = audible ? dbToLinear(track.state.gainDb) : 0;
      track.gainNode.gain.setTargetAtTime(targetLinear, now, 0.012);
    }
  }

  public getTrackStates(): AudioTrackStripState[] {
    return Array.from(this.tracks.values()).map((t) => ({ ...t.state }));
  }

  // ==========================================================================
  // RT-11: Streaming Audio Decoupled (`/api/studio/assets/{id}/audio-stream`)
  // ==========================================================================

  public attachDecoupledClip(binding: DecoupledAudioClipBinding): void {
    const ctx = this.ensureInitialized();
    if (!ctx || typeof document === 'undefined') return;

    this.ensureTrack(binding.trackId);
    const track = this.tracks.get(binding.trackId);
    if (!track) return;

    const existing = this.clips.get(binding.clipId);
    if (existing) {
      existing.binding = binding;
      return;
    }

    const audioEl = document.createElement('audio');
    audioEl.crossOrigin = 'anonymous';
    audioEl.preload = 'auto';
    audioEl.src = binding.streamUrl ?? buildDecoupledAudioStreamUrl(binding.assetId);

    const sourceNode = ctx.createMediaElementSource(audioEl);
    sourceNode.connect(track.gainNode);

    this.clips.set(binding.clipId, {
      binding,
      audioEl,
      sourceNode,
      scrubTimerId: null,
    });
  }

  public detachDecoupledClip(clipId: string): void {
    const clip = this.clips.get(clipId);
    if (!clip) return;
    if (clip.scrubTimerId !== null) clearTimeout(clip.scrubTimerId);
    clip.audioEl.pause();
    clip.audioEl.removeAttribute('src');
    clip.audioEl.load();
    try {
      clip.sourceNode.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    this.clips.delete(clipId);
  }

  // ==========================================================================
  // Playback & Clock Drift Compensation (`getOutputTimestamp()`)
  // ==========================================================================

  public async play(timelineTimeSec: number, rate = 1): Promise<void> {
    await this.resume();
    this.isPlaying = true;
    this.playbackRate = rate;
    this.timelineAnchorSec = timelineTimeSec;
    this.perfAnchorMs = performance.now();

    for (const clip of this.clips.values()) {
      this.syncClipElement(clip, timelineTimeSec, true);
    }
  }

  public pause(): void {
    this.isPlaying = false;
    for (const clip of this.clips.values()) {
      if (clip.scrubTimerId !== null) {
        clearTimeout(clip.scrubTimerId);
        clip.scrubTimerId = null;
      }
      clip.audioEl.pause();
    }
  }

  /**
   * Computes real acoustic output clock drift using `audioContext.getOutputTimestamp()`
   * and gently re-syncs decoupled `<audio>` elements if drift exceeds threshold.
   */
  public syncClockAndCorrectDrift(currentTimelineSec: number): {
    clockDriftMs: number;
    outputLatencyMs: number;
  } {
    if (!this.ctx) {
      return { clockDriftMs: 0, outputLatencyMs: 0 };
    }

    let outputLatencyMs = 0;
    if (typeof this.ctx.getOutputTimestamp === 'function') {
      const ts = this.ctx.getOutputTimestamp();
      if (
        typeof ts.contextTime === 'number' &&
        typeof ts.performanceTime === 'number' &&
        ts.performanceTime > 0
      ) {
        const audioDeltaSec = Math.max(0, this.ctx.currentTime - ts.contextTime);
        outputLatencyMs = Math.round(audioDeltaSec * 1000 * 10) / 10;
      }
    } else if (typeof this.ctx.baseLatency === 'number') {
      outputLatencyMs = Math.round(this.ctx.baseLatency * 1000 * 10) / 10;
    }

    // Measure drift between expected wall-clock progression and active clip audio element
    let maxObservedDriftMs = 0;
    if (this.isPlaying) {
      const latencyOffsetSec = outputLatencyMs / 1000;
      for (const clip of this.clips.values()) {
        const b = clip.binding;
        const inRange =
          currentTimelineSec >= b.startTimeSec && currentTimelineSec < b.endTimeSec;
        if (!inRange) {
          if (!clip.audioEl.paused) clip.audioEl.pause();
          continue;
        }

        const expectedMediaSec =
          b.mediaOffsetSec + (currentTimelineSec - b.startTimeSec) * Math.abs(this.playbackRate) + latencyOffsetSec;
        const driftMs = (clip.audioEl.currentTime - expectedMediaSec) * 1000;
        if (Math.abs(driftMs) > Math.abs(maxObservedDriftMs)) {
          maxObservedDriftMs = driftMs;
        }

        if (Math.abs(driftMs) > this.driftThresholdMs && clip.audioEl.readyState >= 1) {
          try {
            clip.audioEl.currentTime = Math.max(0, expectedMediaSec);
          } catch {
            // Ignore seek errors while buffering
          }
        }
        if (clip.audioEl.paused && this.playbackRate > 0) {
          clip.audioEl.playbackRate = Math.max(0.25, Math.min(4, this.playbackRate));
          void clip.audioEl.play().catch(() => {});
        }
      }
    }

    this.lastClockDriftMs = Math.round(maxObservedDriftMs * 10) / 10;
    this.lastOutputLatencyMs = outputLatencyMs;
    return {
      clockDriftMs: this.lastClockDriftMs,
      outputLatencyMs: this.lastOutputLatencyMs,
    };
  }

  private syncClipElement(
    clip: InternalClipSource,
    timelineTimeSec: number,
    shouldPlay: boolean
  ): void {
    const b = clip.binding;
    const inRange = timelineTimeSec >= b.startTimeSec && timelineTimeSec < b.endTimeSec;
    if (!inRange) {
      clip.audioEl.pause();
      return;
    }
    const targetMediaSec = Math.max(
      0,
      b.mediaOffsetSec + (timelineTimeSec - b.startTimeSec)
    );
    try {
      clip.audioEl.currentTime = targetMediaSec;
    } catch {
      // Ignore if metadata not loaded yet
    }
    if (shouldPlay && this.playbackRate > 0) {
      clip.audioEl.playbackRate = Math.max(0.25, Math.min(4, b.playbackRate ?? this.playbackRate));
      void clip.audioEl.play().catch(() => {});
    }
  }

  // ==========================================================================
  // Audio Scrubbing (`Shift+S`) — 40-80ms micro-window
  // ==========================================================================

  public setAudioScrubEnabled(enabled: boolean): void {
    this.audioScrubEnabled = enabled;
  }

  public isAudioScrubEnabled(): boolean {
    return this.audioScrubEnabled;
  }

  /**
   * Plays a brief 40–80 ms audio snippet at `timelineTimeSec` when dragging the playhead.
   */
  public triggerScrubSnippet(timelineTimeSec: number, windowMs = 60): void {
    if (!this.audioScrubEnabled || this.isPlaying) return;
    const clampedWindowMs = Math.max(
      SCRUB_MIN_WINDOW_MS,
      Math.min(SCRUB_MAX_WINDOW_MS, Math.round(windowMs))
    );

    void this.resume();

    for (const clip of this.clips.values()) {
      const b = clip.binding;
      const inRange = timelineTimeSec >= b.startTimeSec && timelineTimeSec < b.endTimeSec;
      if (!inRange) continue;

      if (clip.scrubTimerId !== null) {
        clearTimeout(clip.scrubTimerId);
      }

      const targetSec = Math.max(0, b.mediaOffsetSec + (timelineTimeSec - b.startTimeSec));
      try {
        clip.audioEl.currentTime = targetSec;
        clip.audioEl.playbackRate = 1;
        void clip.audioEl.play().catch(() => {});
      } catch {
        // Ignore seek errors on unloaded media
      }

      clip.scrubTimerId = setTimeout(() => {
        clip.audioEl.pause();
        clip.scrubTimerId = null;
      }, clampedWindowMs);
    }
  }

  // ==========================================================================
  // Real-Time Metering (Track + Master Bus VU & -0.5 dBFS Clipping)
  // ==========================================================================

  private sampleAnalyser(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): { peakDb: number; rmsDb: number } {
    analyser.getFloatTimeDomainData(buffer);
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const abs = Math.abs(buffer[i]);
      if (abs > peak) peak = abs;
      sumSq += abs * abs;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, buffer.length));
    return {
      peakDb: linearToDb(peak),
      rmsDb: linearToDb(rms),
    };
  }

  public sampleMeters(): { master: MasterMeterSnapshot; tracks: AudioTrackStripState[] } {
    let leftPeakDb = -96;
    let rightPeakDb = -96;
    let rmsDb = -96;

    if (this.leftAnalyser && this.rightAnalyser) {
      const left = this.sampleAnalyser(this.leftAnalyser, this.leftBuf);
      const right = this.sampleAnalyser(this.rightAnalyser, this.rightBuf);
      leftPeakDb = left.peakDb;
      rightPeakDb = right.peakDb;
      rmsDb = Math.max(left.rmsDb, right.rmsDb);
    }

    const peakDb = Math.max(leftPeakDb, rightPeakDb);
    if (peakDb >= CLIP_THRESHOLD_DBFS) {
      if (!this.masterClipLatched) {
        this.clipHoldCount += 1;
      }
      this.masterClipLatched = true;
    }

    const tracks: AudioTrackStripState[] = [];
    for (const track of this.tracks.values()) {
      const metrics = this.sampleAnalyser(track.analyserNode, track.timeDomainBuf);
      track.state.peakDb = metrics.peakDb;
      track.state.rmsDb = metrics.rmsDb;
      if (metrics.peakDb >= CLIP_THRESHOLD_DBFS) {
        track.state.clipping = true;
      }
      tracks.push({ ...track.state });
    }

    const master: MasterMeterSnapshot = {
      leftPeakDb,
      rightPeakDb,
      peakDb,
      rmsDb,
      isClipping: this.masterClipLatched,
      clipHoldCount: this.clipHoldCount,
      clockDriftMs: this.lastClockDriftMs,
      outputLatencyMs: this.lastOutputLatencyMs,
      audioTimeSec: this.ctx ? this.ctx.currentTime : 0,
      contextState: this.ctx ? this.ctx.state : 'uninitialized',
    };

    return { master, tracks };
  }

  public resetClipIndicators(): void {
    this.masterClipLatched = false;
    this.clipHoldCount = 0;
    for (const track of this.tracks.values()) {
      track.state.clipping = false;
    }
  }

  public dispose(): void {
    this.pause();
    for (const clipId of Array.from(this.clips.keys())) {
      this.detachDecoupledClip(clipId);
    }
    for (const trackId of Array.from(this.tracks.keys())) {
      this.removeTrack(trackId);
    }
    try {
      this.masterGain?.disconnect();
      this.masterSplitter?.disconnect();
      this.leftAnalyser?.disconnect();
      this.rightAnalyser?.disconnect();
    } catch {
      // Ignore
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.masterGain = null;
    this.masterSplitter = null;
    this.leftAnalyser = null;
    this.rightAnalyser = null;
  }
}
