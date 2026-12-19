const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

const tsModuleCache = new Map();

function resolveLocalTs(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

function loadTsModule(relPath) {
  const fullPath = path.resolve(__dirname, '..', relPath);
  if (tsModuleCache.has(fullPath)) {
    return tsModuleCache.get(fullPath).exports;
  }
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      strict: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} };
  tsModuleCache.set(fullPath, mod);
  const localRequire = (specifier) => {
    if (specifier.startsWith('.')) {
      const target = resolveLocalTs(fullPath, specifier);
      if (target) {
        return loadTsModule(path.relative(path.resolve(__dirname, '..'), target));
      }
    }
    return require(specifier);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(localRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

const g = loadTsModule('frontend-mobile-preview/src/services/motionGestures.ts');

// 1. Hyperbolic rubberBand: zero, odd symmetry, strictly damped, asymptotically bounded.
assert.equal(g.rubberBand(0, 100), 0);
assert.ok(g.rubberBand(50, 100) > 0 && g.rubberBand(50, 100) < 50);
assert.equal(Number(g.rubberBand(-50, 100).toFixed(6)), Number((-g.rubberBand(50, 100)).toFixed(6)));
assert.ok(g.rubberBand(100000, 120) < 120);

// 2. VelocityTracker: linear flick, pause reset, clamp.
const vt = new g.VelocityTracker(100, 80);
vt.add(0, 100);
vt.add(50, 150);
assert.equal(Number(vt.getVelocity(150).toFixed(2)), 1.0);
// Pause > 80ms resets release velocity to 0.
assert.equal(vt.getVelocity(250), 0);
// Outlier velocity over >=4ms clamped at MAX_VELOCITY_PX_PER_MS.
vt.reset();
vt.add(0, 10);
vt.add(500, 18);
assert.equal(vt.getVelocity(18), g.MAX_VELOCITY_PX_PER_MS);

// 3. stepSpring: refresh-rate independence (60Hz vs 90Hz vs 120Hz over exact same elapsed time).
function simulate(frames, dtMs, cfg) {
  let pos = 0;
  let vel = 0.8;
  for (let i = 0; i < frames; i++) {
    const next = g.stepSpring(pos, vel, 100, dtMs, cfg);
    pos = next.position;
    vel = next.velocity;
  }
  return { pos, vel };
}
const s60 = simulate(9, 150 / 9, g.SPRING_PRESETS.sheet);
const s90 = simulate(13, 150 / 13, g.SPRING_PRESETS.sheet);
const s120 = simulate(18, 150 / 18, g.SPRING_PRESETS.sheet);
assert.ok(Math.abs(s60.pos - s120.pos) < 0.25, `60Hz=${s60.pos} vs 120Hz=${s120.pos}`);
assert.ok(Math.abs(s90.pos - s120.pos) < 0.25, `90Hz=${s90.pos} vs 120Hz=${s120.pos}`);

// Settles cleanly at target within 900ms.
const settled = simulate(108, 900 / 108, g.SPRING_PRESETS.sheet);
assert.equal(settled.pos, 100);
assert.equal(settled.vel, 0);

// 4. decideDragCommit: distance or flick.
assert.equal(g.decideDragCommit({ distancePx: 120, velocityPxPerMs: 0, distanceThresholdPx: 100 }), true);
assert.equal(g.decideDragCommit({ distancePx: 40, velocityPxPerMs: 0.6, distanceThresholdPx: 100 }), true);
assert.equal(g.decideDragCommit({ distancePx: 40, velocityPxPerMs: 0.1, distanceThresholdPx: 100 }), false);

// 5. Edge guard (left & right edges) & yield helpers.
assert.equal(g.isEdgeBackZone(10, 24, 400), true);
assert.equal(g.isEdgeBackZone(390, 24, 400), true);
assert.equal(g.isEdgeBackZone(24, 24, 400), false);
assert.equal(g.isEdgeBackZone(376, 24, 400), false);

const fakeSlider = {
  tagName: 'INPUT',
  getAttribute: (k) => (k === 'type' ? 'range' : null),
  hasAttribute: () => false,
  closest: function () { return this; },
  parentElement: null,
};
assert.equal(g.shouldYieldToNestedGesture(fakeSlider, null, 'x'), true);

const fakeIframe = {
  tagName: 'IFRAME',
  getAttribute: () => null,
  hasAttribute: () => false,
  closest: function () { return this; },
  parentElement: null,
};
assert.equal(g.shouldYieldToNestedGesture(fakeIframe, null, 'y'), true);

const fakeZoomedVideo = {
  tagName: 'DIV',
  getAttribute: (k) => (k === 'data-uvp-zoomed' ? 'true' : null),
  hasAttribute: () => false,
  closest: function () { return this; },
  parentElement: null,
};
assert.equal(g.shouldYieldToNestedGesture(fakeZoomedVideo, null, 'x'), true);

// 6. Coalesced dt < 4ms returns 0 velocity (never saturates to ±4 px/ms).
vt.reset();
vt.add(0, 100);
vt.add(20, 101);
assert.equal(vt.getVelocity(101), 0);

console.log('test_motion_gestures_unit: ALL PASSED');
