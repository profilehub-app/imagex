// Synthetic Web Audio API Sound Effects Engine (No external MP3 files required)
let audioCtx: AudioContext | null = null;
let lastNotifySoundAt = 0;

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
  notifySuccess(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      scheduleTone(ctx, { type: 'sine', startFreq: 587.33, duration: 0.16, volume: 0.12, delay: 0 });      // D5
      scheduleTone(ctx, { type: 'sine', startFreq: 880.0, duration: 0.24, volume: 0.13, delay: 0.075 });   // A5
      scheduleTone(ctx, { type: 'triangle', startFreq: 1174.66, duration: 0.26, volume: 0.06, delay: 0.13 }); // D6 shimmer
    } catch (_) {}
  },

  // Soft modern pop for informational notifications
  notifyInfo(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      scheduleTone(ctx, { type: 'sine', startFreq: 523.25, endFreq: 659.25, duration: 0.11, volume: 0.09, delay: 0 });
      scheduleTone(ctx, { type: 'sine', startFreq: 783.99, duration: 0.14, volume: 0.07, delay: 0.06 });
    } catch (_) {}
  },

  // Gentle double-tone alert for warnings
  notifyWarning(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      scheduleTone(ctx, { type: 'triangle', startFreq: 520, duration: 0.11, volume: 0.1, delay: 0 });
      scheduleTone(ctx, { type: 'triangle', startFreq: 440, duration: 0.16, volume: 0.1, delay: 0.12 });
    } catch (_) {}
  },

  // Distinct muted low double-thud for errors
  notifyError(enabled = true) {
    if (!enabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      scheduleTone(ctx, { type: 'triangle', startFreq: 260, endFreq: 190, duration: 0.13, volume: 0.12, delay: 0 });
      scheduleTone(ctx, { type: 'triangle', startFreq: 200, endFreq: 140, duration: 0.18, volume: 0.12, delay: 0.13 });
    } catch (_) {}
  },

  // Unified notification sound dispatcher with burst throttling
  notify(type: 'success' | 'warning' | 'info' | 'error', enabled = true) {
    if (!enabled) return;
    const now = Date.now();
    if (now - lastNotifySoundAt < 120) return;
    lastNotifySoundAt = now;
    if (type === 'success') {
      this.notifySuccess(true);
    } else if (type === 'error') {
      this.notifyError(true);
    } else if (type === 'warning') {
      this.notifyWarning(true);
    } else {
      this.notifyInfo(true);
    }
  }
};
