/**
 * Web Audio Dual-Deck DSP Graph (Phase 10 / U6 — Plan 3 §4.2).
 *
 * Signal Chain:
 *   Deck A <audio> -> deckAGain ─┐
 *                                 ├─> 5-Band EQ (60/230/910/3.6k/14kHz)
 *   Deck B <audio> -> deckBGain ─┘    -> Mono Bus -> StereoPanner (L/R balance)
 *                                     -> Loudness Normalization GainNode
 *                                     -> DynamicsCompressorNode Safety Limiter (-1 dB)
 *                                     -> Master GainNode (volume / sleep fade)
 *                                     -> AnalyserNode tap (for Phase 11 Immersive Stage)
 *                                     -> AudioContext.destination
 *
 * iOS Safari Background Safeguard:
 * - On iOS WebKit, attaching MediaElementAudioSourceNode can suspend audio on lockscreen.
 * - `needsWebAudioDsp(..., isIos)` ignores crossfade and immersiveSpectrum on iOS so pure
 *   native `<audio>` is preserved when active DSP (EQ, mono, balance, loudness) is off.
 */

export type LoudnessMode = 'off' | 'quiet' | 'normal' | 'loud';

export const LOUDNESS_TARGETS_LUFS: Readonly<Record<LoudnessMode, number | null>> = {
  off: null,
  quiet: -19,
  normal: -14,
  loud: -11,
};

export const DSP_EQ_FREQS = [60, 230, 910, 3600, 14000] as const;
export const DSP_EQ_TYPES: readonly BiquadFilterType[] = [
  'lowshelf',
  'peaking',
  'peaking',
  'peaking',
  'highshelf',
];

export interface AudioGraphPreferences {
  eqEnabled: boolean;
  eqBands: readonly [number, number, number, number, number];
  monoAudio: boolean;
  balance: number; // -1..+1
  loudnessMode: LoudnessMode;
}

/**
 * Compute linear gain multiplier for ITU-R BS.1770 loudness normalization with
 * -1.0 dBTP true-peak headroom protection and [-12 dB, +6 dB] safety bounds.
 */
export function computeNormalizationGainLinear(
  mode: LoudnessMode,
  integratedLufs: number | null | undefined,
  truePeakDb?: number | null,
): number {
  const target = LOUDNESS_TARGETS_LUFS[mode];
  if (target === null) return 1.0;

  if (typeof integratedLufs !== 'number' || !Number.isFinite(integratedLufs)) {
    // No measured LUFS: apply gentle conservative scaling only for 'quiet'
    return mode === 'quiet' ? Math.pow(10, -3 / 20) : 1.0;
  }

  let gainDb = target - integratedLufs;
  // Clamp boost/cut to prevent excessive noise floor lift or extreme attenuation
  gainDb = Math.max(-12, Math.min(6, gainDb));

  // True-peak headroom guard: never push true peak above -1.0 dBTP
  if (typeof truePeakDb === 'number' && Number.isFinite(truePeakDb)) {
    const maxSafeGainDb = -1.0 - truePeakDb;
    if (gainDb > maxSafeGainDb) {
      gainDb = Math.max(-12, maxSafeGainDb);
    }
  }

  return Math.pow(10, gainDb / 20);
}

/**
 * Returns true if any DSP feature requires an active Web Audio graph.
 * On iOS WebKit (`isIos === true`), crossfadeSeconds and immersiveSpectrum are
 * ignored to prevent irreversibly attaching MediaElementAudioSourceNode to AudioContext.
 */
export function needsWebAudioDsp(
  prefs: AudioGraphPreferences,
  crossfadeSeconds: number,
  immersiveSpectrum: boolean,
  isIos = false,
): boolean {
  if (prefs.eqEnabled && prefs.eqBands.some((b) => b !== 0)) return true;
  if (prefs.monoAudio) return true;
  if (Math.abs(prefs.balance) >= 0.05) return true;
  if (prefs.loudnessMode !== 'off') return true;
  if (!isIos && crossfadeSeconds > 0) return true;
  if (!isIos && immersiveSpectrum) return true;
  return false;
}

export function isIosWebKit(userAgent?: string): boolean {
  const hasOverride = userAgent !== undefined;
  const ua = hasOverride
    ? userAgent
    : typeof navigator !== 'undefined'
      ? navigator.userAgent || ''
      : '';
  if (/Android/i.test(ua)) return false;
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh in UA; only inspect host touchPoints/platform when no UA override is passed,
  // and exclude Chrome/Edge on touchscreen macOS desktops.
  if (!hasOverride && /Macintosh/i.test(ua) && typeof navigator !== 'undefined') {
    const isTouchMac = navigator.maxTouchPoints > 1 && navigator.platform === 'MacIntel';
    const isSafariLike = /Safari/i.test(ua) && !/Chrome|Chromium|Edg\//i.test(ua);
    return isTouchMac && isSafariLike;
  }
  return false;
}

export class MusicAudioGraph {
  private ctx: AudioContext | null = null;
  private sourceNodes = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();
  private deckGainA: GainNode | null = null;
  private deckGainB: GainNode | null = null;
  private sumBus: GainNode | null = null;
  private eqFilters: BiquadFilterNode[] = [];
  private monoBus: GainNode | null = null;
  private panner: StereoPannerNode | null = null;
  private normGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private initialized = false;

  public isInitialized(): boolean {
    return this.initialized && this.ctx !== null;
  }

  public init(deckA: HTMLAudioElement, deckB: HTMLAudioElement): boolean {
    if (this.initialized && this.ctx) return true;
    if (typeof window === 'undefined') return false;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return false;

    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;

      this.deckGainA = ctx.createGain();
      this.deckGainB = ctx.createGain();
      this.deckGainA.gain.value = 1;
      this.deckGainB.gain.value = 0;

      this.sumBus = ctx.createGain();
      this.deckGainA.connect(this.sumBus);
      this.deckGainB.connect(this.sumBus);

      // 5-band EQ chain
      let tail: AudioNode = this.sumBus;
      this.eqFilters = DSP_EQ_FREQS.map((freq, idx) => {
        const filter = ctx.createBiquadFilter();
        filter.type = DSP_EQ_TYPES[idx];
        filter.frequency.value = freq;
        filter.Q.value = 1;
        filter.gain.value = 0;
        tail.connect(filter);
        tail = filter;
        return filter;
      });

      // Mono collapse bus
      this.monoBus = ctx.createGain();
      this.monoBus.channelInterpretation = 'speakers';
      tail.connect(this.monoBus);
      tail = this.monoBus;

      // Stereo balance panner (graceful fallback if createStereoPanner missing)
      if (typeof ctx.createStereoPanner === 'function') {
        this.panner = ctx.createStereoPanner();
        this.panner.pan.value = 0;
        tail.connect(this.panner);
        tail = this.panner;
      }

      // Loudness normalization gain
      this.normGain = ctx.createGain();
      this.normGain.gain.value = 1;
      tail.connect(this.normGain);
      tail = this.normGain;

      // Safety limiter at -1 dB to prevent digital clipping when EQ + loudness boost combine
      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -1.0;
      this.limiter.knee.value = 0;
      this.limiter.ratio.value = 20;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.05;
      tail.connect(this.limiter);
      tail = this.limiter;

      // Master gain (volume + sleep timer 3s fade)
      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = 1;
      tail.connect(this.masterGain);

      // Optional FFT tap for Phase 11 immersive stage spectrum
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;
      this.masterGain.connect(this.analyser);
      this.analyser.connect(ctx.destination);

      this.attachElement(deckA, this.deckGainA);
      this.attachElement(deckB, this.deckGainB);

      this.initialized = true;
      return true;
    } catch {
      this.dispose();
      return false;
    }
  }

  private attachElement(el: HTMLAudioElement, targetGain: GainNode): void {
    if (!this.ctx) return;
    let src = this.sourceNodes.get(el);
    if (!src) {
      src = this.ctx.createMediaElementSource(el);
      this.sourceNodes.set(el, src);
    }
    src.connect(targetGain);
  }

  public async resumeIfSuspended(): Promise<void> {
    if (this.ctx && this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        // Ignore autoplay policy restrictions until user gesture
      }
    }
  }

  public syncPreferences(
    prefs: AudioGraphPreferences,
    integratedLufs?: number | null,
    truePeakDb?: number | null,
  ): void {
    if (!this.ctx || !this.initialized) return;
    const now = this.ctx.currentTime;

    for (let i = 0; i < this.eqFilters.length; i += 1) {
      const targetDb = prefs.eqEnabled ? prefs.eqBands[i] || 0 : 0;
      this.eqFilters[i].gain.setTargetAtTime(targetDb, now, 0.02);
    }

    if (this.monoBus) {
      this.monoBus.channelCountMode = prefs.monoAudio ? 'explicit' : 'max';
      this.monoBus.channelCount = prefs.monoAudio ? 1 : 2;
    }

    if (this.panner) {
      const clampedPan = Math.max(-1, Math.min(1, prefs.balance || 0));
      this.panner.pan.setTargetAtTime(clampedPan, now, 0.02);
    }

    if (this.normGain) {
      const linear = computeNormalizationGainLinear(prefs.loudnessMode, integratedLufs, truePeakDb);
      this.normGain.gain.setTargetAtTime(linear, now, 0.04);
    }
  }

  public setDeckGains(gainA: number, gainB: number, rampSec = 0.02): void {
    if (!this.ctx || !this.deckGainA || !this.deckGainB) return;
    const now = this.ctx.currentTime;
    const clampedA = Math.max(0, Math.min(1, gainA));
    const clampedB = Math.max(0, Math.min(1, gainB));
    if (rampSec <= 0.005) {
      this.deckGainA.gain.setValueAtTime(clampedA, now);
      this.deckGainB.gain.setValueAtTime(clampedB, now);
    } else {
      this.deckGainA.gain.linearRampToValueAtTime(clampedA, now + rampSec);
      this.deckGainB.gain.linearRampToValueAtTime(clampedB, now + rampSec);
    }
  }

  public setMasterGain(gain01: number, rampSec = 0.02): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const clamped = Math.max(0, Math.min(1, gain01));
    if (rampSec <= 0.005) {
      this.masterGain.gain.setValueAtTime(clamped, now);
    } else {
      this.masterGain.gain.setTargetAtTime(clamped, now, rampSec);
    }
  }

  public getAnalyserNode(): AnalyserNode | null {
    return this.analyser;
  }

  public suspend(): void {
    if (this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => undefined);
    }
  }

  public dispose(): void {
    const ctx = this.ctx;
    this.ctx = null;
    this.deckGainA = null;
    this.deckGainB = null;
    this.sumBus = null;
    this.eqFilters = [];
    this.monoBus = null;
    this.panner = null;
    this.normGain = null;
    this.limiter = null;
    this.masterGain = null;
    this.analyser = null;
    this.initialized = false;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  }
}
