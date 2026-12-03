/**
 * Phase 10 (U6) Unit Tests: Web Audio DSP Graph, LUFS Normalization, Dual-Deck Crossfade & Sleep Timer.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

function loadTs(relPath) {
  const src = readRepo(relPath);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, require, mod);
  return mod.exports;
}

const graphMod = loadTs('frontend-mobile-preview/src/services/musicAudioGraph.ts');
const crossMod = loadTs('frontend-mobile-preview/src/services/musicCrossfadeEngine.ts');

// 1. LUFS Normalization Math & -1.0 dBTP True-Peak Headroom Safety
assert.strictEqual(graphMod.computeNormalizationGainLinear('off', -8, -0.5), 1.0);
// Loud track (-8 LUFS) at 'normal' (-14 LUFS) -> -6 dB cut (~0.501)
const cutGain = graphMod.computeNormalizationGainLinear('normal', -8, -0.5);
assert(Math.abs(cutGain - Math.pow(10, -6 / 20)) < 1e-6, `Expected -6 dB cut, got ${cutGain}`);
// Quiet track (-20 LUFS) with truePeak -2.0 dBTP at 'normal' (-14 LUFS):
// target delta = +6 dB, but true-peak headroom allows max (-1.0 - (-2.0)) = +1.0 dB!
const guardedGain = graphMod.computeNormalizationGainLinear('normal', -20, -2.0);
assert(
  Math.abs(guardedGain - Math.pow(10, 1 / 20)) < 1e-6,
  `True-peak guard must cap boost to +1 dB (${Math.pow(10, 1 / 20)}), got ${guardedGain}`,
);
// Quiet track (-26 LUFS) with plenty of headroom (-14 dBTP) -> capped at +6 dB max boost
const maxBoostGain = graphMod.computeNormalizationGainLinear('normal', -26, -14.0);
assert(Math.abs(maxBoostGain - Math.pow(10, 6 / 20)) < 1e-6);

// 2. needsWebAudioDsp & iOS Safari detection
assert.strictEqual(
  graphMod.needsWebAudioDsp(
    { eqEnabled: false, eqBands: [0, 0, 0, 0, 0], monoAudio: false, balance: 0, loudnessMode: 'off' },
    0,
    false,
  ),
  false,
);
assert.strictEqual(
  graphMod.needsWebAudioDsp(
    { eqEnabled: true, eqBands: [4, 0, 0, 0, 0], monoAudio: false, balance: 0, loudnessMode: 'off' },
    0,
    false,
  ),
  true,
);
assert.strictEqual(graphMod.isIosWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)'), true);
assert.strictEqual(graphMod.isIosWebKit('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0'), false);

// 3. Crossfade Eligibility: all 7 Plan 3 §4.2 inhibition rules
const baseInput = {
  crossfadeSeconds: 4,
  gaplessEnabled: true,
  currentKind: 'song',
  nextKind: 'song',
  currentDurationSec: 210,
  nextDurationSec: 195,
  repeat: 'off',
  connectMode: 'local',
  sameAlbumConsecutive: false,
  nextReady: true,
};

const ok = crossMod.evaluateCrossfadeEligibility(baseInput);
assert.strictEqual(ok.allowed, true);
assert.strictEqual(ok.effectiveSeconds, 4);

assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, crossfadeSeconds: 0 }).reason,
  'disabled',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, currentKind: 'episode' }).reason,
  'spoken_content',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, nextKind: 'chapter' }).reason,
  'spoken_content',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, currentDurationSec: 24 }).reason,
  'short_track',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, nextDurationSec: 18 }).reason,
  'short_track',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, repeat: 'one' }).reason,
  'repeat_one',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, sameAlbumConsecutive: true, gaplessEnabled: true }).reason,
  'gapless_album',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, connectMode: 'remote_controlling' }).reason,
  'remote_connect',
);
assert.strictEqual(
  crossMod.evaluateCrossfadeEligibility({ ...baseInput, nextReady: false }).reason,
  'next_not_ready',
);

// 4. Equal-power crossfade curve invariant: outGain^2 + inGain^2 === 1.0
for (const t of [0, 0.25, 0.5, 0.75, 1]) {
  const { outGain, inGain } = crossMod.computeEqualPowerGains(t);
  const power = outGain * outGain + inGain * inGain;
  assert(Math.abs(power - 1.0) < 1e-9, `Equal-power violated at t=${t}: ${power}`);
}

// 5. Sleep Timer 3-second cosine fade-out
assert.strictEqual(crossMod.computeSleepFadeGain(5, 3), 1);
assert.strictEqual(crossMod.computeSleepFadeGain(0, 3), 0);
assert(Math.abs(crossMod.computeSleepFadeGain(1.5, 3) - 0.5) < 1e-9);

// 6. Dual-Deck Engine, Telemetry Badge & Sleep Timer Menu contracts
const engineSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx');
assert(engineSrc.includes("renderDeck('A', deckASrc)"), 'Engine must render Deck A');
assert(engineSrc.includes("renderDeck('B', deckBSrc)"), 'Engine must render Deck B');
assert(engineSrc.includes('getMusicAnalyserNode'), 'Engine must export getMusicAnalyserNode for Phase 11');
assert(engineSrc.includes('evaluateCrossfadeEligibility'), 'Engine must enforce crossfade eligibility rules');
assert(engineSrc.includes('computeSleepFadeGain'), 'Engine must apply 3s sleep timer fade-out');
assert(engineSrc.includes('isIosWebKit'), 'Engine must guard iOS Safari background playback');

const badgeSrc = readRepo('frontend-mobile-preview/src/components/music/MusicTelemetryBadge.tsx');
assert(badgeSrc.includes('integrated_lufs') && badgeSrc.includes('LUFS'), 'Badge must render LUFS telemetry');

const sleepMenuSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicSleepTimerMenu.tsx');
assert(sleepMenuSrc.includes('extendSleepTimer(5)'), 'Sleep timer menu must include +5 min extend');
assert(sleepMenuSrc.includes("setSleepTimer('end_of_item')"), 'Sleep timer menu must support end_of_item');

console.log('PASS: test_music_audio_graph_unit.cjs (DSP, LUFS, 7 crossfade guards, equal-power & Dual-Deck verified)');
