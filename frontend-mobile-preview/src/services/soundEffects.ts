// Synthetic Web Audio API Sound Effects Engine (No external MP3 files required)
let audioCtx: AudioContext | null = null;
let lastNotifySoundAt = 0;

const NOTIFY_SOUND_THROTTLE_MS = 350;

function clampVolumeScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(0, Math.min(1, scale));
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function scheduleTone(
  ctx: AudioContext,
  opts: {
    type?: OscillatorType;
    startFreq: number;
    endFreq?: number;
    delay?: number;
    duration: number;
    volume: number;
  }
) {
  const startAt = ctx.currentTime + (opts.delay || 0);
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = opts.type || 'sine';
  osc.frequency.setValueAtTime(opts.startFreq, startAt);
  if (opts.endFreq && opts.endFreq !== opts.startFreq) {
    osc.frequency.exponentialRampToValueAtTime(opts.endFreq, startAt + opts.duration);
  }
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(opts.volume, startAt + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + opts.duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + opts.duration + 0.015);
}

function scheduleWarmTone(
  ctx: AudioContext,
  opts: {
    type?: OscillatorType;
    freq: number;
    endFreq?: number;
    delay?: number;
    duration: number;
    volume: number;
    cutoff?: number;
    endCutoff?: number;
    attack?: number;
  }
) {
  const startAt = ctx.currentTime + (opts.delay || 0);
  const osc = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const gain = ctx.createGain();
  osc.type = opts.type || 'sine';
  osc.frequency.setValueAtTime(opts.freq, startAt);
  if (opts.endFreq && opts.endFreq !== opts.freq) {
    osc.frequency.exponentialRampToValueAtTime(opts.endFreq, startAt + opts.duration);
  }
  filter.type = 'lowpass';
  filter.Q.setValueAtTime(0.7, startAt);
  filter.frequency.setValueAtTime(opts.cutoff ?? 2300, startAt);
  if (opts.endCutoff) {
    filter.frequency.exponentialRampToValueAtTime(opts.endCutoff, startAt + opts.duration);
  }
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(opts.volume, startAt + (opts.attack ?? 0.012));
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + opts.duration);
  osc.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + opts.duration + 0.03);
}

export const soundEffects = {
  // Resume audio during a click, before waiting for a server confirmation.
  prepare(enabled = true) {
    if (!enabled) return;
    try { getAudioContext(); } catch (_) {}
  },

  creatorAlertToggle(alertsEnabled: boolean, soundEnabled = true) {
    if (!soundEnabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const [first, second] = alertsEnabled ? [784, 1047] : [659, 440];
      scheduleTone(ctx, { startFreq: first, duration: 0.08, volume: 0.035 });
      scheduleTone(ctx, { startFreq: second, delay: 0.06, duration: 0.11, volume: 0.03 });
    } catch (_) {}
  },

  // Soft mechanical click for tabs / buttons
  click(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(800, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(300, ctx.currentTime + 0.04);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.04);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.04);
    } catch (_) {}
  },

  // Shutter sound when original resolution is discovered
  shutter: (enabled: boolean = true) => {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      // High snap
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'triangle';
      osc1.frequency.setValueAtTime(1400, now);
      osc1.frequency.exponentialRampToValueAtTime(400, now + 0.06);
      gain1.gain.setValueAtTime(0.12, now);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.06);

      // Low mechanical thud
      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(280, now + 0.04);
      osc2.frequency.exponentialRampToValueAtTime(60, now + 0.12);
      gain2.gain.setValueAtTime(0.15, now + 0.04);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.04);
      osc2.stop(now + 0.12);
    } catch (_) {}
  },

  // Success chime when extraction completes
  success(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const notes = [523.25, 659.25, 783.99, 1046.5]; // C5, E5, G5, C6
      notes.forEach((freq, index) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, ctx.currentTime + index * 0.07);
        gain.gain.setValueAtTime(0.1, ctx.currentTime + index * 0.07);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + index * 0.07 + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + index * 0.07);
        osc.stop(ctx.currentTime + index * 0.07 + 0.25);
      });
    } catch (_) {}
  },

  // Soft whoosh for modal open / export
  whoosh(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(200, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(600, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.12);
    } catch (_) {}
  },

  // Star / favorite toggle chime
  star(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.15);
    } catch (_) {}
  },

  // Trash / delete action sound
  trash(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(300, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(80, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.08);
    } catch (_) {}
  },

  // Crisp ascending chime for success notifications (downloads, saves, completions)
  notifySuccess(enabled = true, volumeScale = 1) {
    const scale = clampVolumeScale(volumeScale);
    if (!enabled || scale <= 0) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const play = scale < 1 ? scheduleWarmTone : null;
      if (play) {
        play(ctx, { type: 'sine', freq: 587.33, duration: 0.16, volume: 0.12 * scale, delay: 0, cutoff: 1900 });
        play(ctx, { type: 'sine', freq: 880.0, duration: 0.24, volume: 0.13 * scale, delay: 0.075, cutoff: 2100 });
        play(ctx, { type: 'triangle', freq: 1174.66, duration: 0.26, volume: 0.06 * scale, delay: 0.13, cutoff: 1700 });
      } else {
        scheduleTone(ctx, { type: 'sine', startFreq: 587.33, duration: 0.16, volume: 0.12, delay: 0 });      // D5
        scheduleTone(ctx, { type: 'sine', startFreq: 880.0, duration: 0.24, volume: 0.13, delay: 0.075 });   // A5
        scheduleTone(ctx, { type: 'triangle', startFreq: 1174.66, duration: 0.26, volume: 0.06, delay: 0.13 }); // D6 shimmer
      }
    } catch (_) {}
  },

  // Soft modern pop for informational notifications
  notifyInfo(enabled = true, volumeScale = 1) {
    const scale = clampVolumeScale(volumeScale);
    if (!enabled || scale <= 0) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (scale < 1) {
        scheduleWarmTone(ctx, { type: 'sine', freq: 523.25, endFreq: 659.25, duration: 0.11, volume: 0.09 * scale, delay: 0, cutoff: 1850 });
        scheduleWarmTone(ctx, { type: 'sine', freq: 783.99, duration: 0.14, volume: 0.07 * scale, delay: 0.06, cutoff: 1950 });
      } else {
        scheduleTone(ctx, { type: 'sine', startFreq: 523.25, endFreq: 659.25, duration: 0.11, volume: 0.09, delay: 0 });
        scheduleTone(ctx, { type: 'sine', startFreq: 783.99, duration: 0.14, volume: 0.07, delay: 0.06 });
      }
    } catch (_) {}
  },

  // Gentle double-tone alert for warnings
  notifyWarning(enabled = true, volumeScale = 1) {
    const scale = clampVolumeScale(volumeScale);
    if (!enabled || scale <= 0) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (scale < 1) {
        scheduleWarmTone(ctx, { type: 'triangle', freq: 520, duration: 0.11, volume: 0.1 * scale, delay: 0, cutoff: 1700 });
        scheduleWarmTone(ctx, { type: 'triangle', freq: 440, duration: 0.16, volume: 0.1 * scale, delay: 0.12, cutoff: 1600 });
      } else {
        scheduleTone(ctx, { type: 'triangle', startFreq: 520, duration: 0.11, volume: 0.1, delay: 0 });
        scheduleTone(ctx, { type: 'triangle', startFreq: 440, duration: 0.16, volume: 0.1, delay: 0.12 });
      }
    } catch (_) {}
  },

  // Distinct muted low double-thud for errors
  notifyError(enabled = true, volumeScale = 1) {
    const scale = clampVolumeScale(volumeScale);
    if (!enabled || scale <= 0) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (scale < 1) {
        scheduleWarmTone(ctx, { type: 'triangle', freq: 260, endFreq: 190, duration: 0.13, volume: 0.12 * scale, delay: 0, cutoff: 1200 });
        scheduleWarmTone(ctx, { type: 'triangle', freq: 200, endFreq: 140, duration: 0.18, volume: 0.12 * scale, delay: 0.13, cutoff: 1100 });
      } else {
        scheduleTone(ctx, { type: 'triangle', startFreq: 260, endFreq: 190, duration: 0.13, volume: 0.12, delay: 0 });
        scheduleTone(ctx, { type: 'triangle', startFreq: 200, endFreq: 140, duration: 0.18, volume: 0.12, delay: 0.13 });
      }
    } catch (_) {}
  },

  // Official Heart / Like chime ("Harpa Doce" — warm Cmaj9/G ascending arpeggio)
  heartLike(liked: boolean, enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (!liked) {
        scheduleWarmTone(ctx, { freq: 659.25, duration: 0.11, volume: 0.032, cutoff: 1600 });
        scheduleWarmTone(ctx, { freq: 523.25, delay: 0.055, duration: 0.14, volume: 0.03, cutoff: 1400 });
        return;
      }
      const notes = [523.25, 659.25, 783.99, 987.77, 1174.66, 1567.98];
      notes.forEach((freq, i) => {
        scheduleWarmTone(ctx, {
          freq,
          delay: i * 0.032,
          duration: 0.26 + i * 0.025,
          volume: Math.max(0.03, 0.042 - i * 0.003),
          type: i % 2 === 0 ? 'triangle' : 'sine',
          cutoff: 2700,
          endCutoff: 1150,
          attack: 0.009,
        });
      });
    } catch (_) {}
  },

  // Warm selective Tier-2 feedback chimes for Follow, Bell, Save, Switch
  livingAction(kind: 'follow' | 'bell' | 'save' | 'switch', active: boolean, enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (kind === 'follow') {
        if (active) {
          scheduleWarmTone(ctx, { freq: 587.33, duration: 0.09, volume: 0.044, cutoff: 2000 });
          scheduleWarmTone(ctx, { freq: 880.0, delay: 0.055, duration: 0.18, volume: 0.044, cutoff: 2400, endCutoff: 1400 });
        } else {
          scheduleWarmTone(ctx, { freq: 523.25, endFreq: 392.0, duration: 0.075, volume: 0.032, cutoff: 1550 });
        }
      } else if (kind === 'bell') {
        const [a, b] = active ? [987.77, 1479.98] : [783.99, 587.33];
        scheduleWarmTone(ctx, { freq: a, type: 'triangle', duration: 0.17, volume: 0.032, cutoff: 2500, endCutoff: 1400 });
        scheduleWarmTone(ctx, { freq: b, type: 'sine', delay: 0.06, duration: 0.26, volume: 0.038, cutoff: 2800, endCutoff: 1500 });
      } else if (kind === 'save') {
        if (active) {
          scheduleWarmTone(ctx, { freq: 392.0, endFreq: 587.33, duration: 0.08, volume: 0.044, cutoff: 1850 });
          scheduleWarmTone(ctx, { freq: 783.99, delay: 0.06, duration: 0.16, volume: 0.038, cutoff: 2300 });
        } else {
          scheduleWarmTone(ctx, { freq: 493.88, endFreq: 349.23, duration: 0.07, volume: 0.032, cutoff: 1500 });
        }
      } else if (kind === 'switch') {
        scheduleWarmTone(ctx, { freq: active ? 460 : 590, endFreq: active ? 720 : 410, duration: 0.055, volume: 0.036, cutoff: 1750 });
      }
    } catch (_) {}
  },

  // Soft velvety bell "tink" when an offline save arrives at the Notification Center bell
  bellImpact(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      scheduleWarmTone(ctx, { freq: 1174.66, type: 'triangle', duration: 0.14, volume: 0.036, cutoff: 2600, endCutoff: 1200, attack: 0.005 });
      scheduleWarmTone(ctx, { freq: 1760.0, type: 'sine', delay: 0.018, duration: 0.21, volume: 0.024, cutoff: 2800, endCutoff: 1350, attack: 0.006 });
    } catch (_) {}
  },

  // Unified notification sound dispatcher with burst throttling (350ms) and clamped volumeScale
  notify(
    type: 'success' | 'warning' | 'info' | 'error',
    enabled = true,
    volumeScale = 1,
    opts?: { bypassThrottle?: boolean },
  ) {
    const scale = clampVolumeScale(volumeScale);
    if (!enabled || scale <= 0) return;
    const now = Date.now();
    if (!opts?.bypassThrottle && now - lastNotifySoundAt < NOTIFY_SOUND_THROTTLE_MS) return;
    lastNotifySoundAt = now;
    if (type === 'success') {
      this.notifySuccess(true, scale);
    } else if (type === 'error') {
      this.notifyError(true, scale);
    } else if (type === 'warning') {
      this.notifyWarning(true, scale);
    } else {
      this.notifyInfo(true, scale);
    }
  }
};
